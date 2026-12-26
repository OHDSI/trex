import { assertEquals } from "jsr:@std/assert";
import { gzipSync } from "node:zlib";
import express from "express";
import { BASE_PATH } from "./config.ts";
import { cliLoginRouter } from "./routes/cli-login.ts";
import { functionEnv, readFunctionBody, sendFunctionResponse } from "./edge-functions.ts";

// index.ts cannot be imported here (it boots the server), so this rebuilds the
// part of its middleware order that a function request passes through.
async function withApp(
  handler: (body: Blob | undefined, req: any) => Response | Promise<Response>,
  run: (url: string) => Promise<void>,
) {
  const app = express();
  app.use(cliLoginRouter);
  app.post("/other", (req: any, res: any) => res.json({ body: req.body }));
  app.all([`${BASE_PATH}/functions/v1/:name`, `${BASE_PATH}/functions/v1/:name/*`], async (req: any, res: any) => {
    await sendFunctionResponse(await handler(await readFunctionBody(req), req), res);
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

// cli-login.ts starts a module-level cleanup interval on import.
function test(name: string, fn: () => Promise<void>) {
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
}

const bytes = async (body?: Blob) => new Uint8Array(body ? await body.arrayBuffer() : 0);

// Spacing, escapes and key order are part of what a signature covers.
const SIGNED_JSON = '{ "b":1,\r\n  "a" : "\\u00e9", "n": 1.0 }\n';

for (const path of ["/functions/v1/hook", "/functions/v1/hook/sub/path", "/Functions/V1/hook"]) {
  test(`a JSON request body reaches the function byte for byte (${path})`, async () => {
    let received = new Uint8Array();
    await withApp(async (body) => {
      received = await bytes(body);
      return new Response(null, { status: 204 });
    }, async (url) => {
      const res = await fetch(`${url}${BASE_PATH}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: SIGNED_JSON,
      });
      assertEquals(res.status, 204);
    });
    assertEquals(new TextDecoder().decode(received), SIGNED_JSON);
  });
}

test("a body labelled JSON is left for the function to interpret", async () => {
  const gz = new Uint8Array(gzipSync(SIGNED_JSON));
  const received: Uint8Array[] = [];
  await withApp(async (body) => {
    received.push(await bytes(body));
    return new Response("ok");
  }, async (url) => {
    const post = (body: BodyInit, headers: Record<string, string> = {}) =>
      fetch(`${url}${BASE_PATH}/functions/v1/hook`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }).then(async (r) => [r.status, await r.text()]);
    assertEquals(await post("{not json"), [200, "ok"]);
    assertEquals(await post(gz, { "content-encoding": "gzip" }), [200, "ok"]);
  });
  assertEquals(new TextDecoder().decode(received[0]), "{not json");
  assertEquals(received[1], gz);
});

test("other routes still receive a parsed JSON body", async () => {
  await withApp(() => new Response("unused"), async (url) => {
    const post = (body: string) =>
      fetch(`${url}/other`, { method: "POST", headers: { "content-type": "application/json" }, body })
        .then((r) => r.json());
    assertEquals(await post('{"a":1}'), { body: { a: 1 } });
    assertEquals(await post("2"), { body: 2 });
  });
});

test("a binary response arrives unchanged", async () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
  await withApp(() => new Response(png, { headers: { "content-type": "image/png" } }), async (url) => {
    const res = await fetch(`${url}${BASE_PATH}/functions/v1/image`);
    assertEquals(new Uint8Array(await res.arrayBuffer()), png);
    assertEquals(res.headers.get("content-type"), "image/png");
    assertEquals(res.headers.get("content-length"), String(png.length));
  });
});

test("a compressed response keeps its encoding and stays decodable", async () => {
  const text = "compressed text ".repeat(50);
  await withApp(() =>
    new Response(new Uint8Array(gzipSync(text)), {
      headers: { "content-type": "text/plain", "content-encoding": "gzip" },
    }), async (url) => {
    const res = await fetch(`${url}${BASE_PATH}/functions/v1/gz`);
    assertEquals(await res.text(), text);
  });
});

test("status, text body and empty responses are passed on", async () => {
  await withApp((_body, req) =>
    req.params.name === "empty"
      ? new Response(null, { status: 204 })
      : new Response("grüße", { status: 418, headers: { "x-custom": "1" } }), async (url) => {
    const res = await fetch(`${url}${BASE_PATH}/functions/v1/text`);
    assertEquals([res.status, await res.text(), res.headers.get("x-custom")], [418, "grüße", "1"]);
    const empty = await fetch(`${url}${BASE_PATH}/functions/v1/empty`);
    assertEquals([empty.status, await empty.text()], [204, ""]);
  });
});

test("an event stream is delivered as it is produced", async () => {
  let push!: (s: string) => void;
  let end!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      push = (s) => c.enqueue(new TextEncoder().encode(s));
      end = () => c.close();
    },
  });
  await withApp(() => new Response(stream, { headers: { "content-type": "text/event-stream" } }), async (url) => {
    push("data: 1\n\n");
    const res = await fetch(`${url}${BASE_PATH}/functions/v1/sse`);
    const reader = res.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    // The second event is only produced after the first one has been read.
    assertEquals(await next(), "data: 1\n\n");
    push("data: 2\n\n");
    assertEquals(await next(), "data: 2\n\n");
    end();
    assertEquals((await reader.read()).done, true);
  });
});

const SERVER_ENV = {
  DATABASE_URL: "postgres://u:p@db/x",
  TREX_ROOT_KEY: "root",
  BETTER_AUTH_SECRET: "auth",
  TREX_PGWIRE_PASSWORD: "pw",
  SUPABASE_STORAGE_JWT_SECRET: "storage",
  PROVIDER_API_KEY: "provider",
  MY_SETTING: "mine",
  TZ: "Europe/Berlin",
  PATH: "/usr/bin",
};

Deno.test("functions receive only the documented part of the server environment", () => {
  assertEquals(Object.fromEntries(functionEnv(SERVER_ENV, [], [])), { TZ: "Europe/Berlin", PATH: "/usr/bin" });
});

Deno.test("the Supabase variables and stored secrets are provided", () => {
  const env = functionEnv(
    { ...SERVER_ENV, SUPABASE_URL: "https://configured" },
    [
      ["SUPABASE_URL", "http://default"],
      ["SUPABASE_ANON_KEY", "anon"],
      ["SUPABASE_SERVICE_ROLE_KEY", "service"],
      ["SUPABASE_DB_URL", "postgres://u:p@db/x"],
    ],
    [["STRIPE_KEY", "stripe"]],
  );
  assertEquals(Object.fromEntries(env), {
    TZ: "Europe/Berlin",
    PATH: "/usr/bin",
    SUPABASE_URL: "https://configured",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    SUPABASE_DB_URL: "postgres://u:p@db/x",
    STRIPE_KEY: "stripe",
  });
});

Deno.test("a stored secret is used when the server has an unshared variable of the same name", () => {
  const env = Object.fromEntries(functionEnv(SERVER_ENV, [], [["PROVIDER_API_KEY", "function-key"]]));
  assertEquals(env.PROVIDER_API_KEY, "function-key");
});

Deno.test("TREX_FUNCTIONS_ENV shares further variables by name", () => {
  const env = functionEnv({ ...SERVER_ENV, TREX_FUNCTIONS_ENV: " MY_SETTING, NOT_SET ,," }, [], []);
  assertEquals(Object.fromEntries(env), { TZ: "Europe/Berlin", PATH: "/usr/bin", MY_SETTING: "mine" });
});
