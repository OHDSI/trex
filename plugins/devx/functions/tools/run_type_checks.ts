// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { duckdb, escapeSql } from "../duckdb.ts";

/** A wedged tsc (or an npx prompt waiting on stdin) must not hang the turn. */
export const TYPECHECK_TIMEOUT_MS = 300_000;

export const runTypeChecksTool: ToolDefinition<Record<string, never>> = {
  name: "TypeCheck",
  description:
    "Run TypeScript type checking (npx tsc --noEmit) in the workspace and return any errors.",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
  defaultConsent: "always",
  modifiesState: false,

  async execute(_args, ctx) {
    const json = await duckdb(
      `SELECT * FROM trex_devx_run_command_timeout('${escapeSql(ctx.workspacePath)}', 'npx tsc --noEmit --pretty false', '${TYPECHECK_TIMEOUT_MS}')`
    );
    const result = JSON.parse(json);
    const output = String(result.output ?? "").trim();
    if (result.timed_out) {
      return `Type check timed out after ${TYPECHECK_TIMEOUT_MS / 1000}s` + (output ? `\n${output}` : "");
    }
    if (result.ok) return "No type errors found.";
    return output || `Type check failed (exit code ${result.exit_code ?? "unknown"}) with no output.`;
  },
};
