import type { Pool, PoolClient } from "pg";
import { encryptWithDek } from "../auth/dek.ts";
import { type Connection, github } from "./github.ts";
import {
  allowedUsers,
  authorize,
  check,
  type DiscordEnv,
  eligible,
  type Project,
  projects,
  type Sender,
  type Settings,
  validateSettings,
} from "./policy.ts";

type DB = Pool | PoolClient;
export type Row = {
  id: string;
  project: Project;
  tag: string;
  sha: string;
  requester: string;
  guild_id: string;
  channel_id: string;
  parent_id?: string;
  status: string;
  confirmed_at: Date;
  updated_at: Date;
  run_url?: string;
  release_url?: string;
  detail?: string;
};
export const sender = (r: Row): Sender => ({
  userId: r.requester,
  channel: r.channel_id,
  guild: r.guild_id,
  parent: r.parent_id,
});
export async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
export async function settings(db: DB, lock = false): Promise<Settings> {
  const { rows: [state] } = await db.query(
    "SELECT enabled,revision FROM claw.release_settings" + (lock ? " FOR UPDATE" : ""),
  );
  const projects = (await db.query("SELECT * FROM claw.release_projects ORDER BY project")).rows;
  const grants =
    (await db.query("SELECT * FROM claw.release_permissions ORDER BY discord_user_id,project")).rows;
  return { ...state, projects, grants };
}
export async function connection(db: DB): Promise<Connection> {
  return (await db.query("SELECT app_id,installation_id,encrypted_key FROM claw.release_settings")).rows[0];
}

export async function overview(pool: Pool, env: DiscordEnv) {
  return await transaction(pool, async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const state = await settings(db);
    const { rows: [app] } = await db.query(
      "SELECT app_id,installation_id,encrypted_key IS NOT NULL AS connected FROM claw.release_settings",
    );
    const history = (await db.query("SELECT * FROM claw.releases ORDER BY created_at DESC LIMIT 50")).rows;
    const audit = (await db.query("SELECT * FROM claw.release_audit ORDER BY id DESC LIMIT 100")).rows;
    const mapped = (await db.query("SELECT to_regclass('devx.user_map') AS relation")).rows[0].relation;
    const users = mapped
      ? (await db.query(
        "SELECT discord_user_id,coalesce(display_name,github_login) AS label FROM devx.user_map",
      )).rows
      : [];
    const names = new Map<string, string>();
    for (const id of allowedUsers(env)) if (eligible(env, id)) names.set(id, id);
    for (const u of users) if (eligible(env, u.discord_user_id)) names.set(u.discord_user_id, u.label);
    return {
      ...state,
      app,
      history,
      audit,
      users: Array.from(names, ([id, label]) => ({ id, label })),
      restricted: allowedUsers(env).length > 0,
      discord: Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_PUBLIC_KEY && env.DISCORD_APPLICATION_ID),
      repositories: projects,
    };
  });
}

export type AppInput = { app_id: string; installation_id: string; private_key: string };
export async function saveSettings(
  pool: Pool,
  env: DiscordEnv,
  actor: string,
  value: Settings & { app?: AppInput | null },
) {
  validateSettings(value, env);
  let app: Connection | undefined;
  if (value.app) {
    const { app_id, installation_id, private_key } = value.app;
    check(
      [app_id, installation_id].every((id) => typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id)) &&
        typeof private_key === "string" && private_key.includes("PRIVATE KEY"),
      "Enter valid GitHub App credentials.",
    );
    app = { app_id, installation_id, encrypted_key: await encryptWithDek(private_key.trim()) };
    // Validate the installation and repository-scoped permissions without creating any refs.
    await testConnection(app);
  }
  await transaction(pool, async (db) => {
    const before = await settings(db, true);
    check(before.revision === value.revision, "Settings changed. Reload and try again.");
    if (app) {
      await db.query("UPDATE claw.release_settings SET app_id=$1,installation_id=$2,encrypted_key=$3", [
        app.app_id,
        app.installation_id,
        app.encrypted_key,
      ]);
    }
    if (value.app === null) {
      await db.query("UPDATE claw.release_settings SET app_id=NULL,installation_id=NULL,encrypted_key=NULL");
    }
    check(
      !value.enabled || Boolean((await connection(db)).encrypted_key),
      "Connect the release app before enabling releases.",
    );
    await db.query("UPDATE claw.release_settings SET enabled=$1,revision=revision+1", [value.enabled]);
    for (const p of value.projects) {
      await db.query("UPDATE claw.release_projects SET enabled=$2,require_green_ci=$3 WHERE project=$1", [
        p.project,
        p.enabled,
        p.require_green_ci,
      ]);
    }
    await db.query("DELETE FROM claw.release_permissions");
    for (const g of value.grants) {
      const old = before.grants.find((x) =>
        x.project === g.project && x.discord_user_id === g.discord_user_id && x.stable === g.stable &&
        x.prerelease === g.prerelease
      ) as { granted_by?: string; created_at?: Date } | undefined;
      await db.query(
        "INSERT INTO claw.release_permissions(project,discord_user_id,prerelease,stable,granted_by,created_at) VALUES($1,$2,$3,$4,$5,coalesce($6,now()))",
        [
          g.project,
          g.discord_user_id,
          g.prerelease,
          g.stable,
          old?.granted_by ?? actor,
          old?.created_at ?? null,
        ],
      );
    }
    // Never let an old preview become valid again after revoke/regrant or key rotation.
    await db.query(
      "UPDATE claw.releases SET status='cancelled', detail='Settings changed',updated_at=now() WHERE status IN ('pending','queued')",
    );
    const after = await settings(db);
    await db.query("INSERT INTO claw.release_audit(actor,event,data) VALUES($1,'settings',$2)", [
      "admin:" + actor,
      JSON.stringify({
        before,
        after,
        connection: app ? "updated" : value.app === null ? "removed" : "unchanged",
      }),
    ]);
  });
}
export async function testConnection(app: Connection) {
  for (const key of Object.keys(projects) as Project[]) {
    const client = await github(app, key, true);
    await client.head();
  }
}
export async function decide(pool: Pool, env: DiscordEnv, s: Sender, id: string, confirm: boolean) {
  return await transaction(pool, async (db) => {
    const policy = await settings(db, true);
    const row = (await db.query(
      "SELECT * FROM claw.releases WHERE id=$1 AND requester=$2 AND channel_id=$3 AND guild_id=$4 AND status='pending' AND expires_at>clock_timestamp() FOR UPDATE",
      [id, s.userId, s.channel, s.guild],
    )).rows[0] as Row;
    check(row, "This confirmation is unavailable, expired or belongs to someone else.");
    authorize(policy, env, s, row.project, row.tag);
    if (confirm) {
      const busy = await db.query(
        "SELECT 1 FROM claw.releases WHERE project=$1 AND status IN ('queued','publishing','running')",
        [row.project],
      );
      check(!busy.rows.length, "A release is already running for this project.");
      await db.query(
        "UPDATE claw.releases SET status='queued',confirmed_at=now(),confirmed_by=$2,updated_at=now() WHERE id=$1",
        [id, s.userId],
      );
    } else {await db.query(
        "UPDATE claw.releases SET status='cancelled',updated_at=now(),notified=true WHERE id=$1",
        [id],
      );}
    return row;
  });
}
