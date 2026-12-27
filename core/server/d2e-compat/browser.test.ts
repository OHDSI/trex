import express from "express";
import { assertEquals } from "jsr:@std/assert";
import { mountBrowserAuth } from "./browser.ts";
import { BASE_PATH } from "../config.ts";

Deno.test("a browser handle requires its cookie, origin, live actor and allowed destination", async () => {
  const origin = "https://atlas.example";
  const previous = Deno.env.get("D2E_BROWSER_ORIGIN");
  Deno.env.set("D2E_BROWSER_ORIGIN", origin);
  const app = express();
  let live = true;
  const close = mountBrowserAuth(app, async (token) => live && token === "user" ? {
    subject: "alice", expires: Date.now() / 1000 + 90, email: null, idp: "trex",
  } : null, async () => ({ access_token: "native", token_type: "bearer", expires_at: 123 }));
  app.use((req, res) => res.json([req.headers.authorization, req.headers.cookie ?? null]));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const control = BASE_PATH + "/d2e/session";
  const gql = BASE_PATH + "/graphql";
  const create = async () => {
    const response = await fetch(url + control, {
      method: "POST", headers: { origin, authorization: "Bearer user", "x-d2e-session": "create" },
    });
    const cookie = response.headers.get("set-cookie")!;
    assertEquals(["Secure", "HttpOnly", "SameSite=Strict"].every((v) => cookie.includes(v)), true);
    return { cookie: cookie.split(";")[0], origin, "x-d2e-session": (await response.json()).handle };
  };
  try {
    let headers = await create();
    const check = async (path: string, method: string, status: number, extra = {}) => {
      const response = await fetch(url + path, { method, headers: { ...headers, ...extra } });
      const body = await response.text();
      assertEquals(response.status, status);
      return body;
    };
    assertEquals(await check(gql, "POST", 200), JSON.stringify(["Bearer native", null]));
    assertEquals(await check("/WebAPI/cohortdefinition/1", "GET", 200), JSON.stringify(["Bearer user", null]));
    await check("/WebAPI/cohortdefinition", "POST", 403);
    await check(gql, "POST", 403, { origin: "https://other.example" });
    await check(gql, "POST", 401, { cookie: "" });
    await check(gql, "POST", 401, { authorization: "Bearer other" });
    await check(control, "DELETE", 204);
    await check(gql, "POST", 401);
    headers = await create();
    live = false;
    await check(gql, "POST", 401);
    live = true;
    await check(gql, "POST", 401);
  } finally {
    close?.();
    await new Promise((r) => server.close(r));
    if (previous === undefined) Deno.env.delete("D2E_BROWSER_ORIGIN");
    else Deno.env.set("D2E_BROWSER_ORIGIN", previous);
  }
});
