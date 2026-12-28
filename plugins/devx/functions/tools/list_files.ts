// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { safeJoin, EXCLUDED_DIRS } from "./path_safety.ts";
import { relative } from "node:path";

/**
 * Output budget for one listing. A recursive listing of a whole repo can run
 * to hundreds of KB, which the model then carries for the rest of the turn;
 * past this it gets the head of the listing plus a per-directory breakdown so
 * it can re-run on the part it actually needs.
 */
export const MAX_LISTING_CHARS = 20_000;

/** The walk stops here: past it the count is reported as a lower bound. */
export const MAX_SCAN_ENTRIES = 50_000;

/** How many directories the breakdown names (largest first). */
const MAX_BREAKDOWN_DIRS = 30;

export const listFilesTool: ToolDefinition<{
  path?: string;
  recursive?: boolean;
  include_hidden?: boolean;
}> = {
  name: "Glob",
  description:
    "List files and directories in the workspace. Excludes node_modules, .git, dist, etc. by default. " +
    `Output is capped at ${MAX_LISTING_CHARS} chars: list a specific subdirectory (path) rather than ` +
    "the whole workspace recursively, and use Grep/CodeSearch to find files by content.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Relative directory path (default: workspace root)",
      },
      recursive: {
        type: "boolean",
        description: "List files recursively (default: false)",
      },
      include_hidden: {
        type: "boolean",
        description: "Include hidden files/dirs starting with . (default: false)",
      },
    },
    required: [],
  },
  defaultConsent: "always",
  modifiesState: false,

  async execute(args, ctx) {
    const dirPath = args.path
      ? safeJoin(ctx.workspacePath, args.path)
      : ctx.workspacePath;
    const entries: string[] = [];
    const recursive = args.recursive ?? false;
    const includeHidden = args.include_hidden ?? false;
    let capped = false;

    async function walk(dir: string) {
      for await (const entry of Deno.readDir(dir)) {
        if (entries.length >= MAX_SCAN_ENTRIES) {
          capped = true;
          return;
        }
        if (!includeHidden && entry.name.startsWith(".")) continue;
        if (entry.isDirectory && EXCLUDED_DIRS.has(entry.name)) continue;

        const fullPath = `${dir}/${entry.name}`;
        const rel = relative(ctx.workspacePath, fullPath);
        entries.push(entry.isDirectory ? `${rel}/` : rel);

        if (recursive && entry.isDirectory) {
          await walk(fullPath);
        }
      }
    }

    await walk(dirPath);
    entries.sort();

    if (entries.length === 0) {
      return "Directory is empty.";
    }
    const full = entries.join("\n");
    if (!capped && full.length <= MAX_LISTING_CHARS) return full;
    return truncatedListing(entries, capped, relative(ctx.workspacePath, dirPath), recursive);
  },
};

/**
 * The head of an over-budget listing, plus how the entries split across the
 * listed directory's immediate subdirectories, so the next call can name one.
 */
function truncatedListing(entries: string[], capped: boolean, base: string, recursive: boolean): string {
  const total = capped ? `more than ${MAX_SCAN_ENTRIES}` : String(entries.length);
  const prefix = base ? `${base}/` : "";
  const counts = new Map<string, number>();
  for (const e of entries) {
    const rest = e.slice(prefix.length);
    const slash = rest.indexOf("/");
    // Only entries INSIDE a subdirectory count towards it; the directory's own
    // entry and plain files at this level do not.
    if (slash < 0 || slash === rest.length - 1) continue;
    const key = prefix + rest.slice(0, slash + 1);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_BREAKDOWN_DIRS)
    .map(([dir, n]) => `  ${dir} (${n})`);

  const head: string[] = [];
  let size = 0;
  for (const e of entries) {
    if (size + e.length + 1 > MAX_LISTING_CHARS / 2) break;
    head.push(e);
    size += e.length + 1;
  }

  const where = base ? `"${base}"` : "the workspace root";
  const lines = [
    `[listing truncated: ${total} entries under ${where}${recursive ? " (recursive)" : ""}; ` +
    `showing the first ${head.length}. Narrow it: pass a more specific path` +
    `${recursive ? " or drop recursive" : ""}, or use Grep/CodeSearch to find files by name or content.]`,
    ...head,
  ];
  if (breakdown.length > 0) {
    lines.push("", "[entries per subdirectory, largest first]", ...breakdown);
  }
  return lines.join("\n");
}
