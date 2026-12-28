// @ts-nocheck - Deno edge function
// ApplyPatch: multi-hunk, multi-file edits in OpenAI Codex's apply_patch
// format. The format and the context-matching order are ported from Codex
// (Apache-2.0); see apply_patch_core.ts. Unlike Codex, every hunk is checked
// against the current file contents before anything is written, so a patch
// either applies completely or leaves the workspace untouched.
import type { ToolDefinition } from "./types.ts";
import { safeJoin } from "./path_safety.ts";
import { dirname } from "node:path";
import { applyChunks, parsePatch } from "./apply_patch_core.ts";
import type { Hunk } from "./apply_patch_core.ts";

const DESCRIPTION = `Edit files with a patch. Use it for several changes in one file, or changes across several files, in one call. The patch is verified against the current files before anything is written: if any hunk does not match, nothing is changed and the error names the file and the lines that were not found.

Format:
*** Begin Patch
[one or more file sections]
*** End Patch

File sections:
*** Add File: <path>       create a file (overwrites one that exists); every following line starts with +
*** Delete File: <path>    delete a file; nothing follows
*** Update File: <path>    change a file in place; may be followed by *** Move to: <new path>

An Update section holds one or more hunks. Start each hunk with @@ (optionally "@@ <line>", e.g. a function or class signature that comes before the change, to say where it is). Then list lines prefixed with " " (unchanged context), "-" (remove) or "+" (add). Give about 3 lines of context above and below each change. Hunks for one file must be in file order. Add "*** End of File" after a hunk that must match at the end of the file.

Example:
*** Begin Patch
*** Add File: src/hello.ts
+export const hello = "hi";
*** Update File: src/app.ts
@@ function greet() {
-  console.log("Hi");
+  console.log("Hello, world!");
 }
*** Delete File: src/obsolete.ts
*** End Patch

Paths are relative to the project root. Context lines are matched exactly first, then ignoring trailing whitespace, then ignoring indentation, then treating typographic dashes and quotes as ASCII.`;

/** A failure while writing, after verification passed: files may have changed. */
class PatchWriteError extends Error {}

interface PlannedFile {
  /** Patch-relative path, for messages. */
  path: string;
  content: string | null; // null = delete
}

async function readExisting(fullPath: string): Promise<{ kind: "file"; text: string } | { kind: "dir" } | { kind: "missing" }> {
  try {
    const info = await Deno.stat(fullPath);
    if (info.isDirectory) return { kind: "dir" };
    return { kind: "file", text: await Deno.readTextFile(fullPath) };
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { kind: "missing" };
    throw e;
  }
}

/**
 * Apply `patchText` inside `workspacePath`. Returns Codex's summary
 * ("Success. Updated the following files:" then A/M/D lines). Throws without
 * writing anything when the patch is malformed, a path is unsafe, or any
 * hunk fails to match.
 */
export async function applyPatch(workspacePath: string, patchText: string): Promise<string> {
  const hunks: Hunk[] = parsePatch(patchText);
  if (hunks.length === 0) throw new Error("No files were modified.");

  // Resolve every path first: one unsafe path rejects the whole patch.
  const resolve = (p: string) => safeJoin(workspacePath, p);
  for (const hunk of hunks) {
    resolve(hunk.path);
    if (hunk.type === "update" && hunk.movePath !== undefined) resolve(hunk.movePath);
  }

  // Plan: compute every file's final contents in memory. Later hunks see the
  // results of earlier ones (an Add followed by an Update of the same file).
  const planned = new Map<string, PlannedFile>();
  const current = async (fullPath: string) => {
    const p = planned.get(fullPath);
    if (p) return p.content === null ? { kind: "missing" as const } : { kind: "file" as const, text: p.content };
    return await readExisting(fullPath);
  };
  const plan = (fullPath: string, path: string, content: string | null) => {
    planned.delete(fullPath); // re-insert so write order follows the patch
    planned.set(fullPath, { path, content });
  };

  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const hunk of hunks) {
    const fullPath = resolve(hunk.path);
    if (hunk.type === "add") {
      if ((await current(fullPath)).kind === "dir") {
        throw new Error(`Failed to write file ${hunk.path}: it is a directory`);
      }
      plan(fullPath, hunk.path, hunk.contents);
      added.push(hunk.path);
      continue;
    }
    const existing = await current(fullPath);
    if (hunk.type === "delete") {
      if (existing.kind === "dir") throw new Error(`Failed to delete file ${hunk.path}: it is a directory`);
      if (existing.kind === "missing") throw new Error(`Failed to delete file ${hunk.path}: file does not exist`);
      plan(fullPath, hunk.path, null);
      deleted.push(hunk.path);
      continue;
    }
    if (existing.kind === "dir") throw new Error(`Failed to read file to update ${hunk.path}: it is a directory`);
    if (existing.kind === "missing") throw new Error(`Failed to read file to update ${hunk.path}: file does not exist`);
    const newContents = applyChunks(existing.text, hunk.chunks, hunk.path);
    if (hunk.movePath !== undefined) {
      const destPath = resolve(hunk.movePath);
      if ((await current(destPath)).kind === "dir") {
        throw new Error(`Failed to write file ${hunk.movePath}: it is a directory`);
      }
      if (destPath !== fullPath) plan(fullPath, hunk.path, null);
      plan(destPath, hunk.movePath, newContents);
      modified.push(hunk.movePath);
    } else {
      plan(fullPath, hunk.path, newContents);
      modified.push(hunk.path);
    }
  }

  // Commit. Deletions go first so a file deleted and re-created as a
  // directory parent (delete a, add a/b) works.
  for (const [fullPath, file] of planned) {
    if (file.content !== null) continue;
    try {
      await Deno.remove(fullPath);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw new PatchWriteError(`Failed to delete file ${file.path}: ${e.message}`);
    }
  }
  for (const [fullPath, file] of planned) {
    if (file.content === null) continue;
    try {
      await Deno.mkdir(dirname(fullPath), { recursive: true });
      await Deno.writeTextFile(fullPath, file.content);
    } catch (e) {
      throw new PatchWriteError(`Failed to write file ${file.path}: ${e.message}`);
    }
  }

  return [
    "Success. Updated the following files:",
    ...added.map((p) => `A ${p}`),
    ...modified.map((p) => `M ${p}`),
    ...deleted.map((p) => `D ${p}`),
  ].join("\n");
}

function summarisePaths(patch: string): string {
  try {
    const parts: string[] = [];
    for (const hunk of parsePatch(patch)) {
      if (hunk.type === "add") parts.push(`add ${hunk.path}`);
      else if (hunk.type === "delete") parts.push(`delete ${hunk.path}`);
      else if (hunk.movePath !== undefined) parts.push(`update ${hunk.path} -> ${hunk.movePath}`);
      else parts.push(`update ${hunk.path}`);
    }
    return parts.join(", ") || "(no files)";
  } catch {
    return "(unparseable patch)";
  }
}

export const applyPatchTool: ToolDefinition<{ patch: string }> = {
  name: "ApplyPatch",
  description: DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      patch: {
        type: "string",
        description: "The full patch text, from '*** Begin Patch' to '*** End Patch'",
      },
    },
    required: ["patch"],
  },
  defaultConsent: "ask",
  modifiesState: true,

  getConsentPreview(args) {
    return `Apply patch: ${summarisePaths(args.patch)}`;
  },

  async execute(args, ctx) {
    try {
      return await applyPatch(ctx.workspacePath, args.patch);
    } catch (e) {
      if (e instanceof PatchWriteError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      if (message.includes("No files were modified")) throw e;
      throw new Error(`${message}\n\nNo files were modified.`);
    }
  },
};
