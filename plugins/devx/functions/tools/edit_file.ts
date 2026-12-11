// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { safeJoin } from "./path_safety.ts";
import { SourceFile } from "./apply_patch_core.ts";

// Fallback tiers tried, in order, when old_text is not found verbatim. They
// compare whole lines, the same way ApplyPatch locates context lines.
const FALLBACK_TIERS: ReadonlyArray<{ name: string; normalise: (s: string) => string }> = [
  { name: "ignoring trailing whitespace", normalise: (s) => s.trimEnd() },
  { name: "ignoring leading and trailing whitespace", normalise: (s) => s.trim() },
];

const DIFF_CONTEXT = 3;
const DIFF_MAX_BODY_LINES = 40;

function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function leadingWhitespace(s: string): string {
  return s.match(/^[ \t]*/)![0];
}

/** Every start index where `pattern` matches `lines` under `normalise`. */
function findAll(lines: string[], pattern: string[], normalise: (s: string) => string): number[] {
  const want = pattern.map(normalise);
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let p = 0; p < want.length; p++) {
      if (normalise(lines[i + p]) !== want[p]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  return hits;
}

/**
 * Line-based replacement for a whitespace-tolerant match. When the matched
 * block is indented differently from old_text, new_text is shifted by the
 * same amount, so a correctly-shaped edit written at the wrong indentation
 * lands at the file's indentation.
 */
function replaceLines(file: SourceFile, start: number, count: number, oldFirst: string, newText: string): string {
  const fileIndent = leadingWhitespace(file.lines[start].text);
  const oldIndent = leadingWhitespace(oldFirst);
  let newLines = newText === "" ? [] : splitLines(newText);
  if (fileIndent !== oldIndent) {
    newLines = newLines.map((l) => (l !== "" && l.startsWith(oldIndent) ? fileIndent + l.slice(oldIndent.length) : l));
  }
  const lastEnding = file.lines[start + count - 1].ending;
  const replacement = newLines.map((text, i) => ({
    text,
    ending: i === newLines.length - 1 ? lastEnding : file.preferredEnding,
  }));
  file.lines.splice(start, count, ...replacement);
  return file.toString();
}

/** A unified-diff hunk covering the one changed region between two texts. */
export function diffSnippet(before: string, after: string): string {
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix && suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix++;

  const start = Math.max(0, prefix - DIFF_CONTEXT);
  const aEnd = Math.min(a.length, a.length - suffix + DIFF_CONTEXT);
  const bEnd = Math.min(b.length, b.length - suffix + DIFF_CONTEXT);
  const range = (from: number, to: number) => {
    const n = to - from;
    return n === 1 ? `${from + 1}` : `${n === 0 ? from : from + 1},${n}`;
  };

  const body = [
    ...a.slice(start, prefix).map((l) => ` ${l}`),
    ...a.slice(prefix, a.length - suffix).map((l) => `-${l}`),
    ...b.slice(prefix, b.length - suffix).map((l) => `+${l}`),
    ...a.slice(a.length - suffix, aEnd).map((l) => ` ${l}`),
  ];
  const shown = body.length > DIFF_MAX_BODY_LINES
    ? [...body.slice(0, DIFF_MAX_BODY_LINES), `... (${body.length - DIFF_MAX_BODY_LINES} more lines)`]
    : body;
  return [`@@ -${range(start, aEnd)} +${range(start, bEnd)} @@`, ...shown].join("\n");
}

export const editFileTool: ToolDefinition<{
  path: string;
  old_text: string;
  new_text: string;
}> = {
  name: "Edit",
  description:
    "Replace one section of a file. old_text must match exactly one place in the file. If it is not found verbatim, a whole-line match ignoring trailing whitespace, then ignoring indentation, is tried (still required to be unique). Returns a diff of the change.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative path to the file" },
      old_text: {
        type: "string",
        description: "Exact text to find and replace (must be unique in the file)",
      },
      new_text: {
        type: "string",
        description: "Replacement text",
      },
    },
    required: ["path", "old_text", "new_text"],
  },
  defaultConsent: "ask",
  modifiesState: true,

  getConsentPreview(args) {
    const oldSnip = args.old_text.slice(0, 80);
    const newSnip = args.new_text.slice(0, 80);
    return `Edit ${args.path}: "${oldSnip}" → "${newSnip}"`;
  },

  async execute(args, ctx) {
    const fullPath = safeJoin(ctx.workspacePath, args.path);
    const content = await Deno.readTextFile(fullPath);

    let newContent: string | undefined;
    let note = "";

    const count = args.old_text === "" ? 0 : content.split(args.old_text).length - 1;
    if (count > 1) {
      throw new Error(
        `old_text found ${count} times in ${args.path} — must be unique. Provide more surrounding context.`,
      );
    }
    if (count === 1) {
      newContent = content.replace(args.old_text, () => args.new_text);
    } else {
      const pattern = splitLines(args.old_text);
      const file = SourceFile.parse(content);
      const lines = file.texts();
      if (pattern.some((l) => l.trim() !== "")) {
        for (const tier of FALLBACK_TIERS) {
          const hits = findAll(lines, pattern, tier.normalise);
          if (hits.length > 1) {
            throw new Error(
              `old_text not found verbatim in ${args.path}, and matched ${hits.length} locations in ${args.path} ${tier.name} (lines ${
                hits.map((h) => h + 1).join(", ")
              }) — must be unique. Provide more surrounding context.`,
            );
          }
          if (hits.length === 1) {
            newContent = replaceLines(file, hits[0], pattern.length, pattern[0], args.new_text);
            note = ` (old_text matched ${tier.name})`;
            break;
          }
        }
      }
      if (newContent === undefined) {
        throw new Error(
          `old_text not found in ${args.path} (also tried ignoring trailing whitespace and indentation). Read the file and copy the text exactly.`,
        );
      }
    }

    await Deno.writeTextFile(fullPath, newContent);
    return `Edited ${args.path}${note}:\n${diffSnippet(content, newContent)}`;
  },
};
