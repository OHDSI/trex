import { assert, assertEquals } from "jsr:@std/assert";
import { isPathInside, resolveServeFrom, SERVE_FROM_HEADER, SERVED_FROM_HEADER } from "./serve-from.ts";
import { buildWorkerHeaders } from "./worker-headers.ts";

// Layout used by the tests:
//   <tmp>/registered/              the plugin as trex registered it
//   <tmp>/ws/                      DEVX_WORKSPACE_DIR
//   <tmp>/ws/u/app/.worktrees/t/plugins/functions   the coder's copy
//   <tmp>/outside/                 a copy outside the workspace
const PKG = "@data2evidence/d2e-functions";
const FN = "/portal/src/main.ts";
const IMPORTS = "/deno.json";

async function writePlugin(root: string, name = PKG, withFn = true) {
  await Deno.mkdir(`${root}/portal/src`, { recursive: true });
  await Deno.writeTextFile(`${root}/package.json`, JSON.stringify({ name }));
  await Deno.writeTextFile(`${root}${IMPORTS}`, "{}");
  if (withFn) await Deno.writeTextFile(`${root}${FN}`, "export {};");
}

async function fixture() {
  const tmp = await Deno.realPath(await Deno.makeTempDir({ prefix: "serve-from-" }));
  const registered = `${tmp}/registered`;
  const ws = `${tmp}/ws`;
  const copy = `${ws}/u/app/.worktrees/t/plugins/functions`;
  const outside = `${tmp}/outside`;
  await writePlugin(registered);
  await writePlugin(copy);
  await writePlugin(outside);
  await writePlugin(`${ws}/u/app/.worktrees/other-pkg`, "@data2evidence/something-else");
  await writePlugin(`${ws}/u/app/.worktrees/no-fn`, PKG, false);
  await Deno.mkdir(`${ws}/u/app/.worktrees/no-pkg`, { recursive: true });
  // A symlink inside the workspace that points outside it.
  await Deno.symlink(outside, `${ws}/u/escape`);
  // A copy whose function entry is a symlink out of the workspace.
  const fnEscape = `${ws}/u/app/.worktrees/fn-escape`;
  await writePlugin(fnEscape, PKG, false);
  await Deno.symlink(`${outside}${FN}`, `${fnEscape}${FN}`);
  return { tmp, registered, ws, copy, outside };
}

function base(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    enabled: true,
    authenticated: true,
    workspaceDir: f.ws,
    pluginRoot: f.registered,
    pluginName: PKG,
    servicePath: `${f.registered}${FN}`,
    importMapPath: `${f.registered}${IMPORTS}`,
  };
}

Deno.test("isPathInside: containment, not string prefix", () => {
  assert(isPathInside("/a/b", "/a/b"));
  assert(isPathInside("/a/b", "/a/b/c"));
  assert(!isPathInside("/a/b", "/a/bc"));
  assert(!isPathInside("/a/b", "/a"));
  assert(!isPathInside("/a/b", "/x/y"));
});

Deno.test("resolveServeFrom: validation table", async () => {
  const f = await fixture();
  try {
    const cases: Array<{
      name: string;
      header: string | string[] | undefined;
      over?: Record<string, unknown>;
      expect: "none" | "override" | 400 | 403;
      match?: RegExp;
    }> = [
      { name: "no header", header: undefined, expect: "none" },
      { name: "valid copy inside workspace", header: f.copy, expect: "override" },
      { name: "trailing slash is fine", header: `${f.copy}/`, expect: "override" },
      { name: "disabled flag ignores header", header: f.outside, over: { enabled: false }, expect: "none" },
      { name: "disabled flag ignores even when unauthenticated", header: f.copy, over: { enabled: false, authenticated: false }, expect: "none" },
      { name: "unauthenticated", header: f.copy, over: { authenticated: false }, expect: 403, match: /authenticated/ },
      { name: "outside workspace", header: f.outside, expect: 400, match: /not inside the devx workspace/ },
      { name: "string-prefix sibling of workspace", header: `${f.ws}-evil`, expect: 400 },
      { name: "'..' segment", header: `${f.ws}/u/../../outside`, expect: 400, match: /'\.\.'/ },
      { name: "'..' resolving back inside is still rejected", header: `${f.copy}/../functions`, expect: 400, match: /'\.\.'/ },
      { name: "symlink escape", header: `${f.ws}/u/escape`, expect: 400, match: /not inside the devx workspace/ },
      { name: "workspace root itself", header: f.ws, expect: 400 },
      { name: "relative path", header: "u/app", expect: 400, match: /absolute/ },
      { name: "empty", header: "  ", expect: 400 },
      { name: "repeated header", header: [f.copy, f.copy], expect: 400 },
      { name: "missing dir", header: `${f.ws}/nope`, expect: 400, match: /does not exist/ },
      { name: "no package.json", header: `${f.ws}/u/app/.worktrees/no-pkg`, expect: 400, match: /package\.json/ },
      { name: "wrong package name", header: `${f.ws}/u/app/.worktrees/other-pkg`, expect: 400, match: /package name mismatch/ },
      { name: "missing mapped function", header: `${f.ws}/u/app/.worktrees/no-fn`, expect: 400, match: /function entry not found/ },
      { name: "mapped function symlinks out", header: `${f.ws}/u/app/.worktrees/fn-escape`, expect: 400, match: /outside the devx workspace/ },
      {
        name: "servicePath not under plugin root",
        header: f.copy,
        over: { servicePath: "/elsewhere/staged/main.ts" },
        expect: 400,
        match: /not under the plugin root/,
      },
      { name: "workspace dir missing", header: f.copy, over: { workspaceDir: `${f.tmp}/no-ws` }, expect: 400 },
    ];
    for (const c of cases) {
      const r = await resolveServeFrom({ ...base(f), ...(c.over ?? {}), header: c.header });
      if (c.expect === "none" || c.expect === "override") {
        assertEquals(r.kind, c.expect, `${c.name}: ${JSON.stringify(r)}`);
      } else {
        assertEquals(r.kind, "error", `${c.name}: ${JSON.stringify(r)}`);
        if (r.kind === "error") {
          assertEquals(r.status, c.expect, c.name);
          if (c.match) assert(c.match.test(r.error), `${c.name}: ${r.error}`);
        }
      }
    }
  } finally {
    await Deno.remove(f.tmp, { recursive: true });
  }
});

Deno.test("resolveServeFrom: maps servicePath and import map into the copy", async () => {
  const f = await fixture();
  try {
    const r = await resolveServeFrom({ ...base(f), header: f.copy });
    assertEquals(r, {
      kind: "override",
      serveFrom: f.copy,
      servicePath: `${f.copy}${FN}`,
      importMapPath: `${f.copy}${IMPORTS}`,
    });
    // URL import maps are location-independent and kept as registered.
    const url = await resolveServeFrom({ ...base(f), importMapPath: "https://example.test/im.json", header: f.copy });
    assertEquals(url.kind === "override" && url.importMapPath, "https://example.test/im.json");
    // A filesystem import map missing in the copy is an error, not a fallback.
    await Deno.remove(`${f.copy}${IMPORTS}`);
    const missing = await resolveServeFrom({ ...base(f), header: f.copy });
    assertEquals(missing.kind, "error");
  } finally {
    await Deno.remove(f.tmp, { recursive: true });
  }
});

Deno.test("buildWorkerHeaders: always strips the serve-from header", () => {
  const h = buildWorkerHeaders({ [SERVE_FROM_HEADER]: "/tmp/x", "x-other": "1" }, {});
  assertEquals(h.get(SERVE_FROM_HEADER), null);
  assertEquals(h.get("x-other"), "1");
});

// End to end through _addFunction's express route, with the edge runtime
// stubbed: the override is per request, never leaks into the normal path's
// worker, and the function never sees the control header.
Deno.test({
  name: "function route: override is per-request; normal requests keep the registered worker",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const f = await fixture();
    const saved: Record<string, string | undefined> = {};
    for (const k of ["DEVX_HOT_RELOAD", "DEVX_WORKSPACE_DIR", "DATABASE_URL", "D2E_COMPAT"]) saved[k] = Deno.env.get(k);
    // deno-lint-ignore no-explicit-any
    const g = globalThis as any;
    const savedRuntime = g.EdgeRuntime;
    let server: { close: (cb?: () => void) => void } | undefined;
    try {
      Deno.env.set("DEVX_HOT_RELOAD", "true");
      Deno.env.set("DEVX_WORKSPACE_DIR", f.ws);
      Deno.env.delete("D2E_COMPAT");
      // db.ts requires DATABASE_URL at import time; nothing connects in this test.
      if (!saved.DATABASE_URL) Deno.env.set("DATABASE_URL", "postgres://u:p@127.0.0.1:1/none");

      // deno-lint-ignore no-explicit-any
      const created: any[] = [];
      g.EdgeRuntime = {
        userWorkers: {
          // deno-lint-ignore no-explicit-any
          create: (opts: any) => {
            created.push(opts);
            return Promise.resolve({
              fetch: (req: Request) =>
                Promise.resolve(
                  new Response(
                    JSON.stringify({
                      servicePath: opts.servicePath,
                      sawHeader: req.headers.get(SERVE_FROM_HEADER),
                    }),
                    {
                      headers: {
                        "content-type": "application/json",
                        // A function must not be able to claim an override.
                        [SERVED_FROM_HEADER]: "/forged",
                      },
                    },
                  ),
                ),
            });
          },
        },
      };

      const express = (await import("express")).default;
      const { _addFunction } = await import("./function.ts");
      const app = express();
      // Stand-in for the trusted-front-end vouch: gives authContext a verified user.
      // deno-lint-ignore no-explicit-any
      app.use((req: any, _res: any, next: any) => {
        if (req.headers["x-test-user"]) {
          req.vouched = { userId: req.headers["x-test-user"], role: "admin", claims: {} };
        }
        next();
      });
      const name = "@trex/serve-from-fixture";
      await Deno.writeTextFile(`${f.registered}/package.json`, JSON.stringify({ name }));
      await Deno.writeTextFile(`${f.copy}/package.json`, JSON.stringify({ name }));
      _addFunction(
        app,
        "/sf",
        `${f.registered}${FN}`,
        `${f.registered}${IMPORTS}`,
        { function: FN, authExemptPattern: /\/sf\/open/ },
        f.registered,
        name,
        {},
        false,
      );
      const port = await new Promise<number>((resolve) => {
        const s = app.listen(0, () => resolve((s.address() as { port: number }).port));
        server = s;
      });
      const url = `http://127.0.0.1:${port}/plugins/trex/sf`;
      const call = (path: string, headers: Record<string, string>) => fetch(`${url}${path}`, { headers });

      // 1. Override request.
      let res = await call("/x", { "x-test-user": "alice", [SERVE_FROM_HEADER]: f.copy });
      let body = await res.json();
      assertEquals(res.status, 200, JSON.stringify(body));
      assertEquals(body.servicePath, `${f.copy}${FN}`);
      assertEquals(body.sawHeader, null);
      assertEquals(res.headers.get(SERVED_FROM_HEADER), f.copy);
      let opts = created.at(-1);
      assertEquals(opts.forceCreate, true);
      assertEquals(opts.noModuleCache, true);
      assertEquals(opts.importMapPath, `${f.copy}${IMPORTS}`);
      assertEquals(opts.maybeEszip, undefined);
      assert(opts.envVars.some(([k, v]: string[]) => k === "TREX_FUNCTION_PATH" && v === f.copy));

      // 2. A normal request right after uses the registered path and pool.
      res = await call("/x", { "x-test-user": "alice" });
      body = await res.json();
      assertEquals(body.servicePath, `${f.registered}${FN}`);
      assertEquals(res.headers.get(SERVED_FROM_HEADER), null);
      opts = created.at(-1);
      assertEquals(opts.forceCreate, false);
      assertEquals(opts.noModuleCache, false);
      assertEquals(opts.importMapPath, `${f.registered}${IMPORTS}`);

      // 3. Invalid override → 400, the worker is never called.
      const before = created.length;
      res = await call("/x", { "x-test-user": "alice", [SERVE_FROM_HEADER]: f.outside });
      assertEquals(res.status, 400);
      assert((await res.json()).error.includes("not inside the devx workspace"));
      assertEquals(created.length, before);

      // 4. Unauthenticated (auth-exempt path) → 403.
      res = await call("/open", { [SERVE_FROM_HEADER]: f.copy });
      assertEquals(res.status, 403);
      await res.body?.cancel();
      assertEquals(created.length, before);

      // 5. Flag off → header ignored, stripped, normal worker.
      Deno.env.set("DEVX_HOT_RELOAD", "false");
      res = await call("/x", { "x-test-user": "alice", [SERVE_FROM_HEADER]: f.copy });
      body = await res.json();
      assertEquals(res.status, 200);
      assertEquals(body.servicePath, `${f.registered}${FN}`);
      assertEquals(body.sawHeader, null);
      assertEquals(res.headers.get(SERVED_FROM_HEADER), null);
    } finally {
      await new Promise<void>((r) => server ? server.close(() => r()) : r());
      g.EdgeRuntime = savedRuntime;
      for (const [k, v] of Object.entries(saved)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
      await Deno.remove(f.tmp, { recursive: true });
    }
  },
});
