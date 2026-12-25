// @ts-nocheck - Deno edge function
/**
 * Git operations utility — calls devx-ext DuckDB table functions via Trex.databaseManager().
 */
import { duckdb, escapeSql } from "./duckdb.ts";

interface GitFile {
  path: string;
  status: string;
}

interface GitCommit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

const BRANCH_NAME_REGEX = /^[a-zA-Z0-9/_.-]+$/;

/**
 * `git check-ref-format --branch` rules over a conservative charset (which
 * already excludes space, control chars, ~ ^ : ? * [ \ and '@{'), plus no
 * leading '-' so a name can never be read as an option. Mirrors devx-ext's
 * validate_branch_name.
 */
export function validateBranchName(name: string): void {
  if (!BRANCH_NAME_REGEX.test(name)) {
    throw new Error(`Invalid branch name: "${name}"`);
  }
  if (
    name === "HEAD" || name === "@" || name.startsWith("-") || name.includes("..") || name.endsWith(".") ||
    name.split("/").some((c) => c === "" || c.startsWith(".") || c.endsWith(".lock"))
  ) {
    throw new Error(`Invalid branch name: "${name}"`);
  }
}

/** Query for GitPush: the named local branch, or the current one (HEAD). */
export function pushSql(wsPath: string, remoteUrl: string, branch?: string): string {
  if (!branch) {
    return `SELECT * FROM trex_devx_git_push('${escapeSql(wsPath)}', '${escapeSql(remoteUrl)}')`;
  }
  validateBranchName(branch);
  return `SELECT * FROM trex_devx_git_push_branch('${escapeSql(wsPath)}', '${escapeSql(remoteUrl)}', '${escapeSql(branch)}')`;
}

/**
 * devx-ext's trex_devx_git_diff answers a clean tree (and a git failure, via
 * unwrap_or_default) with the literal "No changes" instead of "". Callers that
 * test the diff for emptiness must see "" — otherwise a clean tree reads as an
 * uncommitted change whose diff is the words "No changes".
 */
export const NO_CHANGES_SENTINEL = "No changes";

export function normalizeUncommittedDiff(raw: string | null | undefined): string {
  const s = raw ?? "";
  return s.trim() === NO_CHANGES_SENTINEL ? "" : s;
}

class GitOps {
  private locks = new Map<string, Promise<void>>();

  /** Acquire a per-app lock for serializing mutating operations */
  async withLock<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    while (this.locks.has(appId)) {
      await this.locks.get(appId);
    }
    let resolve: () => void;
    const lock = new Promise<void>((r) => { resolve = r; });
    this.locks.set(appId, lock);
    try {
      return await fn();
    } finally {
      this.locks.delete(appId);
      resolve!();
    }
  }

  async init(wsPath: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_init('${escapeSql(wsPath)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  /** Clone `url` into `dest` (must be an empty/new directory). */
  async clone(url: string, dest: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_clone('${escapeSql(url)}', '${escapeSql(dest)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  async status(wsPath: string): Promise<{ files: GitFile[] }> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_status('${escapeSql(wsPath)}')`);
    return JSON.parse(json);
  }

  async commit(wsPath: string, message: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_commit('${escapeSql(wsPath)}', '${escapeSql(message)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  async log(wsPath: string, limit = 50): Promise<GitCommit[]> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_log('${escapeSql(wsPath)}', '${limit}')`);
    return JSON.parse(json);
  }

  /** Uncommitted (staged + unstaged) diff; "" when there is none (see
   * normalizeUncommittedDiff). */
  async diff(wsPath: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_diff('${escapeSql(wsPath)}')`);
    const result = JSON.parse(json);
    return normalizeUncommittedDiff(result.diff);
  }

  async branchList(wsPath: string): Promise<{ current: string; branches: string[] }> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_branch_list('${escapeSql(wsPath)}')`);
    return JSON.parse(json);
  }

  async branchCreate(wsPath: string, name: string): Promise<string> {
    validateBranchName(name);
    const json = await duckdb(`SELECT * FROM trex_devx_git_branch_create('${escapeSql(wsPath)}', '${escapeSql(name)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  async branchSwitch(wsPath: string, name: string): Promise<string> {
    validateBranchName(name);
    const json = await duckdb(`SELECT * FROM trex_devx_git_branch_switch('${escapeSql(wsPath)}', '${escapeSql(name)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  async revert(wsPath: string, commitHash: string): Promise<string> {
    if (!/^[a-f0-9]{7,40}$/.test(commitHash)) {
      throw new Error(`Invalid commit hash: "${commitHash}"`);
    }
    const json = await duckdb(`SELECT * FROM trex_devx_git_revert('${escapeSql(wsPath)}', '${escapeSql(commitHash)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  // --- Remote operations ---

  async setRemote(wsPath: string, url: string, _name = "origin"): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_set_remote('${escapeSql(wsPath)}', '${escapeSql(url)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  async push(wsPath: string, remoteUrl: string, branch?: string): Promise<string> {
    const json = await duckdb(pushSql(wsPath, remoteUrl, branch));
    const result = JSON.parse(json);
    return result.message;
  }

  async pull(wsPath: string, remoteUrl: string, _branch?: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_git_pull('${escapeSql(wsPath)}', '${escapeSql(remoteUrl)}')`);
    const result = JSON.parse(json);
    return result.message;
  }

  // --- Worktree operations ---
  // Interim implementation via the allowlisted raw `git` (trex_devx_run_command);
  // swap for dedicated trex_devx_git_worktree_* vtab ops when the Rust ext is rebuilt.
  // run_command splits the command on whitespace (no shell), so paths/branches
  // must not contain spaces — they don't (sanitized ids).

  private async runGit(repoRoot: string, cmd: string): Promise<string> {
    const json = await duckdb(`SELECT * FROM trex_devx_run_command('${escapeSql(repoRoot)}', '${escapeSql(cmd)}')`);
    const r = JSON.parse(json);
    if (!r.ok) throw new Error(r.output || `git failed: ${cmd}`);
    // `output` also carries stderr (progress, hints); callers parse stdout.
    return String(r.stdout ?? r.output ?? "").trim();
  }

  // Fetch a ref from a remote (best-effort; caller decides how to handle failure).
  async fetch(repoRoot: string, remote: string, ref: string): Promise<void> {
    await this.runGit(repoRoot, `git fetch ${remote} ${ref}`);
  }

  // Fetch one branch INTO its remote-tracking ref. A bare `git fetch origin
  // develop` moves refs/remotes/origin/develop only when the remote's
  // configured refspec covers it — a single-branch clone of some feature
  // branch does not, so the fetch "succeeds" while origin/develop stays where
  // it was (or never exists). The explicit refspec always moves it.
  async fetchBranch(repoRoot: string, remote: string, branch: string): Promise<void> {
    validateBranchName(branch);
    await this.runGit(repoRoot, `git fetch ${remote} +refs/heads/${branch}:refs/remotes/${remote}/${branch}`);
  }

  // Is a remote of this name configured at all? A repo created locally has
  // none, and then there is no remote default branch to base work on.
  async hasRemote(repoRoot: string, remote: string): Promise<boolean> {
    try {
      const out = await this.runGit(repoRoot, `git remote`);
      return out.split("\n").map((r) => r.trim()).includes(remote);
    } catch {
      return false;
    }
  }

  // Short hash and committer date (ISO 8601) of a commit, or null when the ref
  // does not resolve. Tells the coder which code it is building on.
  async commitSummary(repoRoot: string, ref: string): Promise<{ commit: string; date: string } | null> {
    try {
      const out = (await this.runGit(repoRoot, `git log -1 --format=%h|%cI ${ref}`)).trim();
      const [commit, date] = out.split("|");
      return commit && date ? { commit, date } : null;
    } catch {
      return null;
    }
  }

  // The best common ancestor of two refs, or null (unrelated histories, or a
  // ref that does not resolve).
  async mergeBase(repoRoot: string, a: string, b: string): Promise<string | null> {
    try {
      return (await this.runGit(repoRoot, `git merge-base ${a} ${b}`)).trim() || null;
    } catch {
      return null;
    }
  }

  // How many commits `to` has that `from` does not, or null when unknown.
  async countCommits(repoRoot: string, from: string, to: string): Promise<number | null> {
    try {
      const out = (await this.runGit(repoRoot, `git rev-list --count ${from}..${to}`)).trim();
      const n = Number(out);
      return out !== "" && Number.isInteger(n) ? n : null;
    } catch {
      return null;
    }
  }

  // Everything the working tree changes relative to `base` (a commit hash):
  // the branch's commits AND uncommitted edits to tracked files. GitDiff alone
  // shows only the uncommitted part, which is empty once the coder commits.
  async diffFrom(wsPath: string, base: string): Promise<string> {
    if (!/^[0-9a-f]{4,64}$/.test(base)) throw new Error(`Invalid base commit: "${base}"`);
    // core.quotePath=false: non-ASCII paths stay verbatim, so findings on
    // them match the diff (code_review_prompt.ts also unquotes).
    return await this.runGit(wsPath, `git -c core.quotePath=false diff ${base}`);
  }

  // What commit `to` changed relative to commit `from` (committed content only).
  async diffRange(wsPath: string, from: string, to: string): Promise<string> {
    for (const c of [from, to]) {
      if (!/^[0-9a-f]{4,64}$/.test(c)) throw new Error(`Invalid commit: "${c}"`);
    }
    return await this.runGit(wsPath, `git -c core.quotePath=false diff ${from} ${to}`);
  }

  // Untracked, not-ignored files — new files a diff against a commit omits.
  async untrackedFiles(wsPath: string): Promise<string[]> {
    const out = await this.runGit(wsPath, `git -c core.quotePath=false ls-files --others --exclude-standard`);
    return out.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  }

  // Tracked and untracked-but-not-ignored files whose basename is one of
  // `names`, relative to `repoRoot`. Honours .gitignore, unlike a directory
  // walk (target/, dist/, venv/ ...). Throws outside a git repo.
  async listFilesNamed(repoRoot: string, names: readonly string[]): Promise<string[]> {
    for (const n of names) {
      if (!/^[A-Za-z0-9_.-]+$/.test(n)) throw new Error(`Invalid file name: "${n}"`);
    }
    const specs = names.flatMap((n) => [n, `*/${n}`]).join(" ");
    const out = await this.runGit(repoRoot, `git -c core.quotePath=false ls-files -co --exclude-standard -- ${specs}`);
    return [...new Set(out.split("\n").map((l) => l.trim()).filter((l) => l !== ""))];
  }

  // Does this ref resolve in the repo? Used to tell "the fetch failed but we
  // still have a previously fetched copy of the base branch" from "there is no
  // base branch here at all" — the two need very different handling.
  async refExists(repoRoot: string, ref: string): Promise<boolean> {
    try {
      await this.runGit(repoRoot, `git rev-parse --verify --quiet ${ref}`);
      return true;
    } catch {
      return false;
    }
  }

  // The commit a ref points at, or null when it does not resolve.
  async revParse(repoRoot: string, ref: string): Promise<string | null> {
    try {
      return (await this.runGit(repoRoot, `git rev-parse ${ref}`)).trim() || null;
    } catch {
      return null;
    }
  }

  // The repo's real default branch, without a network round trip.
  //
  // Hardcoding "develop" was wrong in a way that cost a whole conversation: in
  // Data2Evidence `main` exists but is an UNRELATED ROOT — `git merge-base
  // origin/main origin/develop` is empty — so a coder that guessed `main` got
  // "no history in common" from `gh pr create` and a rebase that claimed 2137
  // unrelated commits, then flailed. `origin/HEAD` is what the remote itself
  // says its default is, so ask that first and only fall back to guessing.
  async defaultBranch(repoRoot: string): Promise<string> {
    const head = await this.revParse(repoRoot, "--abbrev-ref origin/HEAD");
    // "origin/develop" -> "develop". A repo with no origin/HEAD ref returns
    // the literal input or fails; both fall through to the candidates below.
    if (head && head.startsWith("origin/") && !head.includes(" ")) return head.slice("origin/".length);
    for (const candidate of ["develop", "main", "master"]) {
      if (await this.refExists(repoRoot, `refs/remotes/origin/${candidate}`)) return candidate;
    }
    // Last resort, and the only network round trip here: a single-branch clone
    // of a feature branch has neither origin/HEAD nor any of the candidates
    // locally, but the remote itself still knows its default.
    try {
      const out = await this.runGit(repoRoot, `git ls-remote --symref origin HEAD`);
      const m = out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m);
      if (m) {
        validateBranchName(m[1]);
        return m[1];
      }
    } catch { /* no remote, or unreachable — fall through to the error */ }
    throw new Error(`could not determine the default branch of ${repoRoot} (no origin/HEAD and no origin/develop|main|master)`);
  }

  // The worktree's own git directory (worktrees have a .git FILE pointing at
  // <main>/.git/worktrees/<name>, which is where an in-progress rebase's state
  // lives — NOT the main repo's .git).
  async gitDir(wsPath: string): Promise<string | null> {
    return await this.revParse(wsPath, "--absolute-git-dir");
  }

  // Which multi-step operation, if any, is halfway through in this worktree.
  // A turn must never resume on top of one: an interrupted rebase leaves a
  // DETACHED head with the other branch's tree checked out, which reads as
  // thousands of uncommitted changes and wedges the reuse guard permanently.
  async inProgressOperation(wsPath: string): Promise<"rebase" | "merge" | "cherry-pick" | "revert" | null> {
    const dir = await this.gitDir(wsPath);
    if (!dir) return null;
    const probes: Array<[string, "rebase" | "merge" | "cherry-pick" | "revert"]> = [
      ["rebase-merge", "rebase"],
      ["rebase-apply", "rebase"],
      ["MERGE_HEAD", "merge"],
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ];
    for (const [name, kind] of probes) {
      try {
        await Deno.stat(`${dir}/${name}`);
        return kind;
      } catch { /* not this one */ }
    }
    return null;
  }

  // Abort a half-finished operation, restoring the branch and tree it started
  // from. Best-effort: if the abort itself fails there is nothing better to try,
  // and the caller's reuse guard still refuses the worktree.
  async abortOperation(wsPath: string, kind: "rebase" | "merge" | "cherry-pick" | "revert"): Promise<boolean> {
    try {
      await this.runGit(wsPath, `git ${kind} --abort`);
      return true;
    } catch {
      return false;
    }
  }
  // Rename a branch in place. The working tree, index and reflog are untouched,
  // which is what lets a chat's worktree move from its legacy branch name onto
  // the `<github username>/<topic>` scheme mid-flight without disturbing work.
  async branchRename(wsPath: string, from: string, to: string): Promise<void> {
    validateBranchName(from);
    validateBranchName(to);
    await this.runGit(wsPath, `git branch -m ${from} ${to}`);
  }

  // Stash the worktree's TRACKED modifications under a findable message.
  //
  // Deliberately no `-u`: including untracked files would sweep node_modules and
  // other build output into the stash — slow, enormous, and rarely what anyone
  // wants back. Untracked files do not block a branch switch unless the target
  // branch has a file at the same path, and the caller falls back to quarantine
  // if the switch fails anyway. Returns false when there was nothing to stash.
  async stashPush(wsPath: string, message: string): Promise<boolean> {
    // run_command splits on whitespace with no shell, so the message has to be
    // a single token — hyphenate it rather than trying to quote it.
    const token = message.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_.\-\/]/g, "");
    try {
      const out = await this.runGit(wsPath, `git stash push -m ${token}`);
      return !/No local changes to save/i.test(out);
    } catch {
      return false;
    }
  }

  /** The most recent stash ref, so a human can be told where their work went. */
  async latestStash(wsPath: string): Promise<string | null> {
    try {
      const out = await this.runGit(wsPath, `git stash list --max-count=1`);
      return out.trim().split(":")[0] || null;
    } catch {
      return null;
    }
  }

  // Does `<ref>:<path>` exist in that tree? Used to spot a branch based on a
  // root carrying no .gitignore, where every build artifact reads as dirt.
  async pathExistsInRef(repoRoot: string, ref: string, path: string): Promise<boolean> {
    try {
      await this.runGit(repoRoot, `git cat-file -e ${ref}:${path}`);
      return true;
    } catch {
      return false;
    }
  }

  // `startPoint` (e.g. "origin/develop") bases the new branch there instead of
  // the repo's current HEAD, so a feature worktree starts from an up-to-date tree.
  async worktreeAdd(repoRoot: string, worktreePath: string, branch: string, startPoint?: string): Promise<string> {
    validateBranchName(branch);
    const from = startPoint ? ` ${startPoint}` : "";
    await this.runGit(repoRoot, `git worktree add ${worktreePath} -b ${branch}${from}`);
    return worktreePath;
  }

  // Attach a worktree to a branch that ALREADY exists. `worktreeAdd`'s `-b`
  // fails in that case, which happens whenever a quarantined worktree leaves
  // its branch behind — the branch is the chat's own work and must be reused,
  // not renamed around.
  async worktreeAddExisting(repoRoot: string, worktreePath: string, branch: string): Promise<string> {
    validateBranchName(branch);
    await this.runGit(repoRoot, `git worktree add ${worktreePath} ${branch}`);
    return worktreePath;
  }

  async worktreeRemove(repoRoot: string, worktreePath: string, force = false): Promise<void> {
    await this.runGit(repoRoot, `git worktree remove ${force ? "--force " : ""}${worktreePath}`);
  }

  async worktreePrune(repoRoot: string): Promise<void> {
    try { await this.runGit(repoRoot, `git worktree prune`); } catch { /* best effort */ }
  }

  async worktreeList(repoRoot: string): Promise<{ path: string; head: string; branch: string | null; bare: boolean; detached: boolean }[]> {
    let out = "";
    try { out = await this.runGit(repoRoot, `git worktree list --porcelain`); } catch { return []; }
    const entries: { path: string; head: string; branch: string | null; bare: boolean; detached: boolean }[] = [];
    let cur: { path: string; head: string; branch: string | null; bare: boolean; detached: boolean } | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (cur) entries.push(cur);
        cur = { path: line.slice(9).trim(), head: "", branch: null, bare: false, detached: false };
      } else if (cur && line.startsWith("HEAD ")) {
        cur.head = line.slice(5).trim();
      } else if (cur && line.startsWith("branch ")) {
        cur.branch = line.slice(7).trim().replace("refs/heads/", "");
      } else if (cur && line.trim() === "bare") {
        cur.bare = true;
      } else if (cur && line.trim() === "detached") {
        cur.detached = true;
      }
    }
    if (cur) entries.push(cur);
    return entries;
  }

  async mergeBranch(repoRoot: string, branch: string): Promise<string> {
    validateBranchName(branch);
    return await this.runGit(repoRoot, `git merge --no-ff ${branch}`);
  }

  async deleteBranch(repoRoot: string, branch: string, force = false): Promise<void> {
    validateBranchName(branch);
    await this.runGit(repoRoot, `git branch ${force ? "-D" : "-d"} ${branch}`);
  }
}

export const gitOps = new GitOps();
