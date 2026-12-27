import { assertEquals } from "jsr:@std/assert";
import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "npm:jose";
import { mountD2eRoutes } from "./routes.ts";

Deno.test("WebAPI proxy selects one credential and never retries a denial", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const idp = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} },
    () => Response.json({ keys: [jwk] }));
  const issuer = `http://127.0.0.1:${idp.addr.port}`;
  const env = {
    D2E_IDP: "logto", LOGTO__ISSUER: issuer, LOGTO__AUDIENCES: "portal",
    D2E_WEBAPI_AUTH_METRICS: "true",
  };
  const before = Object.keys(env).map((key) => [key, Deno.env.get(key)] as const);
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  const app = express();
  mountD2eRoutes(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/WebAPI/source`;
  const original = globalThis.fetch;
  const calls: Headers[] = [];
  const info = console.info;
  const events: string[] = [];
  console.info = (line) => events.push(line);
  let login = "alice";
  let loginStatus = 200;
  globalThis.fetch = (input, init) => {
    if (!String(input).startsWith("http://localhost:8080/WebAPI/")) return original(input, init);
    calls.push(new Headers(init?.headers));
    if (String(input).endsWith("/openidDirect")) return Promise.resolve(Response.json({ login, jwt: "session" }, { status: loginStatus }));
    return Promise.resolve(new Response("Denied", { status: 403 }));
  };
  const sign = (sub: unknown) => new SignJWT({ sub } as Record<string, unknown>)
    .setProtectedHeader({ alg: "RS256" }).setIssuer(issuer).setAudience("portal")
    .setExpirationTime("5m").sign(privateKey);
  const request = async (headers: Record<string, string>) => {
    const response = await original(url, { headers });
    await response.text();
    return response.status;
  };
  try {
    const token = await sign("Alice");
    for (const invalid of ["invalid", await sign(42), await sign("")]) {
      assertEquals(await request({ authorization: "Bearer " + invalid, "x-api-key": "other" }), 401);
    }
    assertEquals(calls.length, 0);
    assertEquals(await request({
      authorization: "Bearer " + token, "x-api-key": "other", cookie: "authtoken=other",
      "x-user-id": "other", "x-trex-vouched-role": "admin", "x-request-id": "r1",
    }), 403);
    assertEquals(calls.length, 2);
    assertEquals(calls[0].get("authorization"), "Bearer " + token);
    assertEquals(calls[1].get("authorization"), "Bearer session");
    assertEquals(calls[1].get("x-request-id"), "r1");
    for (const name of ["cookie", "x-api-key", "x-user-id", "x-trex-vouched-role"]) {
      assertEquals(calls[1].has(name), false);
    }
    assertEquals(events.map((e) => JSON.parse(e).event), ["exchange", "proxy"]);
    assertEquals(events.some((e) => e.includes(token) || e.includes("session")), false);

    assertEquals(await request({ "x-api-key": "machine" }), 403);
    assertEquals(calls[2].get("x-api-key"), "machine");
    assertEquals(calls[2].has("authorization"), false);
    assertEquals(await request({}), 403);
    assertEquals(calls[3].has("authorization"), false);
    assertEquals(calls[3].has("x-api-key"), false);

    login = "unrelated";
    assertEquals(await request({ cookie: "authtoken=" + token }), 502);
    assertEquals(calls.length, 5);
    for (const status of [401, 403, 500]) {
      loginStatus = status;
      assertEquals(await request({ authorization: "Bearer " + token }), status === 500 ? 502 : status);
    }
    assertEquals(calls.length, 8);
  } finally {
    globalThis.fetch = original;
    console.info = info;
    await new Promise((resolve) => server.close(resolve));
    await idp.shutdown();
    for (const [key, value] of before) value === undefined ? Deno.env.delete(key) : Deno.env.set(key, value);
  }
});
