import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import { BASE_PATH } from "../config.ts";
import { signAccessToken } from "../auth/jwt.ts";
import { _resetDekCache, _setDekForTests } from "../auth/dek.ts";
import { signGitHubWebhookBody } from "../agents/channels/vendor/github/verify.ts";
import { mountTriage } from "./routes.ts";
import { assessment, type Config, digest, hold, validate } from "./policy.ts";
import { claim, run } from "./worker.ts";
import { safePath, validateEdits } from "./agent.ts";
import { GitHub, githubApiUrl } from "./github.ts";
const owner = crypto.randomUUID();
const c: Config = {
  repo: "example/test",
  app: "123",
  installation: "456",
  base: "main",
  mode: "preview",
  operators: [owner],
  components: ["src"],
  labels: { bug: "bug", feature: "enhancement" },
  daily: 2,
  minutes: 5,
  parallel: 1,
  calls: 20,
  image: "test@sha256:" + "a".repeat(64),
  test: ["python", "{test}"],
  suite: ["python", "suite.py"],
  repair: false,
  channel: "",
  ciReviewed: true,
};
const issue = {
  number: 7,
  title: "Incorrect rounding",
  body: "Output 1 expected 2",
  state: "open",
  labels: [],
  user: { type: "User" },
  assignees: [],
};
const a = {
  kind: "bug",
  observed: "1",
  expected: "2",
  component: "src",
  reproduction: ["round(1.9)"],
  evidence: ["report"],
  duplicateCandidates: [],
  flags: [],
  missing: [],
};
Deno.test("host gates reject unsafe and ambiguous classifications", () => {
  validate(c);
  assert.equal(hold(issue, c, assessment(a, c, [])), "");
  for (
    const item of [{ ...issue, state: "closed" }, { ...issue, title: "private key" }, {
      ...issue,
      assignees: [{ id: 2 }],
    }, { ...issue, labels: [{ name: "enhancement" }] }]
  ) assert.ok(hold(item, c, a));
  assert.equal(digest(issue, c), digest({ ...issue, labels: [{ name: "bug" }] }, c));
  assert.throws(() => assessment({ ...a, kind: "push" }, c, []));
  assert.throws(() => assessment({ ...a, duplicateCandidates: [{ number: 10, evidence: "similar" }] }, c, []));
  assert.throws(() => assessment({ ...a, flags: ["approve"] }, c, []));
  assert.throws(() => validate({ ...c, mode: "automatic", ciReviewed: false }));
  assert.throws(() => validate({ ...c, components: ["../other"] }));
  for (const p of ["src/../test.py", "src/.github/a.py", "src/auth.ts", "other/a.ts", "src/secret.py"]) {
    assert.equal(safePath(p, "src"), false);
  }
  assert.throws(() =>
    validateEdits(
      [{ path: "src/f.py", content: "pass" }],
      "src",
      [{ path: "src/f.py", content: "assert x" }],
      false,
    )
  );
  assert.throws(() =>
    validateEdits([{ path: "src/test_x.py", content: "pass" }], "src", [{
      path: "src/test_x.py",
      content: "assert x",
    }], true)
  );
});
Deno.test("publisher reconciles committed branch and never reopens a closed PR", async () => {
  let state = "open";
  const gh = new GitHub(c, 1, async (p, body) => {
    if (p.startsWith("/pulls?")) {
      return Response.json([{
        number: 1,
        state,
        draft: true,
        head: { sha: "head", repo: { id: 1 } },
        base: { ref: "main" },
      }]);
    }
    if (p.startsWith("/git/ref/")) return Response.json({ object: { sha: "head" } });
    if (p === "/commits/head") return Response.json({ files: [] });
    if (p === "/git/commits/base") return Response.json({ tree: { sha: "base-tree" } });
    if (p === "/git/commits/head") {
      return Response.json({ parents: [{ sha: "base" }], tree: { sha: "tree" }, message: "Fix for issue #7" });
    }
    assert.equal(p, "/git/trees");
    assert.ok(body);
    return Response.json({ sha: "tree" });
  });
  assert.deepEqual(await gh.publish(7, "base", [], null, null, async () => {}), { head: "head", pr: 1 });
  state = "closed";
  await assert.rejects(() => gh.publish(7, "base", [], null, null, async () => {}), /takeover/);
});
const connectionString = Deno.env.get("TRIAGE_TEST_DATABASE_URL");
Deno.test({
  name: "signed issue → preview → fresh approval → isolated tests → draft",
  ignore: !connectionString,
  async fn() {
    const db = new Pool({ connectionString });
    const old = Deno.env.get("TREX_ROOT_KEY");
    Deno.env.set("TREX_ROOT_KEY", btoa("x".repeat(32)));
    _setDekForTests(new Uint8Array(32).fill(9));
    const app = express();
    const stop = mountTriage(app, db, () => true, async () => {});
    stop(); // Drive claims explicitly, including two competing hosts.
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const endpoint = "http://127.0.0.1:" + address.port + BASE_PATH + "/triage";
    const real = globalThis.fetch;
    const sid = crypto.randomUUID();
    const secret = "s".repeat(32);
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }).toString();
    const sha = "a".repeat(40);
    let drafts = 0;
    const replies: unknown[] = [a, a, ["src/f.py"], [{
      path: "src/test_f.py",
      content: "import f; assert f.x==2",
    }], [{ path: "src/f.py", content: "x=2" }]];
    const paths: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.port === String(address.port)) return real(input, init);
      if (url.port === "33001") {
        if (url.pathname.endsWith("/session")) {
          const sessionId = crypto.randomUUID();
          await db.query("INSERT INTO agents.sessions(id) VALUES($1)", [sessionId]);
          return Response.json({ sessionId });
        }
        if (url.pathname.endsWith("/stream")) {
          return new Response(
            JSON.stringify({ type: "message.completed", data: { message: JSON.stringify(replies.shift()) } }) +
              '\n{"type":"turn.completed","data":{}}\n',
          );
        }
        return Response.json({});
      }
      assert.equal(url.hostname, "api.github.com");
      const p = url.pathname.replace("/repos/example/test", "");
      paths.push(p);
      if (p.includes("access_tokens")) return Response.json({ token: "installation" });
      if (!p) return Response.json({ full_name: c.repo, id: 43 });
      if (p === "/commits/main") return Response.json({ sha });
      if (p === "/issues/7") return Response.json(issue);
      if (p === "/search/issues") return Response.json({ items: [] });
      if (p === "/issues/7/timeline") return Response.json([]);
      if (p === "/git/trees/" + sha) {
        return Response.json({ tree: [{ path: "src/f.py", size: 3, mode: "100644" }] });
      }
      if (p === "/contents/src/f.py") return Response.json({ content: btoa("x=1"), encoding: "base64" });
      if (p === "/pulls" && init?.method === "GET") return Response.json([]);
      if (p.startsWith("/git/ref/")) return new Response(null, { status: 404 });
      if (p === "/git/commits/" + sha) return Response.json({ tree: { sha } });
      if (p === "/git/trees" || p === "/git/commits") return Response.json({ sha: "head" });
      if (p === "/git/refs") return Response.json({});
      if (p === "/pulls" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        assert.equal(body.draft, true);
        assert.equal(body.base, "main");
        drafts++;
        return Response.json({ number: 11 });
      }
      throw Error("Unexpected call " + p);
    };
    try {
      await db.query("CREATE SCHEMA triage");
      await db.query(
        await Deno.readTextFile(
          new URL("../../../plugins/triage/migrations/V1__initial_schema.sql", import.meta.url),
        ),
      );
      await db.query(
        `CREATE SCHEMA agents; CREATE TABLE agents.sessions(id uuid PRIMARY KEY,tool_allowlist text[],tool_allowlist_declared boolean,activated_tools text[]);
  CREATE SCHEMA trexdb; CREATE TABLE trexdb."user"(id text,email text,role text,banned boolean,"deletedAt" timestamptz,"mustChangePassword" boolean);
  CREATE TABLE trexdb.refresh_token("userId" text,session_id uuid,revoked boolean);
  CREATE SCHEMA devx; CREATE TABLE devx.provider_configs(id int,user_id uuid,provider text,is_active boolean); CREATE TABLE devx.agent_model_selection (user_id uuid,provider_config_id int,agent varchar(20) CHECK(agent IN ('devx','claw','d2esupport')))`,
      );
      await db.query(
        await Deno.readTextFile(
          new URL("../../../plugins/devx/migrations/V24__triage_model.sql", import.meta.url),
        ),
      );
      await db.query("INSERT INTO devx.provider_configs VALUES (1,$1,'openai',true)", [owner]);
      await db.query("INSERT INTO devx.agent_model_selection VALUES ($1,1,'triage'),($1,1,'devx')", [owner]);
      await db.query("INSERT INTO trexdb.\"user\"(id,role) VALUES($1,'admin')", [owner]);
      await db.query("INSERT INTO trexdb.refresh_token VALUES ($1,$2,false)", [owner, sid]);
      const token = await signAccessToken({ id: owner, email: null, role: "admin" }, sid);
      const send = (path: string, body?: unknown, t = token) =>
        real(endpoint + path, {
          headers: { Authorization: "Bearer " + t, "content-type": "application/json" },
          method: body ? "POST" : "GET",
          body: JSON.stringify(body),
        });
      const save = await send("/save", { key, secret, config: c });
      const result = await save.json();
      assert.equal(save.status, 200, JSON.stringify(result));
      const { id } = result;
      const info = await (await send("")).text();
      assert(JSON.parse(info).repos);
      assert(!info.includes(secret) && !info.includes("PRIVATE KEY"));
      const body = JSON.stringify({ repository: { id: 43 }, installation: { id: 456 }, action: "opened", issue });
      const delivery = crypto.randomUUID();
      const webhook = (sig: string) =>
        real(endpoint + "/github/" + id, {
          method: "POST",
          body,
          headers: {
            "x-hub-signature-256": sig,
            "x-github-event": "issues",
            "x-github-delivery": delivery,
            "content-type": "application/json",
          },
        });
      assert.equal((await webhook("wrong")).status, 401);
      const sig = await signGitHubWebhookBody(body, secret);
      assert.equal((await webhook(sig)).status, 202);
      assert.equal((await webhook(sig)).status, 202);
      const jobs = (await Promise.all([claim(db), claim(db)])).filter(Boolean);
      assert.equal(jobs.length, 1);
      const state = async () => (await db.query("SELECT * FROM triage.jobs")).rows[0];
      await run(db, jobs[0], async () => {});
      assert.equal((await state()).state, "preview", JSON.stringify(await state()) + paths);
      assert.equal(drafts, 0);
      const runner = "/runner/" + id;
      const runnerToken = (await (await send("/runner-token", { id })).json()).token;
      assert.equal((await send(runner + "/claim", {}, runnerToken)).status, 200);
      const activate = await send("/save", { id, version: 1, config: { ...c, mode: "approval" } });
      assert.equal(activate.status, 200, await activate.text());
      await db.query("UPDATE triage.jobs SET next_at=now()");
      await run(db, await claim(db), async () => {});
      const job = await state();
      assert.equal(job.state, "awaiting_approval", JSON.stringify(job));
      const decision = { action: "approve", id, job: job.id, revision: job.revision };
      assert.equal((await send("/action", decision, "wrong")).status, 403);
      assert.equal((await send("/action", decision)).status, 200);
      assert.equal((await send("/action", decision)).status, 400);
      const work = run(db, await claim(db), async () => {});
      let count = 0;
      for (let k = 0; k < 150 && count < 3; k++) {
        const task = await (await send(runner + "/claim", {}, runnerToken)).json();
        if (task) {
          assert.equal(task.payload.files.length, count ? 2 : 1);
          const res = await send(
            runner + "/result/" + task.id,
            { code: count ? 0 : 1, assertion: count === 0 },
            runnerToken,
          );
          assert.equal(res.status, 204);
          count++;
        }
        if (!(await state()).lease) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await work;
      assert.equal((await state()).state, "monitoring", JSON.stringify(await state()) + paths);
      assert.equal(count, 3);
      assert.equal(drafts, 1);
      assert.equal(
        (await db.query(
          "SELECT count(*) FROM agents.sessions WHERE tool_allowlist_declared AND cardinality(tool_allowlist)=0",
        )).rows[0].count,
        "5",
      );
      await db.query("UPDATE triage.jobs SET next_at=now()");
      const first = await claim(db);
      await db.query("UPDATE triage.jobs SET expires=now()-interval '1 second'");
      const second = await claim(db);
      assert.notEqual(first.lease, second.lease);
      assert.equal((await send("/pause", { paused: true })).status, 200);
      assert.equal((await state()).state, "cancelled");
      assert.equal(await claim(db), undefined);
      await run(db, first, async () => {});
      assert.equal(drafts, 1);
    } finally {
      globalThis.fetch = real;
      _resetDekCache();
      if (old) Deno.env.set("TREX_ROOT_KEY", old);
      else Deno.env.delete("TREX_ROOT_KEY");
      server.close();
      await once(server, "close");
      await db.end();
    }
  },
});

Deno.test("GitHub credentials stay on the fixed API origin", () => {
  const path = "/search/issues?q=repo%3Aexample%2Ftest%20%237";
  const url = githubApiUrl(path);
  assert.equal(url.origin, "https://api.github.com");
  assert.equal(url.pathname + url.search, path);
  assert.equal(githubApiUrl("/repos/example/test/commits/feature%2Fbranch").hostname, "api.github.com");
  for (const invalid of ["//example.org", "/repos/../outside", "https://example.org", "/repos/a#fragment"]) {
    assert.throws(() => githubApiUrl(invalid));
  }
});
