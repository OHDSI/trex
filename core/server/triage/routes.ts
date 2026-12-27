import express from "express";
import type { Pool } from "pg";
import { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { BASE_PATH } from "../config.ts";
import { apiLimiter } from "../middleware/rate-limit.ts";
import { verifyAccessToken } from "../auth/jwt.ts";
import { encryptWithDek } from "../auth/dek.ts";
import { verifyGitHubInbound } from "../agents/channels/vendor/github/verify.ts";
import { connect, secrets } from "./github.ts";
import { type Config, ensure, hash, Hold, kinds, type Repo, uuid, validate } from "./policy.ts";
import { audit, enqueue, start, transaction } from "./worker.ts";

function error(res: express.Response, e: unknown) {
  if (!res.headersSent) {
    res.status(e instanceof Hold ? 400 : 503).json({
      error: e instanceof Hold ? e.message : "Triage service unavailable",
    });
  }
}
export async function accept(db: Pool, r: Repo, delivery: string, event: string, raw: string) {
  const data = JSON.parse(raw);
  ensure(String(data.installation?.id) === r.config.installation, "Wrong installation");
  if (event !== "installation") ensure(String(data.repository?.id) === String(r.github_id), "Wrong repository");
  return await transaction(db, async (tx) => {
    const inserted = await tx.query(
      "INSERT INTO triage.deliveries(repo_id,delivery) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [r.id, delivery],
    );
    if (!inserted.rowCount) return;
    if (
      event === "installation" && ["deleted", "suspend"].includes(data.action) ||
      event === "issues" && data.action === "transferred"
    ) {
      await tx.query("UPDATE triage.repos SET paused=true WHERE id=$1", [r.id]);
      await audit(tx, r.id, "installation or transfer suspended");
    } else if (
      event === "issues" &&
      ["opened", "reopened", "closed", "edited", "labeled", "unlabeled", "assigned", "unassigned"].includes(
        data.action,
      ) && !data.issue?.pull_request && data.sender?.type !== "Bot"
    ) {
      await enqueue(tx, r, data.issue.number);
    } else if (event === "pull_request" || event === "check_run") {
      await tx.query(
        "UPDATE triage.jobs SET next_at=now() WHERE repo_id=$1 AND state='monitoring' AND (pr=$2 OR head_sha=$3)",
        [r.id, data.pull_request?.number, data.check_run?.head_sha],
      );
    }
  });
}
async function runner(db: Pool, r: Repo, req: express.Request, res: express.Response) {
  const token = req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (
    !token ||
    !(await db.query("UPDATE triage.repos SET runner_seen=now() WHERE id=$1 AND runner_hash=$2 AND version=$3", [
      r.id,
      hash(token),
      r.version,
    ])).rowCount
  ) return res.sendStatus(403);
  const live =
    ` FROM triage.tests t JOIN triage.jobs j ON j.id=t.job_id JOIN triage.repos r ON r.id=j.repo_id CROSS JOIN triage.control g
 WHERE j.repo_id=$1 AND j.lease=t.lease AND j.expires>now() AND r.version=j.version AND NOT r.paused AND NOT g.paused AND t.result IS NULL`;
  if (req.method === "POST" && req.params.action === "claim") {
    const row = (await db.query(
      `UPDATE triage.tests SET claimed=now() WHERE id=(SELECT t.id ${live} AND t.claimed IS NULL ORDER BY t.created LIMIT 1 FOR UPDATE OF t SKIP LOCKED)
   RETURNING id,payload`,
      [r.id],
    )).rows[0];
    return res.json(row ? { ...row, image: r.config.image } : null);
  }
  const id = req.params.task;
  if (req.method === "POST" && req.params.action === "result") {
    const { code, assertion } = req.body;
    ensure(Number.isInteger(code) && typeof assertion === "boolean", "Invalid test evidence");
    const result = await db.query(
      `UPDATE triage.tests SET result=$3 WHERE id=(SELECT t.id ${live} AND t.id=$2 AND claimed IS NOT NULL)`,
      [r.id, id, { code, assertion }],
    );
    return res.sendStatus(result.rowCount ? 204 : 409);
  }
  if (req.method === "GET" && req.params.action === "active") {
    const row = await db.query("SELECT t.id" + live + " AND t.id=$2 AND claimed IS NOT NULL", [r.id, id]);
    return res.sendStatus(row.rowCount ? 204 : 409);
  }
  if (req.method === "GET" && req.params.action === "archive") {
    const row =
      (await db.query("SELECT t.payload->>'source' AS sha" + live + " AND t.id=$2 AND claimed IS NOT NULL", [
        r.id,
        id,
      ])).rows[0];
    ensure(row, "Expired task");
    const gh = await connect(r.config, (await secrets(r)).key, r.github_id);
    const stream = Readable.fromWeb(await gh.archive(row.sha) as Parameters<typeof Readable.fromWeb>[0]);
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy()).pipe(res);
    return;
  }
  res.sendStatus(404);
}

export async function operate(db: Pool, r: Repo, user: string, id: string, action: string, revision: number) {
  await transaction(db, async (tx) => {
    const j = (await tx.query(
      `SELECT j.* FROM triage.jobs j JOIN triage.repos r ON j.repo_id=r.id CROSS JOIN triage.control g
    WHERE j.id=$1 AND j.repo_id=$2 AND j.revision=$3 AND r.version=$4 AND NOT g.paused AND NOT r.paused
    AND r.config->'operators' ? $5 FOR UPDATE OF j,r`,
      [id, r.id, revision, r.version, user],
    )).rows[0];
    ensure(j && j.state !== "restricted", "Stale decision or permission denied");
    if (action.startsWith("classify:")) {
      const kind = action.slice(9);
      ensure(kinds.includes(kind) && j.assessment && !j.lease && !j.intent && !j.pr, "Cannot correct this report");
      // Corrections update the inbox only. A manual classification cannot start a fix.
      await tx.query(
        "UPDATE triage.jobs SET human_kind=$2,revision=revision+1,state='held',reason='Manual classification',next_at=null,approved_by=null,approved_until=null WHERE id=$1",
        [id, kind],
      );
    } else if (action === "approve") {
      ensure(
        !j.lease && !j.replay && j.version === r.version && j.state === "awaiting_approval" &&
          r.config.mode === "approval",
        "Approval unavailable",
      );
      await tx.query(
        "UPDATE triage.jobs SET state='queued',approved_by=$2,approved_until=now()+interval '1 hour',next_at=now(),revision=revision+1 WHERE id=$1",
        [id, user],
      );
    } else if (action === "cancel" || action === "reject") {
      await tx.query(
        "UPDATE triage.jobs SET state=$2,lease=null,expires=null,next_at=null,approved_by=null,approved_until=null,revision=revision+1 WHERE id=$1",
        [id, action === "cancel" ? "cancelled" : "rejected"],
      );
    } else {
      ensure(["reclassify", "retry"].includes(action) && !j.lease && !j.pr && !j.intent, "Cannot repeat this job");
      await tx.query(
        `UPDATE triage.jobs SET state='received',human_kind=null,assessment=CASE WHEN $2 OR reason='Manual classification' THEN NULL ELSE assessment END,
     attempts=0,reason='',next_at=now(),approved_by=null,approved_until=null,revision=revision+1 WHERE id=$1`,
        [id, action === "reclassify"],
      );
    }
    await audit(tx, r.id, action, user, id, { revision });
  });
}

export function mountTriage(
  app: express.Express,
  db: Pool,
  enabled: () => boolean,
  notify: (channel: string, text: string) => Promise<void>,
) {
  const base = BASE_PATH + "/triage";
  const repo = async (id: string) => {
    ensure(enabled() && uuid.test(id), "Triage not installed or repository unavailable");
    const r = (await db.query<Repo>("SELECT * FROM triage.repos WHERE id=$1", [id])).rows[0];
    ensure(r, "Repository unavailable");
    return r;
  };
  app.post(
    base + "/github/:id",
    apiLimiter,
    express.raw({ type: "application/json", limit: "1mb", inflate: false }),
    async (req, res) => {
      try {
        const r = await repo(req.params.id);
        const delivery = req.get("x-github-delivery") || "";
        if (
          !uuid.test(delivery) || !req.body ||
          !await verifyGitHubInbound(
            new Request("https://localhost/", {
              method: "POST",
              headers: { "x-hub-signature-256": req.get("x-hub-signature-256") || "" },
              body: req.body,
            }),
            { webhookSecret: (await secrets(r)).secret },
          )
        ) return void res.sendStatus(401);
        if (!r.paused && r.config.mode !== "disabled") {
          await accept(
            db,
            r,
            delivery,
            req.get("x-github-event") || "",
            new TextDecoder("utf8", { fatal: true }).decode(req.body),
          );
        }
        res.sendStatus(202);
      } catch (e) {
        error(res, e);
      }
    },
  );
  app.all(
    [base + "/runner/:id/:action", base + "/runner/:id/:action/:task"],
    express.json({ limit: "2kb" }),
    async (req, res) => {
      try {
        await runner(db, await repo(req.params.id), req, res);
      } catch (e) {
        error(res, e);
      }
    },
  );
  app.all([base, base + "/:command"], apiLimiter, express.json({ limit: "128kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const header = req.get("authorization");
      const claims = header?.startsWith("Bearer ") ? await verifyAccessToken(header.slice(7)) : null;
      if (!claims?.sub || claims.role !== "authenticated" || !claims.session_id || !uuid.test(claims.session_id)) {
        return void res.sendStatus(403);
      }
      const user = claims.sub;
      const actor = (await db.query(
        `SELECT u.role FROM trexdb."user" u JOIN trexdb.refresh_token t ON t."userId"=u.id WHERE u.id=$1 AND t.session_id=$2
    AND NOT t.revoked AND u."deletedAt" IS NULL AND u.banned IS NOT TRUE AND u."mustChangePassword" IS NOT TRUE`,
        [user, claims.session_id],
      )).rows[0];
      if (!actor) return void res.sendStatus(403);
      const admin = actor.role === "admin" && claims.app_metadata?.trex_role === "admin";
      ensure(enabled(), "Triage plugin is not installed");
      const command = req.params.command;
      if (req.method === "GET" && !command) {
        const repos = (await db.query(
          "SELECT id,config,version,paused,owner_id,runner_seen>now()-interval '90 seconds' AS online FROM triage.repos WHERE $1 OR config->'operators' ? $2 ORDER BY repo",
          [admin, user],
        )).rows;
        const ids = repos.map((r) => r.id);
        const usage = (await db.query(
          `SELECT repo_id,count(*) FILTER (WHERE event='model') AS calls,
       count(*) FILTER (WHERE event='reserved') AS attempts,count(*) FILTER (WHERE event='assessment') AS classified
       FROM triage.audit WHERE repo_id=ANY($1) AND created>now()-interval '24 hours' GROUP BY repo_id`,
          [ids],
        )).rows;
        const scores = (await db.query(
          `SELECT repo_id,assessment->>'kind' AS predicted,human_kind AS actual,count(*) AS total
          FROM triage.jobs WHERE repo_id=ANY($1) AND human_kind IS NOT NULL AND assessment IS NOT NULL
          GROUP BY repo_id,predicted,human_kind ORDER BY repo_id,predicted,human_kind`,
          [ids],
        )).rows;
        const members = admin
          ? (await db.query(
            'SELECT id,email FROM trexdb."user" WHERE "deletedAt" IS NULL AND banned IS NOT TRUE ORDER BY email LIMIT 500',
          )).rows
          : [];
        const jobs = (await db.query(
          `SELECT id,repo_id,number,state,revision,reason,assessment,human_kind,pr,checks,evidence,updated,replay,session_id,base_sha
       FROM triage.jobs WHERE repo_id=ANY($1) AND ($2 OR state<>'restricted') ORDER BY updated DESC LIMIT 50 OFFSET $3`,
          [ids, admin, Math.max(0, Number(req.query.offset) || 0)],
        )).rows;
        const history = (await db.query(
          "SELECT job_id,actor,event,created,details FROM triage.audit WHERE repo_id=ANY($1) AND event<>'assessment' ORDER BY id DESC LIMIT 100",
          [ids],
        )).rows;
        return void res.json({
          user,
          admin,
          repos,
          jobs,
          history,
          usage,
          members,
          scores,
          paused: (await db.query("SELECT paused FROM triage.control")).rows[0].paused,
        });
      }
      if (req.method !== "POST") return void res.sendStatus(405);
      const b = req.body;
      if (command === "action") {
        await operate(db, await repo(b.id), user, b.job, b.action, b.revision);
        return void res.json({ ok: true });
      }
      if (!admin) return void res.sendStatus(403);
      if (command === "pause") {
        ensure(typeof b.paused === "boolean", "Invalid pause");
        await transaction(db, async (tx) => {
          await tx.query("UPDATE triage.control SET paused=$1", [b.paused]);
          if (b.paused) {
            await tx.query(
              "UPDATE triage.jobs SET state='cancelled',lease=null,expires=null,next_at=null,approved_by=null,approved_until=null WHERE lease IS NOT NULL OR approved_by IS NOT NULL",
            );
          }
          await tx.query("INSERT INTO triage.audit(repo_id,event,actor) SELECT id,$1,$2 FROM triage.repos", [
            b.paused ? "paused" : "resumed",
            user,
          ]);
        });
        return void res.json({ ok: true });
      }
      const r = b.id ? await repo(b.id) : null;
      if (command === "replay" && r) {
        ensure(Array.isArray(b.numbers) && b.numbers.length > 0 && b.numbers.length <= 50, "Select 1–50 issues");
        await transaction(db, async (tx) => {
          for (const n of b.numbers) await enqueue(tx, r, n, true);
          await audit(tx, r.id, "preview", user);
        });
        return void res.json({ ok: true });
      }
      if (command === "runner-token" && r) {
        const token = randomBytes(32).toString("hex");
        await db.query("UPDATE triage.repos SET runner_hash=$1,runner_seen=null WHERE id=$2", [hash(token), r.id]);
        await audit(db, r.id, "runner rotated", user);
        return void res.json({ token });
      }
      if (command === "disable" && r) {
        await transaction(db, async (tx) => {
          await tx.query("UPDATE triage.repos SET paused=true,version=version+1 WHERE id=$1", [r.id]);
          await tx.query(
            "UPDATE triage.jobs SET state='cancelled',lease=null,expires=null,next_at=null,approved_by=null,approved_until=null WHERE repo_id=$1 AND (lease IS NOT NULL OR approved_by IS NOT NULL)",
            [r.id],
          );
          await audit(tx, r.id, "suspended", user);
        });
        return void res.json({ ok: true });
      }
      ensure(["save", "check"].includes(command), "Unknown operation");
      const c: Config = b.config;
      validate(c);
      ensure(
        !("key" in c) && !("secret" in c) &&
          Object.keys(c).every((k) =>
            "repo app installation base mode operators components labels daily minutes parallel calls image test suite repair channel ciReviewed"
              .split(" ").includes(k)
          ),
        "Unknown setting",
      );
      const existing = r ? await secrets(r) : null;
      const credentials = { key: b.key || existing?.key, secret: b.secret || existing?.secret };
      ensure(
        typeof credentials.key === "string" && typeof credentials.secret === "string" &&
          credentials.secret.length >= 32,
        "App key and webhook secret (32+ characters) required",
      );
      const gh = await connect(c, credentials.key, r?.github_id);
      // Check that the requested operation can be downscoped before enabling
      // it. The probe mints a token but never edits the repository.
      if (c.mode === "labels") await connect(c, credentials.key, String(gh.id), "label");
      if (c.mode === "approval" || c.mode === "automatic") {
        await connect(c, credentials.key, String(gh.id), "publish");
      }
      const sha = await gh.base();
      const configured = await db.query(
        `SELECT s.agent FROM devx.agent_model_selection s JOIN devx.provider_configs p ON p.id=s.provider_config_id
    AND p.user_id=s.user_id WHERE s.user_id=$1 AND p.provider<>'claude-code' AND (s.agent='triage' OR (s.agent='devx' AND p.is_active))`,
        [user],
      );
      if (c.mode !== "disabled") {
        ensure(configured.rows.some((x) => x.agent === "triage"), "Select a Triage model first");
      }
      if (["approval", "automatic"].includes(c.mode)) {
        ensure(configured.rows.some((x) => x.agent === "devx"), "Select a DevX model first");
        ensure(c.test.some((s) => s.includes("{test}")), "Include {test} in the regression command");
        ensure(
          r &&
            (await db.query(
              "SELECT id FROM triage.repos WHERE id=$1 AND runner_seen>now()-interval '90 seconds'",
              [r.id],
            )).rowCount,
          "Connect the runner in preview mode first",
        );
        if (c.mode === "approval") ensure(c.operators.length, "Select an operator");
      }
      if (command === "check") return void res.json({ sha });
      if (r) ensure(r.config.repo.toLowerCase() === c.repo.toLowerCase(), "Connect a new repository separately");
      const encrypted = await encryptWithDek(JSON.stringify(credentials));
      const id = await transaction(db, async (tx) => {
        const saved = r
          ? await tx.query(
            `UPDATE triage.repos SET config=$1,credentials=$2,owner_id=$3,version=version+1,paused=false,
       cursor_at=CASE WHEN paused OR config->>'mode'='disabled' THEN now() ELSE cursor_at END WHERE id=$4 AND version=$5 RETURNING id`,
            [c, encrypted, user, r.id, b.version],
          )
          : await tx.query(
            "INSERT INTO triage.repos(repo,github_id,owner_id,config,credentials) VALUES($1,$2,$3,$4,$5) RETURNING id",
            [c.repo, gh.id, user, c, encrypted],
          );
        ensure(saved.rowCount, "Stale configuration");
        if (r) {
          await tx.query(
            "UPDATE triage.jobs SET state='cancelled',lease=null,expires=null,next_at=null,approved_by=null,approved_until=null WHERE repo_id=$1 AND (lease IS NOT NULL OR state IN ('awaiting_approval','queued'))",
            [r.id],
          );
        }
        await audit(tx, saved.rows[0].id, "configured", user, null, { mode: c.mode });
        return saved.rows[0].id;
      });
      res.json({ id });
    } catch (e) {
      error(res, e);
    }
  });
  return start(db, enabled, notify);
}
