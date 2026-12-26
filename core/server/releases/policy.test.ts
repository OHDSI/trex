import assert, {
  deepStrictEqual as assertEquals,
  rejects as assertRejects,
  throws as assertThrows,
} from "node:assert/strict";
import { authorize, command, type Settings, validateSettings, version } from "./policy.ts";
import { GitHub } from "./github.ts";

const userId = "111111111111111111";
const s = {
  userId,
  channel: "222222222222222222",
  guild: "333333333333333333",
  parent: "444444444444444444",
};
const settings: Settings = {
  enabled: true,
  revision: 0,
  projects: [
    { project: "trex", enabled: true, require_green_ci: true },
    { project: "sibyl", enabled: true, require_green_ci: true },
    { project: "pythia", enabled: false, require_green_ci: true },
  ],
  grants: [{ project: "trex", discord_user_id: userId, prerelease: true, stable: false }],
};
const env = {
  DISCORD_BOT_TOKEN: "bot",
  DISCORD_APPLICATION_ID: userId,
  DISCORD_PUBLIC_KEY: "key",
  DISCORD_ALLOWED_USERS: userId,
  DISCORD_ALLOWED_CHANNELS: s.parent,
};

Deno.test("release grammar accepts only project names and distribution versions", () => {
  for (const project of ["trex", "sibyl", "pythia"] as const) {
    for (const suffix of ["", "-beta.1", "-alpha.0", "-rc.11"]) {
      assertEquals(command(`Please release ${project} 1.2.3${suffix}`), {
        kind: "release",
        project,
        tag: "v1.2.3" + suffix,
      });
    }
  }
  for (const bad of ["1.2", "01.2.3", "1.2.3-beta.01", "1.2.3+hash", "v1.2.3/main", "v1.2.3-foo.2"]) {
    assertThrows(() => version(bad));
  }
  assertEquals(command("release another 1.0.0"), { kind: "help" });
  assertEquals(command("release trex 1.2.3 from another"), { kind: "help" });
  assertEquals(command("approve"), null);
  assertEquals(command("latest releases"), { kind: "latest" });
  assertEquals(command("what changed since the last release for Sibyl?"), {
    kind: "changes",
    project: "sibyl",
  });
  assertEquals(command("suggest next version for pythia"), { kind: "suggest", project: "pythia" });
});
Deno.test("Discord access, project and channel grants intersect, including parent threads", () => {
  validateSettings(settings, env);
  const tag = "v1.0.0-beta.1";
  assert(authorize(settings, env, s, "trex", tag));
  assertThrows(() => authorize(settings, env, s, "trex", "v1.0.0"));
  assertThrows(() => authorize(settings, env, s, "sibyl", tag));
  assertThrows(() => authorize({ ...settings, enabled: false }, env, s, "trex", tag));
  assertThrows(() => authorize({ ...settings, grants: [] }, {}, s, "trex", tag));
  assertThrows(() => authorize(settings, { ...env, DISCORD_ALLOWED_USERS: s.guild }, s, "trex", tag));
  assertThrows(() => authorize(settings, env, { ...s, parent: undefined }, "trex", tag));
  assertThrows(() => validateSettings(settings, { DISCORD_ALLOWED_USERS: s.guild }));
  assertThrows(() => validateSettings({ ...settings, grants: settings.grants.concat(settings.grants) }, env));
});
Deno.test("GitHub releases use a new ref only and match the tagged workflow", async () => {
  const sha = "a".repeat(40);
  const calls: unknown[] = [];
  const gh = new GitHub("pythia", <T>(path: string, body?: unknown) => {
    calls.push([path, body]);
    if (path.includes("/actions/")) {
      return Promise.resolve(
        {
          workflow_runs: [{ head_branch: "main", head_sha: sha, conclusion: "failure" }, {
            head_branch: "v1.0.0",
            head_sha: sha,
            status: "completed",
            conclusion: "success",
            html_url: "run",
          }],
        } as T,
      );
    }
    return Promise.resolve({ tag_name: "v1.0.0", draft: false, prerelease: false, html_url: "release" } as T);
  });
  await gh.create("v1.0.0", sha);
  assertEquals(calls[0], ["/git/refs", { ref: "refs/tags/v1.0.0", sha }]);
  await assertRejects(() => gh.create("main", sha));
  assertEquals(await gh.progress("v1.0.0", sha), { status: "published", url: "run", release: "release" });
  assert(String(calls[1]).includes("publish.yml"));
});
Deno.test("empty, pending or failing CI does not count as green", async () => {
  for (const conclusion of [null, "failure", "skipped", "success"]) {
    const gh = new GitHub(
      "trex",
      <T>(url: string) =>
        Promise.resolve(
          (url.endsWith("/status")
            ? { total_count: 0 }
            : { total_count: 1, check_runs: [{ conclusion }] }) as T,
        ),
    );
    assertEquals(await gh.ci("a".repeat(40)), conclusion === "success");
  }
});
