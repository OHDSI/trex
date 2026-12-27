import type { Pool, PoolClient } from "pg";
import { decryptWithDek, encryptWithDek } from "../auth/dek.ts";
import { classify, prepare, turn } from "./agent.ts";
import { connect, type FileEdit, Retry, secrets } from "./github.ts";
import { type Assessment, digest, ensure, hash, Hold, hold, type Issue, type Repo } from "./policy.ts";

type DB = Pool | PoolClient;
type Job = {
  id: string;
  repo_id: string;
  number: number;
  revision: number;
  version: number;
  state: string;
  reason: string;
  lease: string;
  attempts: number;
  digest: string;
  assessment: Assessment;
  human_kind: string | null;
  replay: boolean;
  base_sha: string;
  approved_by: string;
  approved_until: Date;
  head_sha: string;
  pr: number;
  intent: string;
  evidence?: { test: string };
  repaired: boolean;
};
export async function transaction<T>(db: Pool, fn: (client: PoolClient) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
export async function audit(
  db: DB,
  repo: string,
  event: string,
  actor = "worker",
  job: string | null = null,
  details: unknown = null,
) {
  await db.query("INSERT INTO triage.audit(repo_id,event,actor,job_id,details) VALUES($1,$2,$3,$4,$5)", [
    repo,
    event,
    actor,
    job,
    JSON.stringify(details),
  ]);
}
export async function enqueue(db: DB, r: Repo, number: number, replay = false) {
  ensure(Number.isSafeInteger(number) && number > 0, "Invalid issue number");
  await db.query(
    `INSERT INTO triage.jobs(repo_id,number,version,replay) VALUES($1,$2,$3,$4)
 ON CONFLICT(repo_id,number) DO UPDATE SET next_at=now()
 WHERE NOT $4 AND NOT triage.jobs.replay AND triage.jobs.state NOT IN ('cancelled','rejected','complete')`,
    [r.id, number, r.version, replay],
  );
}
export async function claim(db: Pool) {
  return await transaction(db, async (client) => {
    // Serialize slot reservations across host replicas, never across network I/O.
    await client.query("SELECT pg_advisory_xact_lock(71692425)");
    const result = await client.query<Job>(
      `UPDATE triage.jobs SET lease=gen_random_uuid(),expires=now()+interval '90 seconds',next_at=NULL
  WHERE id=(SELECT j.id FROM triage.jobs j JOIN triage.repos r ON r.id=j.repo_id CROSS JOIN triage.control g
   WHERE NOT g.paused AND NOT r.paused AND r.config->>'mode'<>'disabled'
   AND ((j.lease IS NULL AND j.next_at<=now()) OR j.expires<=now())
   AND (SELECT count(*) FROM triage.jobs WHERE expires>now())<2
   AND (SELECT count(*) FROM triage.jobs WHERE repo_id=r.id AND expires>now())<(r.config->>'parallel')::int
   ORDER BY j.next_at NULLS FIRST LIMIT 1 FOR UPDATE OF j SKIP LOCKED) RETURNING *`,
    );
    return result.rows[0];
  });
}
export async function run(db: Pool, j: Job, notify: (channel: string, text: string) => Promise<void>) {
  const r = (await db.query<Repo>("SELECT * FROM triage.repos WHERE id=$1", [j.repo_id])).rows[0];
  const c = r.config, n = j.number, lease = j.lease;
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(c.minutes * 60000)]);
  const beat = setInterval(async () => {
    try {
      if (
        !(await db.query(
          "UPDATE triage.jobs SET expires=now()+interval '90 seconds' WHERE id=$1 AND lease=$2 AND expires>now()",
          [j.id, j.lease],
        )).rowCount
      ) abort.abort();
    } catch {
      abort.abort();
    }
  }, 30000);
  async function update(fields: Record<string, unknown>, done = false, delay?: number) {
    const set = Object.keys(fields).map((k, i) => k + "=$" + (i + 3));
    if (done) {
      set.push(
        "lease=null",
        "expires=null",
        ...(delay ? ["next_at=least(next_at,now()+interval '1 second' * " + Math.ceil(delay) + ")"] : []),
      );
    }
    const row = await db.query<Job>(
      "UPDATE triage.jobs SET updated=now()," + set.join(",") +
        " WHERE id=$1 AND lease=$2 AND expires>now() RETURNING *",
      [
        j.id,
        j.lease,
        ...Object.values(fields).map((v) => Array.isArray(v) ? JSON.stringify(v) : v),
      ],
    );
    ensure(row.rowCount, "Lost lease");
    Object.assign(j, row.rows[0]);
    if (fields.state) {
      await audit(db, r.id, String(fields.state), "worker", j.id, { reason: j.reason, revision: j.revision });
    }
  }
  const finish = (state: string, reason: string, delay?: number, extra: Record<string, unknown> = {}) =>
    update({ state, reason, attempts: 0, ...extra }, true, delay);
  const ask = turn(db, r, j.id, j.lease, signal);
  async function guard() {
    signal.throwIfAborted();
    const check = await db.query(
      `SELECT 1 FROM triage.jobs j JOIN triage.repos r ON r.id=j.repo_id CROSS JOIN triage.control g
     JOIN trexdb."user" u ON true WHERE j.id=$1 AND j.lease=$2 AND j.expires>now() AND NOT g.paused AND NOT r.paused
     AND r.version=$3 AND u.id::text=r.owner_id::text AND u.role='admin' AND u."deletedAt" IS NULL AND u.banned IS NOT TRUE AND u."mustChangePassword" IS NOT TRUE`,
      [j.id, j.lease, r.version],
    );
    ensure(check.rowCount, "Configuration changed or owner unavailable");
  }
  try {
    await guard();
    ensure(!r.paused && c.mode !== "disabled", "Disabled repository");
    const { key } = await secrets(r);
    const gh = await connect(c, key, r.github_id);
    const issue = await gh.issue(n);
    const fingerprint = digest(issue, c);
    const changed = j.digest !== fingerprint || j.version !== r.version;
    if (changed) {
      ensure(!j.pr && !j.intent, "Issue changed during publication or review");
      await update({
        revision: j.revision + 1,
        version: r.version,
        digest: fingerprint,
        assessment: null,
        human_kind: null,
        approved_by: null,
        approved_until: null,
        base_sha: null,
        state: "received",
        reason: "",
      });
    }
    if (j.human_kind) return await finish("held", "Manual classification");
    const initial = hold(issue, c);
    if (initial === "Restricted review") {
      return await finish("restricted", initial, undefined, { assessment: null });
    }
    if (issue.pull_request || (!j.replay && issue.state !== "open") || issue.user.type === "Bot") {
      return await finish("held", initial);
    }
    if (!j.assessment) {
      await update({ state: "classifying" });
      const a = await classify(gh, issue, ask);
      await update({ assessment: a, state: "classified" });
      await audit(db, r.id, "assessment", "worker", j.id, a);
    }
    const a = j.assessment;
    let reason = hold(issue, c, a);
    if (!reason && !j.intent && await gh.linked(n, j.pr)) reason = "Existing pull request";
    if (j.replay || c.mode === "preview") return await finish("preview", reason || "Eligible for a fix");
    if (c.mode === "labels") {
      const label = c.labels[a.kind];
      if (reason && reason !== "Backlog" || !label || a.kind === "unknown") {
        return await finish("held", reason || "Unmapped label");
      }
      if (!issue.labels.some((l) => l.name === label) && j.state !== "labeled") {
        const writer = await connect(c, key, r.github_id, "label");
        const latest = await gh.issue(n);
        ensure(digest(latest, c) === fingerprint && ["", "Backlog"].includes(hold(latest, c, a)), "Issue changed");
        await guard();
        await writer.label(n, label);
      }
      return await finish("labeled", label);
    }
    if (reason) return await finish("held", reason);
    if (["held", "restricted"].includes(j.state) && !changed && !j.intent) return await finish(j.state, j.reason);
    let repair: string[] | undefined;
    if (j.pr && !j.intent) {
      const p = await gh.pull(j.pr);
      if (p.state !== "open" || !p.draft || p.head.sha !== j.head_sha || p.base.ref !== c.base) {
        return await finish("complete", "Maintainer took over");
      }
      const checks = await gh.checks(j.head_sha);
      const pending = checks.some((x) =>
        ["queued", "in_progress", "pending", "waiting", "requested", "missing"].includes(x.result)
      );
      const failures = checks.filter((x) => ["failure", "error", "timed_out"].includes(x.result));
      await update({ checks });
      if (pending) return await finish("monitoring", "Pending or missing checks", 300);
      if (c.channel && j.state !== "review") {
        await notify(
          c.channel,
          "Triage checks " + (failures.length ? "need attention" : "available for review") +
            " https://github.com/" + c.repo + "/pull/" + j.pr,
        ).catch(() => audit(db, r.id, "notification failed", "worker", j.id));
      }
      if (!failures.length || !c.repair || j.repaired || c.mode !== "automatic") {
        return await finish("review", failures.length ? "CI failed" : "Review draft and skipped checks");
      }
      // Only repair checks that passed on the unchanged base and now fail.
      const baseline = await gh.checks(j.base_sha);
      ensure(
        failures.every((x) =>
          x.result === "failure" && baseline.some((y) => y.name === x.name && y.result === "success")
        ),
        "Failure attribution needs review",
      );
      repair = failures.map((x) => x.name);
    }
    const base = await gh.base();
    if (j.base_sha && base !== j.base_sha && (j.pr || j.intent)) throw new Hold("Base moved");
    if (c.mode === "approval" && (!j.approved_by || j.approved_until <= new Date() || j.base_sha !== base)) {
      return await finish("awaiting_approval", "Operator approval required", undefined, {
        base_sha: base,
        approved_by: null,
        approved_until: null,
      });
    }
    async function fresh() {
      await guard();
      if (c.mode === "approval") {
        ensure(
          j.approved_by && j.approved_until > new Date() && c.operators.includes(j.approved_by) &&
            (await db.query(
              'SELECT 1 FROM trexdb."user" WHERE id=$1 AND "deletedAt" IS NULL AND banned IS NOT TRUE AND "mustChangePassword" IS NOT TRUE',
              [j.approved_by],
            )).rowCount,
          "Approval invalid",
        );
      }
      const latest = await gh.issue(n);
      ensure(
        !hold(latest, c, a) && digest(latest, c) === fingerprint && await gh.base() === base,
        "Issue or base changed",
      );
      if (j.pr) {
        const p = await gh.pull(j.pr);
        ensure(p.draft && p.state === "open" && p.head.sha === j.head_sha, "Human takeover");
      }
      await guard();
    }
    const source = j.head_sha || base;
    if (!j.intent) {
      await fresh();
      await transaction(db, async (tx) => {
        const ready = await tx.query(
          "SELECT id FROM triage.repos WHERE id=$1 AND runner_seen>now()-interval '90 seconds' FOR UPDATE",
          [r.id],
        );
        ensure(ready.rowCount, "Runner offline");
        const count = await tx.query(
          "SELECT count(*) AS total FROM triage.audit WHERE repo_id=$1 AND event='reserved' AND created>now()-interval '24 hours'",
          [r.id],
        );
        ensure(Number(count.rows[0].total) < c.daily, "Daily fix limit reached");
        await audit(tx, r.id, "reserved", "worker", j.id);
      });
      await update({ base_sha: base, state: "reproducing", reason: "", repaired: !!repair });
      const proposal = await prepare(gh, source, a, ask, repair);
      const test = repair ? j.evidence?.test : proposal.tests[0].path;
      ensure(test, "Missing original regression test");
      const runTest = async (files: FileEdit[], argv: string[], stage: string) => {
        await guard();
        const payload = { files, test, argv, source, repair: !!repair };
        const id =
          (await db.query("INSERT INTO triage.tests(job_id,lease,payload) VALUES($1,$2,$3) RETURNING id", [
            j.id,
            j.lease,
            payload,
          ])).rows[0].id;
        for (;;) {
          signal.throwIfAborted();
          const task = (await db.query("SELECT result FROM triage.tests WHERE id=$1", [id])).rows[0];
          ensure(task, "Test cancelled");
          const result = task.result;
          if (result) {
            await audit(db, r.id, stage, "runner", j.id, {
              ...result,
              hash: hash(JSON.stringify(payload)),
              image: c.image,
            });
            return result;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      };
      const before = await runTest(proposal.tests, repair ? c.suite : c.test, "baseline");
      ensure(before.code === 1 && before.assertion, "No reproducible assertion failure");
      await update({ state: "fixing" });
      const files = [...proposal.tests, ...await proposal.fix()];
      await update({ state: "verifying" });
      ensure((await runTest(files, c.test, "regression")).code === 0, "Regression test failed");
      ensure((await runTest(files, c.suite, "suite")).code === 0, "Suite failed");
      await update({
        intent: await encryptWithDek(JSON.stringify(files)),
        evidence: { sha: source, patch: hash(JSON.stringify(files)), test, image: c.image },
        state: "publishing",
      });
    }
    ensure(j.base_sha === base && j.intent, "Verification expired");
    const files: FileEdit[] = JSON.parse(await decryptWithDek(j.intent));
    const pub = await connect(c, key, r.github_id, "publish");
    const result = await pub.publish(n, base, files, j.head_sha, j.pr, async () => {
      await fresh();
      ensure(!await gh.linked(n, j.pr), "A related PR appeared during verification");
      await guard();
    });
    await finish("monitoring", "Draft published", 60, {
      head_sha: result.head,
      pr: result.pr,
      intent: null,
      checks: null,
    });
    if (c.channel) {
      await notify(c.channel, "Triage draft https://github.com/" + c.repo + "/pull/" + result.pr).catch(() =>
        audit(db, r.id, "notification failed", "worker", j.id)
      );
    }
  } catch (e) {
    const retry = !(e instanceof Hold) && j.attempts < 3 && !signal.aborted;
    const reason = e instanceof Hold
      ? e.message
      : signal.aborted
      ? "Time limit reached"
      : "Transient dependency failure";
    await update(
      {
        state: retry ? "retry" : reason === "Restricted review" ? "restricted" : "held",
        reason,
        attempts: j.attempts + 1,
      },
      true,
      retry ? Math.max(e instanceof Retry ? e.seconds : 0, 30 * 2 ** j.attempts + Math.random() * 10) : undefined,
    ).catch(() => {});
  } finally {
    clearInterval(beat);
    abort.abort();
    await db.query("DELETE FROM triage.tests WHERE job_id=$1 AND lease=$2", [j.id, lease]).catch(() => {});
  }
}

async function poll(db: Pool) {
  const r = (await db.query<Repo>(`UPDATE triage.repos SET poll_at=now()+interval '5 minutes'
 WHERE id=(SELECT r.id FROM triage.repos r CROSS JOIN triage.control g WHERE NOT g.paused AND NOT r.paused AND config->>'mode'<>'disabled'
 AND poll_at<=now() ORDER BY poll_at LIMIT 1 FOR UPDATE OF r SKIP LOCKED) RETURNING *`)).rows[0];
  if (!r) return;
  const until = new Date();
  await db.query(
    "DELETE FROM triage.tests t WHERE NOT EXISTS(SELECT 1 FROM triage.jobs j WHERE j.lease=t.lease AND j.id=t.job_id)",
  );
  await db.query("DELETE FROM triage.deliveries WHERE received<now()-interval '30 days'");
  const gh = await connect(r.config, (await secrets(r)).key, r.github_id);
  const since = new Date(+r.cursor_at - 60000).toISOString();
  for (let page = 1;; page++) {
    const items = await gh.get<(Issue & { updated_at: string })[]>(
      "/issues?state=all&sort=updated&direction=asc&since=" + since + "&per_page=100&page=" + page,
    );
    for (const i of items) {
      if (!i.pull_request && new Date(i.updated_at) >= r.cursor_at) await enqueue(db, r, i.number);
    }
    if (items.length < 100) break;
  }
  await db.query("UPDATE triage.repos SET cursor_at=$1 WHERE id=$2 AND version=$3", [until, r.id, r.version]);
}

export function start(db: Pool, enabled: () => boolean, notify: (channel: string, text: string) => Promise<void>) {
  let busy = false, polling = false;
  const timer = setInterval(async () => {
    if (busy || !enabled()) return;
    busy = true;
    try {
      if (!polling) {
        polling = true;
        poll(db).catch(() => console.warn("triage reconciliation unavailable")).finally(() => polling = false);
      }
      const j = await claim(db);
      if (j) run(db, j, notify).catch(() => console.warn("triage worker unavailable"));
    } catch {
      console.warn("triage queue unavailable");
    } finally {
      busy = false;
    }
  }, 3000);
  return () => clearInterval(timer);
}
