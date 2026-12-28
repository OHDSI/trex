import { assert, assertEquals } from "jsr:@std/assert";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { canonicalRequest, canonicalUrl, isStudioApiPath, requireAdmin } from "../middleware/canonical-url.ts";

// db.ts requires DATABASE_URL at import time; nothing connects in these tests.
if (!Deno.env.get("DATABASE_URL")) Deno.env.set("DATABASE_URL", "postgres://u:p@127.0.0.1:1/none");
const { applyD2eCompatEarly } = await import("../d2e-compat/index.ts");
const { pluginAuthz } = await import("../middleware/plugin-authz.ts");
const { _addFunction, addPlugin, fnmap, REQUIRED_URL_SCOPES, ROLE_SCOPES } = await import("./function.ts");

Deno.test("canonicalUrl resolves equivalent spellings to one path", () => {
  const cases: [string, string][] = [
    ["/", "/"],
    ["/a/b?x=1", "/a/b?x=1"],
    ["/a/../b", "/b"],
    ["/a/%2e%2E/b", "/b"],
    ["/a/.%2e/b", "/b"],
    ["/a\\..\\b", "/b"],
    ["/%61pi/%7Euser", "/api/~user"],
    ["/../../b", "/b"],
    ["http://h:1/a/../b?q", "/b?q"],
    ["HTTP://h", "/"],
    ["http://h?q=/x", "/?q=/x"],
    ["/a#/../b", "/a"],
    ["*", "*"],
  ];
  for (const [input, want] of cases) assertEquals(canonicalUrl(input), want, input);
});

Deno.test("canonicalUrl leaves data in paths and queries alone", () => {
  for (
    const url of [
      "/storage/v1/object/b/dir%2Ffile%20name.txt",
      "/a/%5Bref%5D/x%5Cy",
      "/a/100%25/%2561",
      "/a//b/",
      "//a/b",
      "/rest/v1/t?select=*,b(*)&id=in.(1,2)&u=http%3A%2F%2Fx%2F..%2Fy&p=../z",
      "/WebAPI/v1/x;v=1/caf%C3%A9",
      "/a/b.c/...",
    ]
  ) assertEquals(canonicalUrl(url), url);
});

Deno.test("a plugin's PGRST_DB_URI carries TREX_AUTHENTICATOR_PASSWORD", async () => {
  const { substituteEnvVarsInObject } = await import("./function.ts");
  const names = ["PGRST_DB_URI", "TREX_AUTHENTICATOR_PASSWORD"];
  const before = names.map((n) => Deno.env.get(n));
  const declared = { _shared: { PGRST_DB_URI: "${PGRST_DB_URI}", OTHER: "${PGRST_DB_URI:-none}" } };
  const uri = (password: string) => `postgres://authenticator:${password}@db:5432/x`;
  try {
    Deno.env.set("PGRST_DB_URI", uri("authenticator_pass"));
    Deno.env.delete("TREX_AUTHENTICATOR_PASSWORD");
    assertEquals(substituteEnvVarsInObject(declared)._shared.PGRST_DB_URI, uri("authenticator_pass"));
    Deno.env.set("TREX_AUTHENTICATOR_PASSWORD", "configured");
    assertEquals(substituteEnvVarsInObject(declared)._shared, { PGRST_DB_URI: uri("configured"), OTHER: uri("configured") });
  } finally {
    names.forEach((n, i) => before[i] === undefined ? Deno.env.delete(n) : Deno.env.set(n, before[i]!));
  }
});

Deno.test("isStudioApiPath", () => {
  const s = "/plugins/trex/studio";
  for (const p of ["/api", "/api/x", "//api/x", "/API/x", "/a/..%2fapi/x", "/%2561pi/x", "/.//api/x", "/%5capi/x", "/%zz"]) {
    assert(isStudioApiPath(s + p), p);
  }
  for (const p of ["", "/", "/project/default", "/apis", "/_next/static/chunks/%5Bref%5D.js", "/project/x/api/docs"]) {
    assert(!isStudioApiPath(s + p), p);
  }
});

// Raw sockets: fetch() would tidy the path before sending it.
function send(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const c = connect(port, "127.0.0.1");
    let buf = "";
    c.on("data", (d: Uint8Array) => buf += new TextDecoder().decode(d));
    c.on("error", reject);
    c.on("close", () => resolve({ status: Number(buf.split(" ")[1]), body: buf.split("\r\n\r\n").slice(1).join("") }));
    const h = { Host: "localhost", Connection: "close", ...headers };
    c.write(`GET ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  });
}

Deno.test({
  name: "plugin routes: gates and workers see the same path, adminOnly routes need an admin",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // deno-lint-ignore no-explicit-any
    const g = globalThis as any;
    const savedRuntime = g.EdgeRuntime;
    g.EdgeRuntime = {
      userWorkers: {
        create: () => Promise.resolve({
          fetch: (req: Request) => Promise.resolve(new Response(new URL(req.url).pathname, { headers: { "content-type": "text/plain" } })),
        }),
      },
    };
    const { default: express } = await import("express");
    const app = express();
    app.set("trust proxy", 1);
    app.use(canonicalRequest);
    
    applyD2eCompatEarly(app);
    // deno-lint-ignore no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      const role = req.headers["x-test-role"];
      if (role) req.vouched = { userId: "u1", role, claims: {} };
      next();
    });
    const mount = (source: string, cfg: Record<string, unknown>) =>
      _addFunction(app, source, `/tmp${source}`, null, { function: source, ...cfg }, "/tmp", "@trex/route-fixture", {}, false);
    mount("/internal", { adminOnly: true });
    mount("/tools", { requiredRole: "route-fixture-role", authExemptPattern: /^\/plugins\/trex\/tools\/hook\// });
    mount("/hooks", { authExemptPattern: /^\/plugins\/trex\/hooks\/open\// });
    // deno-lint-ignore no-explicit-any
    let server: any;
    try {
      const port = await new Promise<number>((r) => {
        server = app.listen(0, () => r((server.address() as AddressInfo).port));
      });
      const user = { "x-test-role": "user" }, admin = { "x-test-role": "admin" };
      const base = "/plugins/trex";

      assertEquals((await send(port, `${base}/internal/x`)).status, 401);
      assertEquals((await send(port, `${base}/internal/x`, user)).status, 403);
      assertEquals(await send(port, `${base}/internal/x`, admin), { status: 200, body: `${base}/internal/x` });

      assertEquals("route-fixture-role" in ROLE_SCOPES, true);
      for (const p of ["tools", "tools/x", "TOOLS/x"]) {
        assertEquals((await send(port, `${base}/${p}`)).status, 401);
        assertEquals((await send(port, `${base}/${p}`, user)).status, 403);
        assertEquals((await send(port, `${base}/${p}`, admin)).status, 200);
      }
      assertEquals((await send(port, `${base}/tools/hook/x`)).status, 200);

      assertEquals((await send(port, `${base}/hooks/open/x`)).status, 200);
      assertEquals((await send(port, `${base}/hooks/closed`)).status, 401);
      assertEquals((await send(port, `${base}/hooks/open/../closed`)).status, 401);
      assertEquals((await send(port, `${base}/hooks/open/%2e%2e/closed`)).status, 401);
      assertEquals((await send(port, `${base}/hooks/open/x`, { Host: `h${base}/hooks/closed?` })).status, 400);
      assertEquals(
        (await send(port, `${base}/hooks/open/x`, { "X-Forwarded-Proto": `http://h${base}/hooks/closed?` })).body,
        `${base}/hooks/open/x`,
      );
      assertEquals((await send(port, `${base}/hooks/open/x`, { "X-Forwarded-Proto": "https,http" })).status, 200);
    } finally {
      await new Promise<void>((r) => server ? server.close(() => r()) : r());
      g.EdgeRuntime = savedRuntime;
      delete ROLE_SCOPES["route-fixture-role"];
      for (const k of Object.keys(fnmap)) if (k.includes("route-fixture")) delete fnmap[k];
    }
  },
});

Deno.test("pluginAuthz matches scope patterns against the path only", () => {
  const savedScopes = REQUIRED_URL_SCOPES.splice(0);
  REQUIRED_URL_SCOPES.push(
    { path: "/reports$", scopes: ["reports.read"] },
    { path: "/public-ish", scopes: ["basic"] },
  );
  ROLE_SCOPES["route-test"] = ["basic"];
  try {
    const run = (originalUrl: string) => {
      let status = 200;
      // deno-lint-ignore no-explicit-any
      const res: any = { status: (s: number) => (status = s, res), json: () => res };
      // deno-lint-ignore no-explicit-any
      const req: any = { originalUrl, path: "", pgSettings: { "app.user_id": "u", "app.user_role": "user" }, applicationRoles: ["route-test"] };
      pluginAuthz(req, res, () => {});
      return status;
    };
    assertEquals(run("/reports"), 403);
    assertEquals(run("/reports?a=1"), 403);
    assertEquals(run("/reports?a=/public-ish"), 403);
    assertEquals(run("/public-ish?a=1"), 200);
    assertEquals(run("/Reports"), 403);
    assertEquals(run("/Public-Ish"), 200);

    // A negated class still covers what it names exactly.
    REQUIRED_URL_SCOPES.push({ path: "^/items/[^A-Z]+$", scopes: ["items.read"] });
    assertEquals(run("/items/abc"), 403);
  } finally {
    REQUIRED_URL_SCOPES.splice(0, REQUIRED_URL_SCOPES.length, ...savedScopes);
    delete ROLE_SCOPES["route-test"];
  }
});

Deno.test("a plugin with a scope path that does not compile is skipped", async () => {
  const { default: express } = await import("express");
  const count = REQUIRED_URL_SCOPES.length;
  await addPlugin(express(), {
    scopes: [{ path: "^/ok", scopes: ["a"] }, { path: "^/broken/(", scopes: ["b"] }],
    api: [{ source: "/broken", function: "/broken" }],
  }, "/tmp", "@trex/broken-fixture", false);
  assertEquals(REQUIRED_URL_SCOPES.length, count);
  assertEquals(Object.keys(fnmap).some((k) => k.includes("broken-fixture")), false);
});

Deno.test("requireAdmin", () => {
  for (const [role, want] of [[undefined, 401], ["user", 403], ["admin", 200]] as const) {
    let status = 0;
    // deno-lint-ignore no-explicit-any
    const res: any = { status: (s: number) => (status = s, res), json: () => res };
    // deno-lint-ignore no-explicit-any
    requireAdmin("x")({ pgSettings: { "app.user_role": role } } as any, res, () => status = 200);
    assertEquals(status, want);
  }
});
