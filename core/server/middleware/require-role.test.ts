import { assertEquals } from "jsr:@std/assert";
if (!Deno.env.get("DATABASE_URL")) Deno.env.set("DATABASE_URL", "postgres://u:p@127.0.0.1:1/none");
const { requireRole } = await import("./require-role.ts");

async function run(ctx: { role?: string; user?: string; roles?: string[] }, storedAdmin = false) {
  let status = 200;
  let body: Record<string, unknown> = {};
  // deno-lint-ignore no-explicit-any
  const res: any = { status: (s: number) => (status = s, res), json: (b: any) => (body = b, res) };
  // deno-lint-ignore no-explicit-any
  const req: any = {
    pgSettings: { "app.user_id": ctx.user, "app.user_role": ctx.role },
    applicationRoles: ctx.roles ?? [],
  };
  let passed = false;
  await requireRole("devx", () => Promise.resolve(storedAdmin))(req, res, () => passed = true);
  return { status, passed, body };
}

Deno.test("requireRole admits role holders, admins and stored admins", async () => {
  assertEquals((await run({ user: "u", role: "user", roles: ["devx"] })).passed, true);
  assertEquals((await run({ user: "u", role: "admin" })).passed, true);
  // The service role: admin settings without a user.
  assertEquals((await run({ role: "admin" })).passed, true);
  // A token minted for an admin account carries no trex_role.
  assertEquals((await run({ user: "u", role: "user" }, true)).passed, true);
});

Deno.test("requireRole refuses everyone else and names the role", async () => {
  const other = await run({ user: "u", role: "user", roles: ["reports"] });
  assertEquals([other.passed, other.status, other.body.required_role], [false, 403, "devx"]);
  assertEquals((await run({})).status, 401);
});
