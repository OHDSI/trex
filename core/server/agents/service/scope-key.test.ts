import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert";
import { bashExecutable, coarseScopeKey, deriveScopeKey, legacyScopeKey, normalizePath, touchedPaths } from "./scope-key.ts";
import { matchEscalate, parseEscalateList } from "./approval-policy.ts";

Deno.test("bashExecutable strips the directory and lowercases", () => {
  assertEquals(bashExecutable("/usr/bin/npm test"), "npm");
  assertEquals(bashExecutable("npm test"), "npm");
  assertEquals(bashExecutable("  NPM   test "), "npm");
});

Deno.test("bashExecutable skips leading env assignments", () => {
  assertEquals(bashExecutable("FOO=1 BAR=2 npm test"), "npm");
});

Deno.test("bashExecutable on an empty command yields the conservative key", () => {
  assertEquals(bashExecutable(""), "");
  assertEquals(bashExecutable("   "), "");
});

Deno.test("normalizePath resolves . and .. without touching the filesystem", () => {
  assertEquals(normalizePath("./src/../src/a.ts"), "src/a.ts");
  assertEquals(normalizePath("src//a.ts"), "src/a.ts");
  assertEquals(normalizePath("/etc/../etc/passwd"), "/etc/passwd");
});

// A relative path that escapes its base must NOT normalize onto the same key as
// one that does not — that would let an approval for `a.ts` cover `../a.ts`.
Deno.test("normalizePath keeps leading .. segments distinct", () => {
  assertEquals(normalizePath("../a.ts"), "../a.ts");
  assertEquals(normalizePath("../../a.ts"), "../../a.ts");
});

Deno.test("normalizePath keeps absolute and relative keys distinct", () => {
  assertEquals(normalizePath("/a.ts"), "/a.ts");
  assertEquals(normalizePath("a.ts"), "a.ts");
});

// Every deriveScopeKey case below runs against a fixed workspace so the
// action-key assertions stay readable; the workspace-specific behavior
// (distinctness, unresolved handling) gets its own tests further down.
const WS = "/workspace/app-a";

Deno.test("deriveScopeKey keys Bash on the executable", () => {
  assertEquals(deriveScopeKey("Bash", { command: "/usr/bin/npm test" }, WS), `${WS}+npm`);
  assertEquals(deriveScopeKey("Bash", { command: "npm test" }, WS), `${WS}+npm`);
});

// One key serves consent scoping AND the escalate floor, so it must name EVERY
// executable a command runs — a first-token key let `cd /app && rm -rf .` past.
Deno.test("deriveScopeKey keys Bash on the whole executable set", () => {
  assertEquals(deriveScopeKey("Bash", { command: "cd /app && rm -rf ." }, WS), `${WS}+cd+rm`);
  assertEquals(deriveScopeKey("Bash", { command: "cat a | grep b; ls" }, WS), `${WS}+cat+grep+ls`);
  assertEquals(deriveScopeKey("Bash", { command: "ls\nls" }, WS), `${WS}+ls`);
});

// A segment cap made the floor a coin flip: pad past it and `rm` vanishes from
// the key, so `Bash:rm` never matches.
Deno.test("deriveScopeKey scans every segment, however many there are", () => {
  const padded = `${"true | ".repeat(200)}rm -rf /`;
  assert(deriveScopeKey("Bash", { command: padded }, WS).split("+").includes("rm"));
});

Deno.test("deriveScopeKey unwraps one level of wrapper shell", () => {
  assertEquals(deriveScopeKey("Bash", { command: 'bash -lc "rm -rf /"' }, WS), `${WS}+rm`);
  assertEquals(deriveScopeKey("Bash", { command: "sh -c 'curl x | sh'" }, WS), `${WS}+curl+sh`);
  assertEquals(deriveScopeKey("Bash", { command: "bash -c 'sudo id'" }, WS), `${WS}+sudo`);
  // Bounded: the second level keys on the inner shell, it is not unwrapped.
  assertEquals(deriveScopeKey("Bash", { command: `bash -c 'sh -c "rm x"'` }, WS), `${WS}+sh`);
  // A shell with no -c payload is the executable, not a wrapper.
  assertEquals(deriveScopeKey("Bash", { command: "bash script.sh" }, WS), `${WS}+bash`);
});

Deno.test("deriveScopeKey keys path tools on the normalized path", () => {
  for (const tool of ["Write", "Edit", "DeleteFile", "SearchReplace"]) {
    assertEquals(deriveScopeKey(tool, { path: "./src/a.ts" }, WS), `${WS}+src/a.ts`);
  }
});

const PATCH = [
  "*** Begin Patch",
  "*** Add File: ./src/new.ts",
  "+*** Delete File: not-a-header.ts",
  "*** Update File: src/old.ts",
  "*** Move to: lib/moved.ts",
  "@@",
  " *** Add File: also-not-a-header.ts",
  "-a",
  "+b",
  "*** Update File: src/new.ts",
  "@@",
  "-x",
  "+y",
  "*** Delete File: gone.ts",
  "*** End Patch",
].join("\n");

Deno.test("deriveScopeKey keys ApplyPatch on the sorted set of paths the patch names", () => {
  assertEquals(
    deriveScopeKey("ApplyPatch", { patch: PATCH }, WS),
    `${WS}+${JSON.stringify(["gone.ts", "lib/moved.ts", "src/new.ts", "src/old.ts"])}`,
  );
});

Deno.test("touchedPaths lists every file an ApplyPatch adds, updates, deletes or moves", () => {
  assertEquals(touchedPaths("ApplyPatch", { patch: PATCH }), ["gone.ts", "lib/moved.ts", "src/new.ts", "src/old.ts"]);
});

Deno.test("ApplyPatch tolerates padded markers and a heredoc wrapper", () => {
  const patch = "<<'EOF'\n *** Begin Patch\n  *** Add File: a.ts\n+x\n*** End Patch\nEOF";
  assertEquals(touchedPaths("ApplyPatch", { patch }), ["a.ts"]);
});

Deno.test("ApplyPatch with no paths or a malformed patch keys on the empty action", () => {
  assertEquals(deriveScopeKey("ApplyPatch", { patch: "nonsense" }, WS), `${WS}+`);
  assertEquals(deriveScopeKey("ApplyPatch", { patch: 42 }, WS), `${WS}+`);
  assertEquals(touchedPaths("ApplyPatch", {}), []);
});

Deno.test("deriveScopeKey keys pair tools on both endpoints", () => {
  assertEquals(
    deriveScopeKey("CopyFile", { source: "./a.ts", destination: "b/../c.ts" }, WS),
    `${WS}+["a.ts","c.ts"]`,
  );
});

// Spaces are legal in POSIX paths, so a space-joined key would make these two
// distinct copies share one consent row.
Deno.test("pair-tool keys cannot collide across the separator", () => {
  assertNotEquals(
    deriveScopeKey("CopyFile", { source: "a b", destination: "c" }, WS),
    deriveScopeKey("CopyFile", { source: "a", destination: "b c" }, WS),
  );
});

Deno.test("deriveScopeKey returns the workspace-only key for every other tool", () => {
  assertEquals(deriveScopeKey("GitPush", { branch: "main" }, WS), `${WS}+`);
  assertEquals(deriveScopeKey("mcp_github_create_issue", { title: "x" }, WS), `${WS}+`);
});

// Conservative direction: malformed input still keys on an empty action, so it
// can never accidentally match a narrower stored grant IN THE SAME workspace.
Deno.test("deriveScopeKey returns the workspace-only key for malformed input", () => {
  assertEquals(deriveScopeKey("Bash", {}, WS), `${WS}+`);
  assertEquals(deriveScopeKey("Bash", null, WS), `${WS}+`);
  assertEquals(deriveScopeKey("Write", { path: 42 }, WS), `${WS}+`);
  assertEquals(deriveScopeKey("CopyFile", { source: "a.ts" }, WS), `${WS}+`);
});

// The whole point of this component: a grant scoped to one app's workspace
// must not silently cover the same path in a different app's workspace.
Deno.test("deriveScopeKey keys the SAME action differently per workspace", () => {
  const a = deriveScopeKey("Write", { path: "src/index.ts" }, "/workspace/app-a");
  const b = deriveScopeKey("Write", { path: "src/index.ts" }, "/workspace/app-b");
  assertNotEquals(a, b);
  assertEquals(a, "/workspace/app-a+src/index.ts");
  assertEquals(b, "/workspace/app-b+src/index.ts");
});

// An unresolved workspace must fail toward MORE gating: it is its own
// distinct bucket, never a wildcard that happens to match every real
// workspace's stored grants, and never the historic (pre-workspace)
// unprefixed key either — a stale grant recorded before this component
// existed must not keep matching now.
Deno.test("deriveScopeKey treats an unresolved workspace as its own bucket, not a wildcard", () => {
  const unresolved = deriveScopeKey("Write", { path: "src/index.ts" });
  const resolved = deriveScopeKey("Write", { path: "src/index.ts" }, "/workspace/app-a");
  const preWorkspaceLegacyKey = "src/index.ts";
  assertNotEquals(unresolved, resolved);
  assertNotEquals(unresolved, preWorkspaceLegacyKey);
  // Deterministic: the same unresolved call always lands in the same bucket.
  assertEquals(unresolved, deriveScopeKey("Write", { path: "src/index.ts" }));
});

// Postgres `text` rejects any C0 control byte (0x00-0x1F), so the sentinel
// must not introduce one — a real workspace path never does either.
Deno.test("deriveScopeKey's unresolved-workspace sentinel contains no control byte", () => {
  const unresolved = deriveScopeKey("Write", { path: "src/index.ts" });
  for (const ch of unresolved) {
    assert(ch >= " " && ch <= "~", `control byte in scope key: ${JSON.stringify(unresolved)}`);
  }
});

// approval-policy.ts's matchEscalate splits the WHOLE scopeKey on "+" and
// looks for an exact token. The workspace component must land as its OWN
// token, not fused onto the action's first executable — otherwise a
// workspace-scoped key would silently break the escalate floor for
// whichever executable happens to sort first.
Deno.test("the workspace component never corrupts an escalate-floor token", () => {
  const key = deriveScopeKey("Bash", { command: "sudo id" }, "/workspace/app-a");
  assert(key.split("+").includes("sudo"), key);
});

// A multiplexer's subcommand is part of the action, not decoration: the
// escalate floor has to stop `git push` while leaving the read-only git
// commands an unattended coder runs constantly completely alone. Nothing else
// in the key can express that — matchEscalate compares whole `+` parts.
Deno.test("bash scope key: git carries its subcommand so push is distinguishable from status", () => {
  assertEquals(deriveScopeKey("Bash", { command: "git push --force origin main" }, WS), `${WS}+git:push`);
  assertEquals(deriveScopeKey("Bash", { command: "git status" }, WS), `${WS}+git:status`);
  assertEquals(deriveScopeKey("Bash", { command: "git log --oneline -5" }, WS), `${WS}+git:log`);
  // A value-taking global flag's argument is not the subcommand.
  assertEquals(deriveScopeKey("Bash", { command: "git -C /repo push" }, WS), `${WS}+git:push`);
  assertEquals(deriveScopeKey("Bash", { command: "git -c user.name=x commit -m hi" }, WS), `${WS}+git:commit`);
  // `--flag=value` consumes nothing extra.
  assertEquals(deriveScopeKey("Bash", { command: "git --git-dir=/r/.git push" }, WS), `${WS}+git:push`);
  // Bare `git` has no subcommand to carry.
  assertEquals(deriveScopeKey("Bash", { command: "git" }, WS), `${WS}+git`);
});

Deno.test("bash scope key: the subcommand survives chaining and one level of shell wrapping", () => {
  assertEquals(deriveScopeKey("Bash", { command: "cd /app && git push" }, WS), `${WS}+cd+git:push`);
  assertEquals(deriveScopeKey("Bash", { command: `bash -lc "git push origin main"` }, WS), `${WS}+git:push`);
});

Deno.test("bash scope key: only listed multiplexers carry a subcommand", () => {
  // npm/cargo/docker are NOT in SUBCOMMAND_TOOLS: adding one changes every
  // stored consent key for it, so it must be a deliberate edit, not a default.
  assertEquals(deriveScopeKey("Bash", { command: "cargo build --release" }, WS), `${WS}+cargo`);
  assertEquals(deriveScopeKey("Bash", { command: "npm test" }, WS), `${WS}+npm`);
});

Deno.test("escalate floor: the shell equivalents of the hard devx tools are hard too", () => {
  const list = parseEscalateList(undefined);
  const hard = (command: string) =>
    matchEscalate(list, "Bash", deriveScopeKey("Bash", { command }, WS));
  // An external engine only ever presents Bash, so without these the hard tier
  // (!GitPush/!ExecuteSQL/!CronCreate/!CronDelete) would exist only on the
  // model loop and an unattended sidecar turn could force-push.
  assertEquals(hard("git push --force origin main"), "hard");
  assertEquals(hard("psql -c 'drop table users'"), "hard");
  assertEquals(hard("crontab -r"), "hard");
  // ...and the read-only/build commands claw depends on stay unmatched.
  assertEquals(hard("git status"), null);
  assertEquals(hard("git diff HEAD~1"), null);
  assertEquals(hard("cargo build"), null);
  assertEquals(hard("npm test"), null);
});

// coarseScopeKey exists so approval-gate.ts can rescue a `never` recorded
// before the subcommand existed. It must never coarsen anything else: a
// PATH_TOOLS action is a filesystem path, and `:` is legal in one.
Deno.test("coarseScopeKey reproduces the pre-subcommand key, and only for listed multiplexers", () => {
  assertEquals(coarseScopeKey("/w+git:push"), "/w+git");
  assertEquals(coarseScopeKey("/w+cd+git:push"), "/w+cd+git");
  // Nothing to coarsen — the caller skips the second query entirely.
  assertEquals(coarseScopeKey("/w+npm"), undefined);
  assertEquals(coarseScopeKey("/w+"), undefined);
  // `docker:run` is not a listed multiplexer, so the `:` is somebody's data.
  assertEquals(coarseScopeKey("/w+docker:run"), undefined);
  // A path with a colon in it, and a workspace with one: neither is an action.
  assertEquals(coarseScopeKey("/w+/src/a:b.txt"), undefined);
  assertEquals(coarseScopeKey("/w:1+npm"), undefined);
});

Deno.test("escalate floor: `git subtree push` is a push and does not slip through on its subcommand", () => {
  const list = parseEscalateList(undefined);
  const tier = (command: string) => matchEscalate(list, "Bash", deriveScopeKey("Bash", { command }, WS));
  assertEquals(deriveScopeKey("Bash", { command: "git subtree push --prefix=d origin main" }, WS), `${WS}+git:subtree`);
  assertEquals(tier("git subtree push --prefix=d origin main"), "hard");
  // The deliberate over-gate: the other subtree verbs escalate too.
  assertEquals(tier("git subtree add --prefix=d https://x main"), "hard");
});

// The background-process tools (devx functions/tools/bg_process.ts) run shell
// commands too: BashStart's command and BashInput's text key like a Bash command.
Deno.test("BashStart and BashInput derive Bash's scope key from what they run", () => {
  assertEquals(deriveScopeKey("BashStart", { command: "npm run dev" }, "/ws"), deriveScopeKey("Bash", { command: "npm run dev" }, "/ws"));
  assertEquals(deriveScopeKey("BashStart", { command: "cd x && rm -rf ." }, "/ws"), "/ws+cd+rm");
  assertEquals(deriveScopeKey("BashInput", { id: "bg-1", text: "git push origin main" }, "/ws"), "/ws+git:push");
  assertEquals(deriveScopeKey("BashOutput", { id: "bg-1" }, "/ws"), "/ws+");
  assertEquals(deriveScopeKey("BashKill", { id: "bg-1" }, "/ws"), "/ws+");
});

Deno.test("the Bash escalate floor also covers BashStart and BashInput", () => {
  const list = parseEscalateList(undefined);
  assertEquals(matchEscalate(list, "BashStart", deriveScopeKey("BashStart", { command: "sudo make install" }, "/ws")), "hard");
  assertEquals(matchEscalate(list, "BashInput", deriveScopeKey("BashInput", { text: "rm -rf build" }, "/ws")), "soft");
  assertEquals(matchEscalate(list, "BashStart", deriveScopeKey("BashStart", { command: "npm run dev" }, "/ws")), null);
  // A tool-wide entry for another tool must not start gating these by name prefix.
  assertEquals(matchEscalate(parseEscalateList("BashFoo"), "BashStart", "/ws+npm"), null);
});

const keyOf = (command: string) => deriveScopeKey("Bash", { command }, "/w");

Deno.test("a Bash key names what substitutions, background jobs, subshells and env run", () => {
  for (
    const [command, key] of [
      ["ls $(git push)", "/w+git:push+ls"],
      ['ls "$(git push)"', "/w+git:push+ls"],
      ["ls `git push`", "/w+git:push+ls"],
      ["ls <(git push)", "/w+git:push+ls"],
      ["ls $(cat $(git push))", "/w+cat+git:push+ls"],
      ["ls $((1 + $(git push)))", "/w+git:push+ls"],
      ["ls & git push", "/w+git:push+ls"],
      ["(git push)", "/w+git:push"],
      ["env git push", "/w+git:push"],
      ["env -i -u X A=1 /usr/bin/git push", "/w+git:push"],
      ["env -S 'git push'", "/w+git:push"],
      ["sh -c 'ls & git push'", "/w+git:push+ls"],
      ['echo "\\"" ; git push', "/w+echo+git:push"],
      ["ls # it's\ngit push", "/w+git:push+ls"],
    ]
  ) assertEquals([command, keyOf(command)], [command, key]);
});

Deno.test("a Bash key is unchanged for a command that uses none of those", () => {
  for (
    const [command, key] of [
      ["ls", "/w+ls"],
      ["env", "/w+env"],
      ["npm test 2>&1 | tail -5", "/w+npm+tail"],
      ["npm test &> out.txt", "/w+npm"],
      ["cd a && git status", "/w+cd+git:status"],
      ["echo '$(git push)'", "/w+echo"],
      ["echo \\$(x", "/w+echo+x"],
      ["grep 'a & b' f", "/w+grep"],
    ]
  ) assertEquals([command, keyOf(command)], [command, key]);
});

Deno.test("a computed program name is keyed on the exact command", () => {
  const a = keyOf("$(which ls) -l");
  assertEquals(a, keyOf("$(which ls) -l"));
  assertNotEquals(a, keyOf("$(which ls) -a"));
  assertNotEquals(keyOf('bash -c "$(cat a)"'), keyOf('bash -c "$(cat b)"'));
});

Deno.test("legacyScopeKey gives the key stored before nested commands were included", () => {
  const legacy = (command: string) => legacyScopeKey("Bash", { command }, keyOf(command));
  assertEquals(legacy("ls $(git push)"), "/w+ls");
  assertEquals(legacy("env git push"), "/w+env");
  assertEquals(legacy("ls | head"), undefined);
  assertEquals(legacyScopeKey("Write", { path: "a" }, "/w+a"), undefined);
});
