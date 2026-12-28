// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { duckdb, escapeSql } from "../duckdb.ts";

/** npm install stuck on a registry or a prompt must not hang the turn. */
export const ADD_DEPENDENCY_TIMEOUT_MS = 300_000;

export const addDependencyTool: ToolDefinition<{
  packages: string[];
  dev?: boolean;
}> = {
  name: "AddDependency",
  description:
    "Install npm packages in the workspace. Runs `npm install` with the specified packages.",
  parameters: {
    type: "object",
    properties: {
      packages: {
        type: "array",
        items: { type: "string" },
        description: "Package names to install (e.g. ['express', 'zod'])",
      },
      dev: {
        type: "boolean",
        description: "Install as dev dependencies (default: false)",
      },
    },
    required: ["packages"],
  },
  defaultConsent: "ask",
  modifiesState: true,

  getConsentPreview(args) {
    const flag = args.dev ? " --save-dev" : "";
    return `npm install${flag} ${args.packages.join(" ")}`;
  },

  async execute(args, ctx) {
    // Validate package names — only allow typical npm package names
    for (const pkg of args.packages) {
      if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[\d][\w.\-]*)?$/.test(pkg)) {
        throw new Error(`Invalid package name: "${pkg}"`);
      }
    }

    // Names are validated above (no whitespace), so the whitespace-split
    // run_command sees exactly one argument per package.
    const flag = args.dev ? " --save-dev" : "";
    const command = `npm install${flag} ${args.packages.join(" ")}`;
    const json = await duckdb(
      `SELECT * FROM trex_devx_run_command_timeout('${escapeSql(ctx.workspacePath)}', '${escapeSql(command)}', '${ADD_DEPENDENCY_TIMEOUT_MS}')`
    );
    const result = JSON.parse(json);

    if (result.timed_out) {
      throw new Error(`npm install timed out after ${ADD_DEPENDENCY_TIMEOUT_MS / 1000}s`);
    }
    if (!result.ok) {
      const detail = String(result.stderr || result.output || "").trim();
      throw new Error(`npm install failed: ${detail}`);
    }

    const message = String(result.stdout ?? result.output ?? "").trim();
    return `Installed: ${args.packages.join(", ")}\n${message}`.trim();
  },
};
