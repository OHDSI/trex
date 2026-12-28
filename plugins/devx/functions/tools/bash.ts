// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { duckdb, escapeSql } from "../duckdb.ts";
import { ensureScratchDir, scratchExportLine } from "./scratch.ts";

export const BASH_DEFAULT_TIMEOUT_S = 120;
export const BASH_MAX_TIMEOUT_S = 600;
/** Retained characters of command output; the rest is cut from the middle. */
export const BASH_MAX_OUTPUT_CHARS = 30_000;

/**
 * Head/tail truncation, same shape as core's context/truncate.ts (which this
 * plugin can't import across the workspace boundary). `maxChars` bounds the
 * retained content; the header and omission marker come on top.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 2);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  const lines = text.split("\n").length;
  return (
    `Warning: truncated output (original length: ${text.length} chars, total lines: ${lines})\n\n` +
    text.slice(0, head) +
    `\n\n[... ${omitted} chars omitted ...]\n\n` +
    text.slice(text.length - tail)
  );
}

function resolveTimeoutSeconds(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return BASH_DEFAULT_TIMEOUT_S;
  return Math.min(n, BASH_MAX_TIMEOUT_S);
}

function combinedOutput(result: Record<string, unknown>): string {
  // Rows from a devx-ext that predates stdout/stderr only carry `output`.
  if (typeof result.stdout !== "string" && typeof result.stderr !== "string") {
    return String(result.output ?? "").trim();
  }
  const parts = [String(result.stdout ?? "").trim(), String(result.stderr ?? "").trim()].filter(Boolean);
  return parts.join("\n");
}

function formatSeconds(s: number): string {
  return Number.isInteger(s) ? `${s}s` : `${s.toFixed(1)}s`;
}

export function formatBashResult(result: Record<string, unknown>, timeoutS: number): string {
  const output = truncateMiddle(combinedOutput(result), BASH_MAX_OUTPUT_CHARS);
  const lines: string[] = [];
  if (result.timed_out) lines.push(`Command timed out after ${formatSeconds(timeoutS)}`);
  else lines.push(`Exit code: ${result.exit_code ?? 0}`);
  if (typeof result.wall_ms === "number") lines.push(`Wall time: ${(result.wall_ms / 1000).toFixed(1)}s`);
  lines.push("Output:");
  lines.push(output || "(no output)");
  return lines.join("\n");
}

/**
 * The script a command runs as: the scratch-directory exports
 * (tools/scratch.ts) on the first line, then the command itself.
 */
export function bashScript(command: string, workspacePath: string): string {
  return `${scratchExportLine(workspacePath)}\n${command}\n`;
}

export const bashTool: ToolDefinition<{
  command: string;
  description?: string;
  timeout?: number;
}> = {
  name: "Bash",
  description:
    "Execute a shell command in the workspace directory. Use for running scripts, installing packages, git operations, build commands, etc. Commands run via `sh` in the workspace. TMPDIR, TMP and TEMP point at the workspace's own scratch directory (.devx-tmp/, kept out of git): put temporary files, logs and virtual environments there, not in /tmp. The result reports the exit code, wall time, and both stdout and stderr; a command that outlives its timeout is killed.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The shell command to execute",
      },
      description: {
        type: "string",
        description: "Brief description of what this command does (for logging)",
      },
      timeout: {
        type: "number",
        description: `Timeout in seconds (default: ${BASH_DEFAULT_TIMEOUT_S}, max: ${BASH_MAX_TIMEOUT_S})`,
      },
    },
    required: ["command"],
  },
  defaultConsent: "ask",
  modifiesState: true,
  execute: async (args, ctx) => {
    const timeoutS = resolveTimeoutSeconds(args.timeout);
    const timeoutMs = Math.round(timeoutS * 1000);
    // Write the command to a temp script: run_command splits its argument on
    // whitespace with no shell, so `sh <script>` is how a real shell line runs.
    const scriptId = crypto.randomUUID().slice(0, 8);
    const scriptPath = `/tmp/.devx-bash-${scriptId}.sh`;
    try {
      await ensureScratchDir(ctx.workspacePath);
      await Deno.writeTextFile(scriptPath, bashScript(args.command, ctx.workspacePath));
      const raw = await duckdb(
        `SELECT * FROM trex_devx_run_command_timeout('${escapeSql(ctx.workspacePath)}', 'sh ${escapeSql(scriptPath)}', '${timeoutMs}')`
      );
      const result = JSON.parse(raw);
      return formatBashResult(result, timeoutS);
    } catch (err) {
      return `Error executing command: ${err.message || String(err)}`;
    } finally {
      try { await Deno.remove(scriptPath); } catch {}
    }
  },
  getConsentPreview: (args) => `$ ${args.command}`,
};
