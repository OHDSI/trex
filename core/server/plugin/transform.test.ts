import { assertEquals } from "jsr:@std/assert";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";

// Lets the modules build their pools; Pool.prototype.query is stubbed below.
if (!Deno.env.get("DATABASE_URL")) Deno.env.set("DATABASE_URL", "postgres://u:p@127.0.0.1:1/none");
const { REQUIRED_URL_SCOPES, ROLE_SCOPES } = await import("./function.ts");
const { addTransformPlugin, endpointUrlPattern, registerTransformEndpoints } = await import("./transform.ts");

Deno.test("endpointUrlPattern covers exactly one endpoint", () => {
  const re = new RegExp(endpointUrlPattern("a.b", "/orders+x"));
  for (const url of ["/plugins/transform/a.b/orders+x", "/plugins/transform/a.b/orders+x/"]) {
    assertEquals(re.test(url), true, url);
  }
  for (const url of ["orders+xy", "orders+x/raw", "orders+x//", "ordersx", "orderss"].map((p) => `/plugins/transform/a.b/${p}`)) {
    assertEquals(re.test(url), false, url);
  }
  assertEquals(re.test("/plugins/transform/a-b/orders+x"), false);
});

Deno.test({
  name: "transform endpoints are readable with their own role only",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // deno-lint-ignore no-explicit-any
    const g = globalThis as any;
    const saved = { trex: g.Trex, query: Pool.prototype.query, scopes: REQUIRED_URL_SCOPES.splice(0) };
    const model = (name: string, endpoint_path: string, endpoint_roles: string) => ({ name, endpoint_path, endpoint_roles, endpoint_formats: "json" });
    let models = [
      model("orders", "/orders", "orders-role"),
      model("orders_raw", "/orders-raw", "raw-role"),
      model("orders_audit", "/orders/audit", "audit-role"),
    ];
    g.Trex = {
      TrexDB: class {
        execute(sql: string) {
          return Promise.resolve({ rows: sql.includes("trex_transform_compile") ? models : [{ sql }] });
        }
      },
    };
    let roles: string[] = [];
    // deno-lint-ignore no-explicit-any
    (Pool.prototype as any).query = (sql: string) =>
      Promise.resolve({ rows: sql.includes("user_role") ? roles.map((name) => ({ name })) : [] });

    const { default: express } = await import("express");
    const app = express();
    // deno-lint-ignore no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.vouched = { userId: "u1", role: req.headers["x-test-role"] ?? "user", claims: {} };
      next();
    });
    addTransformPlugin(app, {}, "/tmp/none", "shop");
    // deno-lint-ignore no-explicit-any
    let server: any;
    try {
      const port = await new Promise<number>((r) => {
        server = app.listen(0, () => r((server.address() as AddressInfo).port));
      });
      const get = async (path: string, role?: string, headers = {}) => {
        roles = role ? [role] : [];
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
        await res.body?.cancel();
        return res.status;
      };
      await registerTransformEndpoints("shop", "db", "main");
      const base = "/plugins/transform/shop";

      for (const [path, role] of [["/orders", "orders-role"], ["/orders-raw", "raw-role"], ["/orders/audit", "audit-role"]]) {
        assertEquals(await get(base + path, role), 200, path);
        assertEquals(await get(base + path), 403, path);
        assertEquals(await get(base + path, undefined, { "x-test-role": "admin" }), 200, path);
        for (const other of ["orders-role", "raw-role", "audit-role"].filter((r) => r !== role)) {
          assertEquals(await get(base + path, other), 403, `${path} with ${other}`);
        }
      }
      assertEquals(await get("/PLUGINS/Transform/Shop/orders"), 403);
      assertEquals(await get("/PLUGINS/Transform/Shop/orders", "orders-role"), 200);

      // Registering again replaces the rules of the previous set.
      models = [model("orders", "/orders", "raw-role")];
      await registerTransformEndpoints("shop", "db", "main");
      assertEquals(REQUIRED_URL_SCOPES.map((e) => e.path), [endpointUrlPattern("shop", "/orders")]);
      assertEquals(await get(`${base}/orders`, "orders-role"), 403);
      assertEquals(await get(`${base}/orders`, "raw-role"), 200);
      assertEquals(await get(`${base}/orders-raw`, "raw-role"), 404);
    } finally {
      await new Promise<void>((r) => server ? server.close(() => r()) : r());
      g.Trex = saved.trex;
      Pool.prototype.query = saved.query;
      REQUIRED_URL_SCOPES.splice(0, REQUIRED_URL_SCOPES.length, ...saved.scopes);
      for (const r of ["orders-role", "raw-role", "audit-role"]) delete ROLE_SCOPES[r];
    }
  },
});
