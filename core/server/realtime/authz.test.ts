import { assertEquals } from "jsr:@std/assert";
import { Pool } from "pg";
import { checkAuthorization } from "./authz.ts";
import type { AccessTokenClaims } from "../auth/jwt.ts";

// DB-backed: private-channel read/write authz follows RLS policies on
// realtime.messages, keyed on realtime.topic(). Requires the realtime migrations
// applied to the target DB: V4 is what enables RLS. Skips cleanly without DATABASE_URL.
// sanitizeResources/sanitizeOps disabled: checkAuthorization uses the shared
// module-level pool from db.ts, which we intentionally leave open (mirrors
// subscriptions.test.ts / walrus.test.ts).
Deno.test({
  name: "private topic authz follows realtime.messages RLS policies",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
  const url = Deno.env.get("DATABASE_URL");
  if (!url) {
    console.warn("skip: DATABASE_URL not set");
    return;
  }
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query(`
      DROP POLICY IF EXISTS rt_read_room1 ON realtime.messages;
      DROP POLICY IF EXISTS rt_write_room2 ON realtime.messages;
      CREATE POLICY rt_read_room1 ON realtime.messages FOR SELECT TO authenticated
        USING (realtime.topic() = 'room1');
      CREATE POLICY rt_write_room2 ON realtime.messages FOR INSERT TO authenticated
        WITH CHECK (realtime.topic() = 'room2');`);

    const claims = { role: "authenticated", sub: "u1", exp: 9999999999 } as unknown as AccessTokenClaims;

    // room1: SELECT policy matches → read; no INSERT policy matches → no write.
    const room1 = await checkAuthorization(claims, "room1");
    assertEquals(room1.read, true);
    assertEquals(room1.write, false);

    // other-room: no policy matches → neither read nor write.
    const other = await checkAuthorization(claims, "other-room");
    assertEquals(other.read, false);
    assertEquals(other.write, false);

    // room2: INSERT policy matches → write; no SELECT policy matches → no read.
    const room2 = await checkAuthorization(claims, "room2");
    assertEquals(room2.write, true);
    assertEquals(room2.read, false);
    assertEquals(room2.presence, { read: false, write: true });

    // Policies can tell the two extensions apart.
    await pool.query(`CREATE POLICY rt_presence_room3 ON realtime.messages FOR ALL TO authenticated
      USING (realtime.topic() = 'room3' AND extension = 'presence')`);
    assertEquals(await checkAuthorization(claims, "room3"), {
      read: false,
      write: false,
      presence: { read: true, write: true },
    });
  } finally {
    await pool.query(`
      DROP POLICY IF EXISTS rt_read_room1 ON realtime.messages;
      DROP POLICY IF EXISTS rt_write_room2 ON realtime.messages;
      DROP POLICY IF EXISTS rt_presence_room3 ON realtime.messages;`).catch(() => {});
    await pool.end();
  }
  },
});

Deno.test({
  name: "realtime.send as an app role needs an INSERT policy; the owner does not",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const url = Deno.env.get("DATABASE_URL");
    if (!url) {
      console.warn("skip: DATABASE_URL not set");
      return;
    }
    const pool = new Pool({ connectionString: url, max: 1 });
    const topic = `send-${crypto.randomUUID()}`;
    const send = async (role?: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (role) await client.query("SELECT set_config('role', $1, true)", [role]);
        await client.query("SELECT realtime.send('{}'::jsonb, 'e', $1, false)", [topic]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const r = await pool.query("SELECT count(*)::int AS n FROM realtime.messages WHERE topic = $1", [topic]);
      return r.rows[0].n;
    };
    try {
      await pool.query("DROP POLICY IF EXISTS rt_send ON realtime.messages");
      assertEquals(await send(), 1);
      assertEquals(await send("authenticated"), 1); // refused with a warning
      await pool.query(`CREATE POLICY rt_send ON realtime.messages FOR INSERT TO authenticated
        WITH CHECK (realtime.topic() LIKE 'send-%' AND private = false)`);
      assertEquals(await send("authenticated"), 2);
      assertEquals(await send("anon"), 2);
      await pool.query("SELECT realtime.send_binary('\\x01'::bytea, 'e', $1, false)", [topic]);
      assertEquals((await pool.query("DELETE FROM realtime.messages WHERE topic = $1", [topic])).rowCount, 3);
    } finally {
      await pool.query("DROP POLICY IF EXISTS rt_send ON realtime.messages").catch(() => {});
      await pool.end();
    }
  },
});

// Pure (no DB): the role allowlist short-circuits BEFORE getPool()/SET ROLE, so an
// unexpected/NULL role can never revert current_user to the privileged pool role.
// Deny-all with no DATABASE_URL needed.
Deno.test("checkAuthorization fails closed on unexpected/missing role", async () => {
  const missing = await checkAuthorization({} as unknown as AccessTokenClaims, "room1");
  const none = { read: false, write: false, presence: { read: false, write: false } };
  assertEquals(missing, none);

  const privileged = await checkAuthorization(
    { role: "postgres", sub: "u1", exp: 9999999999 } as unknown as AccessTokenClaims,
    "room1",
  );
  assertEquals(privileged, none);

  const allowed = new Set(["authenticated", "anon", "service_role"]);
  assertEquals(allowed.has("postgres"), false);
});
