import { assertEquals } from "jsr:@std/assert";
import { gzipSync } from "node:zlib";
import express from "express";
import { BASE_PATH } from "../config.ts";
import { cliLoginRouter } from "../routes/cli-login.ts";
import { defaultStorageBody, readStorageBody } from "../storage-body.ts";

const LIMIT = 1024 * 1024;

// index.ts cannot be imported here (it boots the server), so this rebuilds the
// part of its middleware order that a storage request passes through.
async function upload(path: string, init: RequestInit): Promise<Uint8Array | null> {
  let received: Uint8Array | null = null;
  const app = express();
  app.use(cliLoginRouter);
  app.all(`${BASE_PATH}/storage/v1/*`, async (req: any, res: any) => {
    received = await readStorageBody(req, LIMIT);
    res.status(received === null ? 413 : 200).end();
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}${BASE_PATH}${path}`, { method: "POST", ...init });
    await res.body?.cancel();
    assertEquals(res.status, received === null ? 413 : 200);
    return received;
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

// cli-login.ts starts a module-level cleanup interval on import.
function test(name: string, fn: () => Promise<void>) {
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
}

const JSON_FILE = new TextEncoder().encode('{ "b":1,\r\n  "a" : "\\u00e9", "n": 1.0, "n": 2 }\n');
const json = { "content-type": "application/json" };

test("an uploaded file keeps its bytes", async () => {
  for (const path of ["/storage/v1/object/b/f.json", "/Storage/V1/object/b/f.json"]) {
    assertEquals(await upload(path, { headers: json, body: JSON_FILE }), JSON_FILE);
  }
  const invalid = new TextEncoder().encode("{not json");
  assertEquals(await upload("/storage/v1/object/b/f.json", { headers: json, body: invalid }), invalid);
  const gz = new Uint8Array(gzipSync(JSON_FILE));
  assertEquals(await upload("/storage/v1/object/b/f.gz", { headers: { ...json, "content-encoding": "gzip" }, body: gz }), gz);
  const signed = new TextEncoder().encode("5;chunk-signature=0\r\nhello\r\n0;chunk-signature=0\r\n\r\n");
  assertEquals(await upload("/storage/v1/s3/b/f", { method: "PUT", headers: { "content-encoding": "aws-chunked" }, body: signed }), signed);
});

test("multipart and streamed uploads arrive whole", async () => {
  const form = new FormData();
  form.append("", new Blob([JSON_FILE], { type: "application/json" }), "f.json");
  const text = new TextDecoder().decode((await upload("/storage/v1/object/b/f.json", { body: form }))!);
  assertEquals(text.includes(new TextDecoder().decode(JSON_FILE)), true);

  const part = new Uint8Array(64 * 1024).map((_, i) => i % 251);
  const stream = (parts: number) =>
    new ReadableStream({
      pull(c) {
        parts-- > 0 ? c.enqueue(part.slice()) : c.close();
      },
    });
  const whole = await upload("/storage/v1/object/b/f", { body: stream(LIMIT / part.length) });
  assertEquals(whole?.length, LIMIT);
  assertEquals(whole?.slice(-part.length), part);
  assertEquals(await upload("/storage/v1/object/b/f", { body: stream(LIMIT / part.length + 1) }), null);
});

test("requests without a body are not waited on", async () => {
  for (const method of ["GET", "HEAD", "DELETE", "POST"]) {
    assertEquals(await upload("/storage/v1/bucket", { method, signal: AbortSignal.timeout(3000) }), new Uint8Array(), method);
  }
});

test("a body over the limit is refused", async () => {
  assertEquals((await upload("/storage/v1/object/b/f", { body: new Uint8Array(LIMIT) }))?.length, LIMIT);
  assertEquals(await upload("/storage/v1/object/b/f", { body: new Uint8Array(LIMIT + 1) }), null);
});

Deno.test("defaults are only filled in for JSON endpoints", () => {
  const J = "application/json";
  const cases: [string, string, string | null, string | undefined][] = [
    ["POST", "/object/list/b", null, '{"prefix":"","limit":100,"offset":0}'],
    ["POST", "/object/list/b", J, '{"prefix":"","limit":100,"offset":0}'],
    ["POST", "/object/list-v2/b", J, "{}"],
    ["POST", "/bucket/b/empty", J, "{}"],
    ["DELETE", "/object/b/f.json", J, "{}"],
    ["POST", "/object/sign/b/f", J, "{}"],
    ["POST", "/object/upload/sign/b/f", J, "{}"],
    ["PUT", "/object/upload/sign/b/f?token=t", J, undefined],
    ["POST", "/object/b/f.json", J, undefined],
    ["PUT", "/object/b/f.json", J, undefined],
    ["PUT", "/object/lists/f.json", J, undefined],
    ["PUT", "/s3/b/f.json", J, undefined],
    ["POST", "/object/b/f", "text/plain", undefined],
    ["GET", "/object/list/b", J, undefined],
  ];
  for (const [method, path, type, want] of cases) {
    assertEquals(defaultStorageBody(method, `/storage-api${path}`, type), want, `${method} ${path} ${type}`);
  }
});
