// @ts-nocheck - Deno edge function
/**
 * Hook dispatcher for the DevX agent pipeline.
 * Handles PreToolUse, PostToolUse, and Stop hooks.
 */

import { join } from "node:path";
import type { Hook, HookEvent, HookResult } from "./types.ts";
import { duckdb, escapeSql } from "../duckdb.ts";

type SqlFn = (query: string, params?: unknown[]) => Promise<{ rows: any[] }>;

// Surfaces a hook that failed to run/decide (crashed, disallowed executable,
// unknown hook_type, timed out, or a script that exited non-zero) to the
// caller, in addition to the console.error logging that already happens at
// each site below -- callers (agent.ts) turn this into a `hook.failed`
// session event. Never fired for a hook that ran and legitimately produced
// no output/deny.
export type HookFailureReporter = (info: { event: HookEvent; error: string }) => void;

/** Where a command hook runs. */
export interface HookRunOptions {
  /** Working directory, normally the session workspace. Falls back to a
   * dedicated dir under the workspace root when absent or unusable. */
  cwd?: string;
}

const DEFAULT_HOOK_TIMEOUT_MS = 10_000;

/**
 * Load all enabled hooks for a given event type, ordered by sort_order.
 */
export async function loadHooks(
  userId: string,
  event: string,
  sqlFn: SqlFn,
): Promise<Hook[]> {
  const result = await sqlFn(
    `SELECT * FROM devx.hooks
     WHERE event = $1 AND enabled = true
       AND (user_id = $2 OR (is_builtin = true AND user_id IS NULL))
     ORDER BY sort_order ASC`,
    [event, userId],
  );
  return result.rows;
}

/**
 * A hook's failure mode. "open" (the default): a hook that errors, times out
 * or cannot run is reported and the call proceeds -- the escalate/approval
 * system is the trust boundary, an advisory hook is not. "closed": the hook
 * IS a guard the operator relies on, so a PreToolUse hook that fails to
 * render a verdict blocks the call instead of silently waving it through.
 */
function failsClosed(hook: Hook): boolean {
  return hook?.fail === "closed";
}

/**
 * Run PreToolUse hooks for a specific tool call.
 * Returns whether the tool call is allowed and any modifications to args.
 */
export async function runPreToolHooks(
  toolName: string,
  toolArgs: Record<string, unknown>,
  hooks: Hook[],
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<{ allow: boolean; modifiedArgs?: Record<string, unknown> }> {
  const matchingHooks = hooks.filter((h) => matchesToolName(h.matcher, toolName));

  if (matchingHooks.length === 0) {
    return { allow: true };
  }

  let currentArgs = { ...toolArgs };

  for (const hook of matchingHooks) {
    try {
      const result = await executeHook(hook, {
        event: "PreToolUse",
        toolName,
        toolArgs: currentArgs,
      }, onFailure, opts);

      if (result.action === "deny") {
        return { allow: false };
      }

      if (result.action === "modify" && result.modifications) {
        currentArgs = { ...currentArgs, ...result.modifications };
      }
    } catch (err) {
      console.error(`[hooks] PreToolUse hook error:`, err);
      onFailure?.({ event: "PreToolUse", error: err instanceof Error ? err.message : String(err) });
      // Fail-open hooks don't block tool execution -- a DuckDB hiccup,
      // timeout, or connection reset must not itself deny every tool call.
      // A fail-closed hook is a guard: no verdict means no call.
      if (failsClosed(hook)) return { allow: false };
    }
  }

  const argsChanged = JSON.stringify(currentArgs) !== JSON.stringify(toolArgs);
  return { allow: true, modifiedArgs: argsChanged ? currentArgs : undefined };
}

/**
 * Run PostToolUse hooks after a tool has executed.
 * Can modify the tool result string.
 */
export async function runPostToolHooks(
  toolName: string,
  toolArgs: Record<string, unknown>,
  toolResult: string,
  hooks: Hook[],
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<string> {
  const matchingHooks = hooks.filter((h) => matchesToolName(h.matcher, toolName));

  if (matchingHooks.length === 0) {
    return toolResult;
  }

  let currentResult = toolResult;

  for (const hook of matchingHooks) {
    try {
      const result = await executeHook(hook, {
        event: "PostToolUse",
        toolName,
        toolArgs,
        toolResult: currentResult,
      }, onFailure, opts);

      if (result.modifiedResult) {
        currentResult = result.modifiedResult;
      }
    } catch (err) {
      // Advisory: PostToolUse has no allow/deny concept, so a crash just
      // leaves the result untouched -- the turn continues either way.
      console.error(`[hooks] PostToolUse hook error:`, err);
      onFailure?.({ event: "PostToolUse", error: err instanceof Error ? err.message : String(err) });
    }
  }

  return currentResult;
}

/**
 * Run Stop hooks when the agent loop finishes.
 */
export async function runStopHooks(
  hooks: Hook[],
  context: { chatId: string; content: string },
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<void> {
  for (const hook of hooks) {
    try {
      await executeHook(hook, {
        event: "Stop",
        chatId: context.chatId,
        content: context.content.slice(0, 5000), // Limit context size
      }, onFailure, opts);
    } catch (err) {
      console.error(`[hooks] Stop hook error:`, err);
      onFailure?.({ event: "Stop", error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// --- Hook execution ---

/**
 * The verdict for a hook that failed to render one. Only a fail-closed
 * PreToolUse hook denies; every other event has no call to block.
 */
function failureVerdict(hook: Hook, input: Record<string, unknown>): HookResult {
  return failsClosed(hook) && input.event === "PreToolUse" ? { action: "deny" } : { action: "approve" };
}

async function executeHook(
  hook: Hook,
  input: Record<string, unknown>,
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<HookResult> {
  if (hook.hook_type === "command") {
    return executeCommandHook(hook, input, onFailure, opts);
  }

  if (hook.hook_type === "prompt") {
    // Prompt hooks return the prompt text for the caller to handle.
    // In the agent pipeline, this would be injected as a system message.
    return { action: "approve" };
  }

  // Row's hook_type is neither "command" nor "prompt" -- the schema
  // requires one of the two, so this means the row is malformed. Reported
  // via onFailure; a fail-open hook still approves (a hook that never even
  // started is not a verdict), a fail-closed one blocks.
  const error = `unknown hook_type: ${String((hook as { hook_type?: unknown }).hook_type)}`;
  console.error(`[hooks] ${error}`);
  onFailure?.({ event: hook.event, error });
  return failureVerdict(hook, input);
}

// Executables allowed for hook commands
const ALLOWED_EXECUTABLES = new Set([
  "node", "deno", "python", "python3", "bash", "sh", "bun", "npx", "uvx",
]);

/** POSIX single-quote a value for the hook script. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Dedicated scratch dir for hook scripts, and the cwd of a hook with no
 * session workspace. Lives under the workspace root so it passes devx-ext's
 * path validation (absolute, no traversal, not a symlink) and sits on the
 * host filesystem the extension's child process sees.
 */
export function hookScratchDir(): string {
  const base = Deno.env.get("DEVX_WORKSPACE_DIR") || "/tmp/devx-workspaces";
  // The script path travels inside a whitespace-split command line.
  if (/\s/.test(base)) return "/tmp/devx-workspaces/.devx-hooks";
  return join(base, ".devx-hooks");
}

function usableCwd(cwd: string | undefined): string | undefined {
  if (!cwd || typeof cwd !== "string") return undefined;
  if (!cwd.startsWith("/") || cwd.includes("..") || cwd.includes("\0")) return undefined;
  return cwd;
}

export interface HookRun {
  exitCode: number;
  /** stdout, trimmed -- the hook's verdict/context channel. */
  output: string;
  stderr: string;
  timedOut: boolean;
}

// Shared shell composition + devx-ext bridge dispatch for executeCommandHook
// AND runContextHook below -- both must run through the devx-ext bridge so
// the child gets filtered_env (ANTHROPIC_API_KEY/DATABASE_URL/the DEK/
// Discord/Logto secrets never reach a hook's command), and both refuse
// anything outside ALLOWED_EXECUTABLES before ever reaching the bridge.
//
// The bridge splits its command on whitespace with no shell, and its own
// allowlist has neither `timeout` nor `bash`, so the hook is written to a
// script and run as `sh <script>` under trex_devx_run_command_timeout, which
// enforces timeout_ms itself (killing the hook's whole process group). The
// event JSON is fed on stdin from a sibling file.
//
// Hook commands are written for bash (as Claude Code runs them), and `sh` is
// dash on Debian, so the script's first line re-execs itself under bash when
// bash exists. Done in the script rather than by invoking `bash` so it works
// with a devx-ext whose allowlist lacks `bash`.
//
// Returns undefined for a missing command or a disallowed executable
// (already logged/reported); throws if the bridge itself fails.
async function runHookCommand(
  hook: Hook,
  input: Record<string, unknown>,
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<HookRun | undefined> {
  if (!hook.command) return undefined;

  // Parse command to validate executable against allow-list
  const executable = hook.command.trim().split(/\s+/)[0];
  if (!ALLOWED_EXECUTABLES.has(executable)) {
    const error = `disallowed executable: ${executable}`;
    console.error(`[hooks] Blocked disallowed executable: ${executable}`);
    onFailure?.({ event: hook.event, error });
    return undefined;
  }

  const scratch = hookScratchDir();
  await Deno.mkdir(scratch, { recursive: true });
  const cwd = usableCwd(opts?.cwd) ?? scratch;

  const env: string[] = [
    `DEVX_HOOK_EVENT=${shellQuote(String(input.event || ""))}`,
    `DEVX_TOOL_NAME=${shellQuote(String(input.toolName || ""))}`,
  ];
  // PreCompact/PostCompact's onCompact info -- present only on those events'
  // input, so a script can act on context pressure without parsing stdin.
  if (typeof input.messageCount === "number") env.push(`DEVX_MESSAGE_COUNT=${shellQuote(String(input.messageCount))}`);
  if (typeof input.tokenEstimate === "number") env.push(`DEVX_TOKEN_ESTIMATE=${shellQuote(String(input.tokenEstimate))}`);

  const id = crypto.randomUUID();
  const scriptPath = join(scratch, `hook-${id}.sh`);
  const inputPath = join(scratch, `hook-${id}.json`);
  const script = [
    `[ -n "$BASH_VERSION" ] || ! command -v bash >/dev/null 2>&1 || exec bash "$0"`,
    `export ${env.join(" ")}`,
    `exec < ${shellQuote(inputPath)}`,
    hook.command,
    "",
  ].join("\n");
  const timeoutMs = Math.max(1, Math.round(Number(hook.timeout_ms) || DEFAULT_HOOK_TIMEOUT_MS));

  try {
    await Deno.writeTextFile(inputPath, JSON.stringify(input));
    await Deno.writeTextFile(scriptPath, script);
    const raw = await duckdb(
      `SELECT * FROM trex_devx_run_command_timeout('${escapeSql(cwd)}', '${escapeSql(`sh ${scriptPath}`)}', '${timeoutMs}')`,
    );
    const result = JSON.parse(raw);
    // A devx-ext without stdout/stderr fields only has the merged `output`.
    const stdout = typeof result.stdout === "string" ? result.stdout : (result.output || "");
    return {
      exitCode: result.exit_code ?? 0,
      output: String(stdout).trim(),
      stderr: String(result.stderr || "").trim(),
      timedOut: result.timed_out === true,
    };
  } finally {
    await Deno.remove(scriptPath).catch(() => {});
    await Deno.remove(inputPath).catch(() => {});
  }
}

function timeoutError(hook: Hook): string {
  const ms = Number(hook.timeout_ms) || DEFAULT_HOOK_TIMEOUT_MS;
  return `hook timed out after ${ms}ms`;
}

async function executeCommandHook(
  hook: Hook,
  input: Record<string, unknown>,
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<HookResult> {
  if (!hook.command) {
    // A command hook with no command can't render a verdict.
    return failsClosed(hook) ? failureVerdict(hook, input) : { action: "approve" };
  }

  try {
    const ran = await runHookCommand(hook, input, onFailure, opts);
    // Disallowed executable -- onFailure already fired inside runHookCommand.
    if (!ran) return failureVerdict(hook, input);
    const { exitCode, output, stderr, timedOut } = ran;

    if (timedOut) {
      console.error(`[hooks] Command hook ${timeoutError(hook)}`);
      onFailure?.({ event: hook.event, error: timeoutError(hook) });
      return failureVerdict(hook, input);
    }

    // Claude Code hook convention: exit code 2 means "block" -- a
    // conventional blocking hook script relies on this, so it must produce
    // the same deny shape the stdout {"action":"deny"} path below does (same
    // downstream handling, one deny shape). Any OTHER non-zero exit code is
    // a hook failure (bad script, transient error, etc.), handled by the
    // hook's failure mode -- only exit 2 is a deliberate block signal.
    if (exitCode === 2) {
      console.error(`[hooks] Command hook blocked the call (exit 2):`, stderr || output);
      return { action: "deny" };
    }
    if (exitCode && exitCode !== 0) {
      console.error(`[hooks] Command hook failed:`, stderr || output);
      onFailure?.({ event: hook.event, error: `hook exited with code ${exitCode}` });
      return failureVerdict(hook, input);
    }

    if (!output) return { action: "approve" };

    // Parse JSON response from hook
    try {
      const parsed = JSON.parse(output);
      return {
        action: parsed.action || "approve",
        modifications: parsed.modifications,
        modifiedResult: parsed.modifiedResult,
      };
    } catch {
      // If output is just "deny" or "approve" as plain text
      if (output === "deny") return { action: "deny" };
      return { action: "approve" };
    }
  } catch (err) {
    // The hook could not run at all (DuckDB hiccup, extension missing,
    // connection reset). Fail-open hooks don't deny the call they happened
    // to guard; fail-closed ones do.
    console.error(`[hooks] Command hook execution error:`, err);
    onFailure?.({ event: hook.event, error: err instanceof Error ? err.message : String(err) });
    return failureVerdict(hook, input);
  }
}

/**
 * Run a context-injection hook (UserPromptSubmit, PreCompact, PostCompact)
 * through the same allowlisted devx-ext bridge as executeCommandHook, so it
 * inherits filtered_env and the ALLOWED_EXECUTABLES gate -- a direct
 * Deno.Command from the worker would bypass both. Unlike executeCommandHook
 * there is no allow/deny verdict, only stdout to contribute, so a disallowed
 * executable, a non-zero exit, a timeout, or empty output all resolve to ""
 * (no injection). Fails open regardless of the hook's failure mode: there is
 * no call to block, and a broken hook here must never fail the turn.
 */
export async function runContextHook(
  hook: Hook,
  input: Record<string, unknown>,
  onFailure?: HookFailureReporter,
  opts?: HookRunOptions,
): Promise<string> {
  try {
    const ran = await runHookCommand(hook, input, onFailure, opts);
    if (!ran) return "";
    if (ran.timedOut) {
      console.error(`[hooks] Context hook ${timeoutError(hook)}`);
      onFailure?.({ event: hook.event, error: timeoutError(hook) });
      return "";
    }
    if (ran.exitCode !== 0) {
      console.error(`[hooks] Context hook failed:`, ran.stderr || ran.output);
      onFailure?.({ event: hook.event, error: `hook exited with code ${ran.exitCode}` });
      return "";
    }
    return ran.output;
  } catch (err) {
    console.error(`[hooks] Context hook execution error:`, err);
    onFailure?.({ event: hook.event, error: err instanceof Error ? err.message : String(err) });
    return "";
  }
}

// --- Helpers ---

/**
 * Check if a tool name matches a hook's matcher pattern.
 * Matcher is a pipe-separated list of tool name patterns, or null (matches all).
 */
function matchesToolName(matcher: string | null, toolName: string): boolean {
  // No matcher = matches all tools
  if (!matcher || matcher === "*") return true;

  const patterns = matcher.split("|").map((p) => p.trim());

  for (const pattern of patterns) {
    // Exact match
    if (pattern === toolName) return true;

    // Simple glob: "write_*" matches "write_file"
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (toolName.startsWith(prefix)) return true;
    }

    // Case-insensitive exact match
    if (pattern.toLowerCase() === toolName.toLowerCase()) return true;
  }

  return false;
}
