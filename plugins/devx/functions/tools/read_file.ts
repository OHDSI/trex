// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { safeJoin } from "./path_safety.ts";

/** Lines returned when the caller gives no `limit`. */
export const DEFAULT_LIMIT = 2000;
/** A single line longer than this is cut, with a marker naming its real length. */
export const MAX_LINE_CHARS = 2000;
/**
 * A page stops early (at a line boundary) once its numbered body would pass
 * this many chars. It sits below the runtime's per-result cap (20,000 chars,
 * core/server/agents/service/toolset.ts wrapToolWithCap) so a page is never
 * middle-truncated there — that would silently drop lines while the paging
 * notice still pointed past them.
 */
export const MAX_PAGE_CHARS = 16_000;

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const i = Math.floor(n);
  return i >= 1 ? i : undefined;
}

function capLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `${line.slice(0, MAX_LINE_CHARS)} … [line truncated, ${line.length} chars total]`;
}

export const readFileTool: ToolDefinition<{
  path: string;
  offset?: number;
  limit?: number;
  start_line?: number;
  end_line?: number;
}> = {
  name: "Read",
  description:
    "Read a file in the workspace. Output is line-numbered as `<line>\\t<text>`; the number and tab are not part of the file. " +
    `Returns up to ${DEFAULT_LIMIT} lines starting at \`offset\` (1-based, default 1); pass \`limit\` to change the line count. ` +
    `Lines longer than ${MAX_LINE_CHARS} chars are cut with a marker. ` +
    "When the file continues past the returned lines, the output ends with `[showing lines a–b of N; call Read again with offset=b+1 to continue]`.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to the file" },
      offset: {
        type: "number",
        description: "1-based line number to start reading from (default 1)",
      },
      limit: {
        type: "number",
        description: `Maximum number of lines to return (default ${DEFAULT_LIMIT})`,
      },
      start_line: {
        type: "number",
        description: "Deprecated: use offset. First line to include (1-indexed, inclusive)",
      },
      end_line: {
        type: "number",
        description: "Deprecated: use limit. Last line to include (1-indexed, inclusive)",
      },
    },
    required: ["path"],
  },
  defaultConsent: "always",
  modifiesState: false,

  async execute(args, ctx) {
    const fullPath = safeJoin(ctx.workspacePath, args.path);
    const content = await Deno.readTextFile(fullPath);

    if (content.length === 0) return `[${args.path} is empty (0 lines)]`;

    const lines = content.split("\n");
    // A trailing newline terminates the last line; it does not start a new one.
    if (lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;

    // offset/limit win; start_line/end_line (the old inclusive range) map onto them.
    const offset = positiveInt(args.offset) ?? positiveInt(args.start_line) ?? 1;
    const endLine = positiveInt(args.end_line);
    const limit = positiveInt(args.limit) ??
      (endLine !== undefined ? Math.max(1, endLine - offset + 1) : DEFAULT_LIMIT);

    if (offset > total) {
      return `[offset ${offset} is beyond the end of the file; ${args.path} has ${total} lines]`;
    }

    const last = Math.min(total, offset + limit - 1);
    const out: string[] = [];
    let size = 0;
    let shown = offset - 1;
    for (let n = offset; n <= last; n++) {
      const row = `${n}\t${capLine(lines[n - 1])}`;
      // Always return at least one line so paging always makes progress.
      if (out.length > 0 && size + row.length + 1 > MAX_PAGE_CHARS) break;
      out.push(row);
      size += row.length + 1;
      shown = n;
    }

    if (offset > 1 || shown < total) {
      out.push(
        shown < total
          ? `[showing lines ${offset}–${shown} of ${total}; call Read again with offset=${shown + 1} to continue]`
          : `[showing lines ${offset}–${shown} of ${total}]`,
      );
    }
    return out.join("\n");
  },
};
