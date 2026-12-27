import { assert, assertEquals } from "jsr:@std/assert";
import { _resetRootKeyCache } from "../auth/keys.ts";
import {
  _resetJwtSecretCache,
  generateAnonKey,
  generateServiceRoleKey,
  signAccessToken,
  verifyAccessToken,
} from "../auth/jwt.ts";
import { pgRoleForUserRole } from "../lib/pg-role.ts";
import { authContext } from "./auth-context.ts";
import { __setVouchResolverForTest, vouchExchange } from "./vouch-exchange.ts";

const VALID_ROOT = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

function setRoot() {
  _resetRootKeyCache();
  _resetJwtSecretCache();
  Deno.env.set("TREX_ROOT_KEY", VALID_ROOT);
}

const VOUCH = {
  "x-trex-vouched-login": "jane",
  "x-trex-vouched-issuer": "webapi",
};
const VOUCH_NAMES = ["x-trex-vouched-login", "x-trex-vouched-role", "x-trex-vouched-issuer"];

interface Outcome {
  // deno-lint-ignore no-explicit-any
  req: any;
  nexts: number;
  status?: number;
}

/** Runs the exchange, then authContext if the exchange let the request on. */
async function run(headers: Record<string, string>, path = "/"): Promise<Outcome> {
  // deno-lint-ignore no-explicit-any
  const req: any = { path, headers: { ...headers } };
  const out: Outcome = { req, nexts: 0 };
  // deno-lint-ignore no-explicit-any
  const res: any = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json() {
      return res;
    },
  };
  await vouchExchange(req, res, () => { out.nexts++; });
  if (out.nexts === 1) {
    // deno-lint-ignore no-explicit-any
    await authContext(req, {} as any, () => {});
  }
  return out;
}

function noVouchHeadersLeft(req: { headers: Record<string, unknown> }) {
  for (const n of VOUCH_NAMES) assertEquals(req.headers[n], undefined, n);
}

Deno.test("a request with no vouch is left exactly as it was", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.reject(new Error("must not be called")));
  const apikey = await generateServiceRoleKey();
  const { req, nexts } = await run({ apikey });
  assertEquals(nexts, 1);
  assertEquals(req.headers.apikey, apikey);
  assertEquals(req.pgSettings.role, "service_role");
  assertEquals(req.pgSettings["app.user_role"], "admin");
});

Deno.test("service key + vouched user continues as that user", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { req, nexts } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "user" });
  assertEquals(nexts, 1);
  assertEquals(req.pgSettings["app.user_id"], "user-42");
  assertEquals(req.pgSettings["app.user_role"], "user");
  assertEquals(req.pgSettings.role, pgRoleForUserRole("user"));
  assertEquals(JSON.parse(req.pgSettings["request.jwt.claims"]).sub, "user-42");
});

Deno.test("service key + vouched admin is an admin with a user id", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { req } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "admin" });
  assertEquals(req.pgSettings["app.user_id"], "user-42");
  assertEquals(req.pgSettings["app.user_role"], "admin");
});

Deno.test("the service key does not travel past the exchange", async () => {
  // Routes mounted ahead of authContext (PostgREST, edge functions, realtime)
  // read `apikey` themselves and promote it to the bearer. If the service key
  // were still there, a vouched non-admin would be service_role on them.
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { req } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "user" });
  noVouchHeadersLeft(req);
  const claims = await verifyAccessToken(req.headers.apikey);
  assert(claims, "apikey is a token trex itself verifies");
  assertEquals(claims.sub, "user-42");
  assertEquals(claims.role, "authenticated");
  assertEquals(claims.app_metadata.trex_role, "user");
  assertEquals(req.headers.authorization, `Bearer ${req.headers.apikey}`);
});

Deno.test("a vouched admin's token says admin", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { req } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "admin" });
  const claims = await verifyAccessToken(req.headers.apikey);
  assertEquals(claims?.app_metadata.trex_role, "admin");
});

Deno.test("the front end's own Authorization is kept for the plugin behind it", async () => {
  // The agent hands the caller's bearer to its tools, which call the front end
  // back with it. trex cannot verify that token and must not replace it.
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { req } = await run({
    apikey,
    authorization: "Bearer webapi-token",
    ...VOUCH,
    "x-trex-vouched-role": "user",
  });
  assertEquals(req.headers.authorization, "Bearer webapi-token");
  assertEquals(req.pgSettings["app.user_id"], "user-42");
  assertEquals((await verifyAccessToken(req.headers.apikey))?.sub, "user-42");
});

Deno.test("a percent-encoded login is decoded before it is resolved", async () => {
  setRoot();
  let seen = "";
  __setVouchResolverForTest((v) => {
    seen = v.login;
    return Promise.resolve("user-42");
  });
  const apikey = await generateServiceRoleKey();
  await run({
    apikey,
    "x-trex-vouched-login": "m%C3%BCller%20a",
    "x-trex-vouched-issuer": "webapi",
    "x-trex-vouched-role": "user",
  });
  assertEquals(seen, "müller a");
});

Deno.test("vouching without any key is dropped and the request is anonymous", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.reject(new Error("must not be called")));
  const { req, nexts } = await run({ ...VOUCH, "x-trex-vouched-role": "admin" });
  assertEquals(nexts, 1);
  noVouchHeadersLeft(req);
  assertEquals(req.pgSettings, { role: "anon" });
});

Deno.test("vouching next to the anon key is dropped", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.reject(new Error("must not be called")));
  const apikey = await generateAnonKey();
  const { req } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "admin" });
  noVouchHeadersLeft(req);
  assertEquals(req.pgSettings.role, "anon");
  assertEquals(req.headers.apikey, apikey);
});

Deno.test("vouching next to a user's own bearer does not change who they are", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.reject(new Error("must not be called")));
  const token = await signAccessToken({ id: "u1", email: "a@x.test", role: "user" }, "sess1");
  const { req } = await run({
    authorization: `Bearer ${token}`,
    ...VOUCH,
    "x-trex-vouched-role": "admin",
  });
  noVouchHeadersLeft(req);
  assertEquals(req.pgSettings["app.user_id"], "u1");
  assertEquals(req.pgSettings["app.user_role"], "user");
});

Deno.test("a malformed vouch next to the service key is refused, not promoted", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.resolve("user-42"));
  const apikey = await generateServiceRoleKey();
  const { nexts, status } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "root" });
  assertEquals(nexts, 0);
  assertEquals(status, 401);
});

Deno.test("a vouch that cannot be resolved is refused", async () => {
  setRoot();
  __setVouchResolverForTest(() => Promise.reject(new Error("db down")));
  const apikey = await generateServiceRoleKey();
  const { nexts, status } = await run({ apikey, ...VOUCH, "x-trex-vouched-role": "user" });
  assertEquals(nexts, 0);
  assertEquals(status, 401);
});

Deno.test("Pythia callbacks must match the vouched WebAPI account", async () => {
  setRoot();
  const previous = Deno.env.get("TREX_PYTHIA_VERIFY_ACTOR");
  Deno.env.set("TREX_PYTHIA_VERIFY_ACTOR", "true");
  const original = globalThis.fetch;
  const path = "/plugins/ohdsi/pythia/chat";
  const headers = { ...VOUCH, "x-trex-vouched-role": "user", apikey: await generateServiceRoleKey() };
  __setVouchResolverForTest(() => Promise.resolve("shadow-jane"));
  try {
    globalThis.fetch = async (_, init) => Response.json({
      user: { login: new Headers(init?.headers).get("authorization") === "Bearer mine" ? "jane" : "other" },
    });
    assertEquals((await run(headers, path)).status, 401);
    assertEquals((await run({ ...headers, authorization: "Bearer other" }, path)).status, 403);
    const result = await run({ ...headers, authorization: "Bearer mine" }, path);
    assertEquals(result.nexts, 1);
    assertEquals(result.req.pgSettings["app.user_id"], "shadow-jane");
    assertEquals(result.req.headers.authorization, "Bearer mine");
  } finally {
    globalThis.fetch = original;
    if (previous === undefined) Deno.env.delete("TREX_PYTHIA_VERIFY_ACTOR");
    else Deno.env.set("TREX_PYTHIA_VERIFY_ACTOR", previous);
  }
});
