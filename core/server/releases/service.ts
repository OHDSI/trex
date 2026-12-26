import type { Pool } from "pg";
import { type GitHub, github } from "./github.ts";
import {
  allowed,
  authorize,
  check,
  type Command,
  type DiscordEnv,
  type Project,
  projects,
  ReleaseError,
  type Sender,
  version,
} from "./policy.ts";
import { connection, type Row, sender, settings, transaction } from "./store.ts";

export type Reply = { content: string; buttons?: string };
export type Post = (channel: string, reply: Reply) => Promise<void>;
export const message = (e: unknown) =>
  e instanceof ReleaseError ? e.message : "Release service unavailable. Please try again later.";
export const help =
  "Use release trex 0.5.0-beta.2, release status trex, latest releases, what changed since the last release for trex, or suggest next version for trex. Projects: trex, sibyl, pythia.";

async function target(client: GitHub, tag: string, green: boolean, expected?: string) {
  const sha = await client.head();
  check(!expected || sha === expected, "Main changed. Request a fresh preview.");
  check(!await client.tag(tag), "That tag already exists.");
  const ok = await client.ci(sha);
  check(!green || ok, "Main has pending, missing or unsuccessful CI checks.");
  return { sha, ok };
}

export class Releases {
  constructor(
    readonly pool: Pool,
    readonly environment: () => DiscordEnv,
    readonly post: Post,
    readonly connect = github,
  ) {}
  async request(cmd: Command, s: Sender, eventId: string): Promise<Reply> {
    check(allowed(this.environment(), s), "Discord access denied.");
    if (cmd.kind === "help") return { content: help };
    const policy = await settings(this.pool);
    const app = await connection(this.pool);
    if (cmd.kind === "latest") {
      const lines = await Promise.all((Object.keys(projects) as Project[]).map(async (project) => {
        const latest = await (await this.connect(app, project)).latest();
        return project + ": " + (latest ? latest.tag_name + " " + latest.html_url : "No releases");
      }));
      return { content: lines.join("\n") };
    }
    check("project" in cmd, "Use the confirmation buttons.");
    const { project } = cmd;
    if (cmd.kind === "status") {
      const row = (await this.pool.query(
        "SELECT * FROM claw.releases WHERE project=$1 AND confirmed_at IS NOT NULL ORDER BY confirmed_at DESC LIMIT 1",
        [project],
      )).rows[0];
      return { content: row ? describe(row) : "No Claw releases for " + project };
    }
    if (cmd.kind !== "release") {
      return { content: await (await this.connect(app, project)).summary(cmd.kind === "suggest") };
    }
    const config = authorize(policy, this.environment(), s, project, cmd.tag);
    const client = await this.connect(app, project);
    const { sha, ok } = await target(client, cmd.tag, config.require_green_ci);
    const latest = await client.latest();
    const id = await transaction(this.pool, async (db) => {
      const fresh = await settings(db, true);
      authorize(fresh, this.environment(), s, project, cmd.tag);
      check(fresh.revision === policy.revision, "Settings changed. Request a new release.");
      const result = await db.query(
        `INSERT INTO claw.releases(interaction_id,project,tag,sha,requester,guild_id,channel_id,parent_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [eventId, project, cmd.tag, sha, s.userId, s.guild, s.channel, s.parent],
      );
      check(result.rows.length, "This request has already been processed.");
      return result.rows[0].id;
    });
    return {
      buttons: id,
      content: `**${projects[project].repo} · ${cmd.tag}**  (${
        version(cmd.tag).prerelease ? "prerelease · next" : "stable · latest"
      })
main · ${sha}
Previous release: ${latest?.tag_name ?? "none"} · CI: ${ok ? "passed" : "not green (optional)"}
Only <@${s.userId}> can confirm. Expires in 10 minutes.`,
    };
  }

  // A short persisted lease ensures another host can resume after a restart.
  async tick() {
    await this.pool.query(
      "UPDATE claw.releases SET status='expired',updated_at=now(),notified=true WHERE status='pending' AND expires_at<=now()",
    );
    const claimed = await this.pool.query(`UPDATE claw.releases SET poll_after=now()+interval '3 minutes'
    WHERE id IN (SELECT id FROM claw.releases WHERE NOT notified AND poll_after<=now()
      AND status IN ('queued','publishing','running','published','failed','cancelled')
      ORDER BY poll_after LIMIT 6 FOR UPDATE SKIP LOCKED) RETURNING *`);
    await Promise.allSettled(claimed.rows.map((r: Row) =>
      this.process(r).catch(() => {
        console.warn("Claw release poll will retry", r.id);
      })
    ));
  }
  private async process(row: Row) {
    if (["published", "failed", "cancelled"].includes(row.status)) {
      if (allowed(this.environment(), sender(row))) {
        await this.post(row.channel_id, { content: describe(row) });
      }
      await this.pool.query("UPDATE claw.releases SET notified=true WHERE id=$1", [row.id]);
      return;
    }
    if (Date.now() - new Date(row.confirmed_at).getTime() > 24 * 3600_000) {
      await this.update(
        row,
        "failed",
        "Timed out waiting for GitHub. Check the tag and workflow before retrying.",
      );
      return;
    }
    if (row.status === "queued") {
      try {
        const env = this.environment();
        const original = await settings(this.pool);
        const cfg = authorize(original, env, sender(row), row.project, row.tag);
        const client = await this.connect(await connection(this.pool), row.project, true);
        await target(client, row.tag, cfg.require_green_ci, row.sha);
        // Persist the intent before crossing the network. Never replay a possibly successful POST.
        const changed = await this.pool.query(
          "UPDATE claw.releases SET status='publishing',updated_at=now() WHERE id=$1 AND status='queued' RETURNING *",
          [row.id],
        );
        if (!changed.rowCount) return;
        row.status = "publishing";
        await transaction(this.pool, async (db) => {
          const policy = await settings(db, true);
          check(original.revision === policy.revision, "Settings changed. Request a fresh preview.");
          authorize(policy, this.environment(), sender(row), row.project, row.tag);
          const live = await db.query(
            "SELECT 1 FROM claw.releases WHERE id=$1 AND status='publishing' AND confirmed_at>now()-interval '10 minutes' FOR UPDATE",
            [row.id],
          );
          check(live.rowCount, "Confirmation is no longer current.");
          check(await client.head() === row.sha, "Main changed. Request a new preview.");
          authorize(policy, this.environment(), sender(row), row.project, row.tag);
          await client.create(row.tag, row.sha);
        });
      } catch (e) {
        if (row.status === "publishing" && !(e instanceof ReleaseError)) throw e;
        await this.update(row, "failed", message(e));
        return;
      }
    }
    const read = await this.connect(await connection(this.pool), row.project);
    if (row.status === "publishing") {
      const found = await read.tag(row.tag);
      if (found !== row.sha) {
        await this.update(row, "failed", "Could not verify tag at the requested commit. Check GitHub.");
        return;
      }
    }
    const progress = await read.progress(row.tag, row.sha);
    if (progress.status === "running") {
      const changed = await this.pool.query(
        `UPDATE claw.releases SET run_url=$2,updated_at=now(),poll_after=now()+interval '45 seconds'
     WHERE id=$1 AND status='running'`,
        [row.id, progress.url],
      );
      if (!changed.rowCount) await this.update(row, "running", undefined, progress.url);
      if ((!row.run_url && progress.url) || row.status === "publishing") {
        if (allowed(this.environment(), sender(row))) {
          await this.post(row.channel_id, {
            content: `${row.project} ${row.tag} started. ${progress.url ?? "Waiting for GitHub Actions."}`,
          });
        }
      }
    } else await this.update(row, progress.status, progress.detail, progress.url, progress.release);
  }
  private async update(row: Row, status: string, detail?: string, url?: string, release?: string) {
    await this.pool.query(
      `UPDATE claw.releases SET status=$2,detail=$3,run_url=coalesce($4,run_url),release_url=$5,
    updated_at=now(),poll_after=now() WHERE id=$1 AND status=$6`,
      [row.id, status, detail, url, release, row.status],
    );
  }
}
function describe(r: Row) {
  return [r.project, r.tag, "·", r.status, r.detail, r.run_url, r.release_url].filter(Boolean).join(" ");
}
