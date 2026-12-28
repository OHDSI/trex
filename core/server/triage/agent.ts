import type { Pool } from "pg";
import { signAccessToken } from "../auth/jwt.ts";
import { type Assessment, assessment, ensure, Hold, type Issue, pathOK, type Repo, sensitive } from "./policy.ts";
import { type FileEdit, type GitHub } from "./github.ts";

// Match DevX runOnEve's subscribe-before-post protocol. No credential is supplied
// to the model, repository or test runner. The principal selects its own provider.
export function turn(db: Pool, r: Repo, job: string, lease: string, signal: AbortSignal) {
  return async (agent: "triage" | "devx-agent", input: unknown) => {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM triage.repos WHERE id=$1 FOR UPDATE", [r.id]);
      const reserved = await client.query(
        `INSERT INTO triage.audit(repo_id,job_id,actor,event)
    SELECT $1,$2,'worker','model' FROM triage.jobs WHERE id=$2 AND lease=$3 AND expires>now()
    AND (SELECT count(*) FROM triage.audit WHERE repo_id=$1 AND event='model' AND created>now()-interval '24 hours')<$4 RETURNING id`,
        [r.id, job, lease, r.config.calls],
      );
      ensure(reserved.rowCount, "Daily model call budget reached");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const token = await signAccessToken(
      { id: r.owner_id, email: null, role: "authenticated" },
      crypto.randomUUID(),
    );
    const base = "http://127.0.0.1:33001/plugins/trex/" + agent + "/eve/v1/session";
    const headers = {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "x-user-id": r.owner_id,
    };
    const req = async (path: string, body?: unknown) => {
      const response = await fetch(base + path, {
        method: body ? "POST" : "GET",
        headers,
        body: JSON.stringify(body),
        signal,
        redirect: "error",
      });
      ensure(response.ok, "Agent session unavailable (" + response.status + ")");
      return response;
    };
    const { sessionId } = await (await req("", { unattended: true })).json();
    ensure(sessionId, "Agent unavailable");
    const scoped = await db.query(
      `UPDATE agents.sessions SET tool_allowlist='{}',tool_allowlist_declared=true,activated_tools='{}' WHERE id=$1`,
      [sessionId],
    );
    ensure(scoped.rowCount, "Cannot scope session");
    ensure(
      (await db.query("UPDATE triage.jobs SET session_id=$1 WHERE id=$2 AND lease=$3 RETURNING id", [
        sessionId,
        job,
        lease,
      ])).rowCount,
      "Job cancelled",
    );
    const stream = await req("/" + sessionId + "/stream?startIndex=0&streamVersion=26");
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let finished = false;
    try {
      const response = await req("/" + sessionId, { message: JSON.stringify(input), metadata: { triage: true } });
      await response.body?.cancel();
      let pending = "", reply = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Hold("Agent reply interrupted");
        pending += value;
        ensure(pending.length < 500000, "Agent reply too large");
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const { type, data } = JSON.parse(line);
          if (type === "message.appended") reply += data.messageDelta;
          if (type === "message.completed") reply = data.message;
          if (type === "turn.failed" || type === "session.failed" || type === "actions.requested") {
            throw new Hold("Agent could not complete a tool-free turn");
          }
          if (type === "turn.completed") {
            finished = true;
            try {
              return JSON.parse(reply);
            } catch {
              throw new Hold("Invalid agent JSON");
            }
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      if (!finished) {
        await fetch(base + "/" + sessionId + "/cancel", {
          method: "POST",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    }
  };
}
type Turn = ReturnType<typeof turn>;
export async function classify(gh: GitHub, i: Issue, ask: Turn) {
  ensure((i.body?.length ?? 0) <= 12000, "Long report requires review");
  const candidates = await gh.candidates(i);
  for (let attempt = 0;; attempt++) {
    try {
      const a = assessment(
        await ask("triage", {
          components: gh.c.components,
          title: i.title,
          body: i.body?.slice(0, 12000),
          candidates,
        }),
        gh.c,
        candidates.map((x) => x.number),
      );
      ensure(!sensitive(JSON.stringify(a)) && !a.flags.includes("sensitive"), "Restricted review");
      return a;
    } catch (e) {
      if (attempt || !(e instanceof Hold) || !e.message.startsWith("Invalid")) throw e;
    }
  }
}

const testPath = /(^|\/)(tests?|__tests__|spec)\/|(?:[._](?:test|spec)\.|^test_|\/test_)/i;
export function safePath(path: string, component: string) {
  return pathOK(path) && path.startsWith(component + "/") &&
    !/(auth|secret|password|token|release|deploy|permission|security|credential|migration|workflow|docker|config|lock|manifest|package\.json|setup\.|makefile|vendor|node_modules)/i
      .test(path) &&
    /\.(ts|tsx|js|jsx|py|rs|vue|go|java)$/.test(path);
}
export function validateEdits(edits: FileEdit[], component: string, files: FileEdit[], test: boolean) {
  ensure(
    Array.isArray(edits) && edits.length > 0 && edits.length <= 4 &&
      new Set(edits.map((e) => e?.path)).size === edits.length,
    "Invalid patch",
  );
  return edits.map((e) => {
    ensure(
      e && safePath(e.path, component) && testPath.test(e.path) === test && typeof e.content === "string" &&
        e.content.length < 45000 && e.content.trim() && !sensitive(e.content) && !e.content.includes("\0"),
      "Restricted patch",
    );
    const before = files.find((f) => f.path === e.path);
    if (test) {
      ensure(
        !before && !/(\.skip\b|\.only\b|@ignore|xfail|skipif)/i.test(e.content),
        "New regression test required",
      );
    } else {
      ensure(before && before.content !== e.content, "Expected an existing source file");
      const after = new Set(e.content.split("\n"));
      const removed = before.content.split("\n").filter((l) => !after.has(l));
      ensure(
        removed.length <= 80 && e.content.split("\n").length - before.content.split("\n").length <= 80 &&
          !removed.some((l) => /assert|expect\(/i.test(l)),
        "Large change or assertion removal",
      );
    }
    return { path: e.path, content: e.content };
  });
}
export async function prepare(gh: GitHub, sha: string, a: Assessment, ask: Turn, repair?: string[]) {
  const component = a.component!;
  const paths = (await gh.files(sha, component)).filter((p) => safePath(p, component)).slice(0, 1000);
  ensure(paths.length, "No eligible files");
  const selected = await ask("devx-agent", {
    task: "Select up to six relevant paths. Return a JSON array of exact paths.",
    paths,
    brief: a,
    repair,
  });
  ensure(
    Array.isArray(selected) && selected.length && selected.length <= 6 && selected.every((s) => paths.includes(s)),
    "Invalid file selection",
  );
  const files = await Promise.all(selected.map((p) => gh.file(sha, p)));
  const format = "Return JSON array of {path,content} with complete file contents.";
  const tests = repair ? [] : validateEdits(
    await ask("devx-agent", {
      task: "Write one new regression test file for the reported failure. " + format,
      brief: a,
      files,
      repair,
    }),
    component,
    files,
    true,
  );
  ensure(repair || tests.length === 1 && !paths.includes(tests[0].path), "New test required");
  return {
    tests,
    fix: async () =>
      validateEdits(
        await ask("devx-agent", {
          task: (repair ? "Repair the newly failing checks in the existing draft. " : "") +
            "Make a minimal fix to existing source files. Preserve assertions. " + format,
          brief: a,
          files,
          tests,
          repair,
        }),
        component,
        files,
        false,
      ),
  };
}
