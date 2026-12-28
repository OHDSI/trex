// deno test --no-check --allow-all --node-modules-dir=none functions/tools/apply_patch.test.ts
//
// Cases ported from OpenAI Codex's apply-patch crate (Apache-2.0):
// codex-rs/apply-patch/src/{parser.rs,seek_sequence.rs,lib.rs,file_update_tests.rs}
// and the end-to-end fixtures in codex-rs/apply-patch/tests/fixtures/scenarios.
// One deliberate divergence: Codex's scenario 015 asserts that a failure
// after a successful hunk LEAVES the earlier change on disk. Here every hunk
// is verified before anything is written, so that case asserts the opposite.
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "jsr:@std/assert";
import { join } from "node:path";
import { parsePatch, seekSequence } from "./apply_patch_core.ts";
import { applyPatch, applyPatchTool } from "./apply_patch.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function wrap(body: string): string {
  return `*** Begin Patch\n${body}\n*** End Patch`;
}

type Tree = Record<string, string>;

async function makeTree(files: Tree): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "devx-apply-patch-test-" });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await Deno.mkdir(join(full, ".."), { recursive: true });
    await Deno.writeTextFile(full, content);
  }
  return dir;
}

async function readTree(dir: string, prefix = ""): Promise<Tree> {
  const out: Tree = {};
  for await (const entry of Deno.readDir(join(dir, prefix))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory) Object.assign(out, await readTree(dir, rel));
    else out[rel] = await Deno.readTextFile(join(dir, rel));
  }
  return out;
}

async function scenario(input: Tree, patch: string, expected: Tree): Promise<string> {
  const dir = await makeTree(input);
  try {
    const result = await applyPatch(dir, patch);
    assertEquals(await readTree(dir), expected);
    return result;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function failingScenario(input: Tree, patch: string, errorIncludes: string): Promise<void> {
  const dir = await makeTree(input);
  try {
    const err = await assertRejects(() => applyPatch(dir, patch));
    assertStringIncludes((err as Error).message, errorIncludes);
    // Nothing may change on any failure.
    assertEquals(await readTree(dir), input);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// parser (parser.rs / streaming_parser.rs)
// ---------------------------------------------------------------------------

Deno.test("parser: rejects a patch without the begin marker", () => {
  assertThrows(() => parsePatch("bad"), Error, "The first line of the patch must be '*** Begin Patch'");
});

Deno.test("parser: rejects a patch without the end marker", () => {
  assertThrows(() => parsePatch("*** Begin Patch\nbad"), Error, "The last line of the patch must be '*** End Patch'");
});

Deno.test("parser: tolerates whitespace around the envelope markers", () => {
  assertEquals(parsePatch("*** Begin Patch \n*** Add File: foo\n+hi\n *** End Patch"), [
    { type: "add", path: "foo", contents: "hi\n" },
  ]);
});

Deno.test("parser: an update hunk with no chunks is an error", () => {
  assertThrows(
    () => parsePatch("*** Begin Patch\n*** Update File: test.py\n*** End Patch"),
    Error,
    "Update file hunk for path 'test.py' is empty",
  );
});

Deno.test("parser: an empty envelope parses to no hunks", () => {
  assertEquals(parsePatch("*** Begin Patch\n*** End Patch"), []);
});

Deno.test("parser: add, delete and update-with-move in one patch", () => {
  const hunks = parsePatch(wrap(
    [
      "*** Add File: path/add.py",
      "+abc",
      "+def",
      "*** Delete File: path/delete.py",
      "*** Update File: path/update.py",
      "*** Move to: path/update2.py",
      "@@ def f():",
      "-    pass",
      "+    return 123",
    ].join("\n"),
  ));
  assertEquals(hunks, [
    { type: "add", path: "path/add.py", contents: "abc\ndef\n" },
    { type: "delete", path: "path/delete.py" },
    {
      type: "update",
      path: "path/update.py",
      movePath: "path/update2.py",
      chunks: [{
        changeContext: "def f():",
        oldLines: ["    pass"],
        newLines: ["    return 123"],
        contextLineIndices: [],
        isEndOfFile: false,
      }],
    },
  ]);
});

Deno.test("parser: update hunk followed by another hunk", () => {
  const hunks = parsePatch(wrap("*** Update File: file.py\n@@\n+line\n*** Add File: other.py\n+content"));
  assertEquals(hunks, [
    {
      type: "update",
      path: "file.py",
      movePath: undefined,
      chunks: [{ changeContext: undefined, oldLines: [], newLines: ["line"], contextLineIndices: [], isEndOfFile: false }],
    },
    { type: "add", path: "other.py", contents: "content\n" },
  ]);
});

Deno.test("parser: first chunk may omit the @@ header", () => {
  const hunks = parsePatch(wrap("*** Update File: file2.py\n import foo\n+bar"));
  assertEquals(hunks, [{
    type: "update",
    path: "file2.py",
    movePath: undefined,
    chunks: [{
      changeContext: undefined,
      oldLines: ["import foo"],
      newLines: ["import foo", "bar"],
      contextLineIndices: [[0, 0]],
      isEndOfFile: false,
    }],
  }]);
});

Deno.test("parser: keeps the End of File marker", () => {
  const hunks = parsePatch("*** Begin Patch\n*** Update File: file.txt\n@@\n+quux\n*** End of File\n\n*** End Patch");
  assertEquals(hunks, [{
    type: "update",
    path: "file.txt",
    movePath: undefined,
    chunks: [{ changeContext: undefined, oldLines: [], newLines: ["quux"], contextLineIndices: [], isEndOfFile: true }],
  }]);
});

Deno.test("parser: lenient mode strips a heredoc wrapper", () => {
  const body = "*** Begin Patch\n*** Update File: file2.py\n import foo\n+bar\n*** End Patch";
  const expected = parsePatch(body);
  assertEquals(parsePatch(`<<EOF\n${body}\nEOF\n`), expected);
  assertEquals(parsePatch(`<<'EOF'\n${body}\nEOF\n`), expected);
  assertEquals(parsePatch(`<<"EOF"\n${body}\nEOF\n`), expected);
  assertThrows(() => parsePatch(`<<"EOF'\n${body}\nEOF\n`), Error, "must be '*** Begin Patch'");
  assertThrows(
    () => parsePatch("<<EOF\n*** Begin Patch\n*** Update File: file2.py\nEOF\n"),
    Error,
    "The last line of the patch must be '*** End Patch'",
  );
});

Deno.test("parser: rejects an unknown hunk header", () => {
  assertThrows(
    () => parsePatch(wrap("*** Frobnicate File: foo")),
    Error,
    "'*** Frobnicate File: foo' is not a valid hunk header",
  );
});

Deno.test("parser: rejects an update line with no diff prefix", () => {
  assertThrows(
    () => parsePatch(wrap("*** Update File: a.txt\n@@\n-x\n+y\nbogus")),
    Error,
    "Expected update hunk to start with a @@ context marker, got: 'bogus'",
  );
});

Deno.test("parser: tolerates CRLF line endings in the patch text", () => {
  assertEquals(parsePatch("*** Begin Patch\r\n*** Add File: a\r\n+x\r\n*** End Patch\r\n"), [
    { type: "add", path: "a", contents: "x\n" },
  ]);
});

// ---------------------------------------------------------------------------
// seekSequence (seek_sequence.rs)
// ---------------------------------------------------------------------------

Deno.test("seek: exact match", () => {
  assertEquals(seekSequence(["foo", "bar", "baz"], ["bar", "baz"], 0, false), 1);
});

Deno.test("seek: ignores trailing whitespace", () => {
  assertEquals(seekSequence(["foo   ", "bar\t\t"], ["foo", "bar"], 0, false), 0);
});

Deno.test("seek: ignores leading and trailing whitespace", () => {
  assertEquals(seekSequence(["    foo   ", "   bar\t"], ["foo", "bar"], 0, false), 0);
});

Deno.test("seek: normalises unicode punctuation", () => {
  assertEquals(seekSequence(["a – b “q” ‘s’ x"], [`a - b "q" 's' x`], 0, false), 0);
});

Deno.test("seek: earlier tiers win over later ones", () => {
  // Line 0 only matches after trimming; line 1 matches exactly.
  assertEquals(seekSequence(["  foo", "foo"], ["foo"], 0, false), 1);
});

Deno.test("seek: pattern longer than input returns undefined", () => {
  assertEquals(seekSequence(["just one line"], ["too", "many", "lines"], 0, false), undefined);
});

Deno.test("seek: empty pattern matches at start", () => {
  assertEquals(seekSequence(["a"], [], 0, false), 0);
});

Deno.test("seek: eof anchors at the end of the file", () => {
  assertEquals(seekSequence(["x", "y", "x", "y"], ["x", "y"], 0, true), 2);
  assertEquals(seekSequence(["x", "y", "x", "y"], ["x", "y"], 0, false), 0);
});

// ---------------------------------------------------------------------------
// end-to-end scenarios (tests/fixtures/scenarios)
// ---------------------------------------------------------------------------

Deno.test("scenario 001: add file", async () => {
  const out = await scenario({}, wrap("*** Add File: bar.md\n+This is a new file"), {
    "bar.md": "This is a new file\n",
  });
  assertEquals(out, "Success. Updated the following files:\nA bar.md");
});

Deno.test("scenario 002: multiple operations", async () => {
  const out = await scenario(
    { "modify.txt": "line1\nline2\n", "delete.txt": "obsolete\n" },
    wrap("*** Add File: nested/new.txt\n+created\n*** Delete File: delete.txt\n*** Update File: modify.txt\n@@\n-line2\n+changed"),
    { "modify.txt": "line1\nchanged\n", "nested/new.txt": "created\n" },
  );
  assertEquals(out, "Success. Updated the following files:\nA nested/new.txt\nM modify.txt\nD delete.txt");
});

Deno.test("scenario 003: multiple chunks", async () => {
  await scenario(
    { "multi.txt": "line1\nline2\nline3\nline4\n" },
    wrap("*** Update File: multi.txt\n@@\n-line2\n+changed2\n@@\n-line4\n+changed4"),
    { "multi.txt": "line1\nchanged2\nline3\nchanged4\n" },
  );
});

Deno.test("scenario 004: move to a new directory", async () => {
  const out = await scenario(
    { "old/name.txt": "old content\n", "old/other.txt": "unrelated file\n" },
    wrap("*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old content\n+new content"),
    { "old/other.txt": "unrelated file\n", "renamed/dir/name.txt": "new content\n" },
  );
  assertEquals(out, "Success. Updated the following files:\nM renamed/dir/name.txt");
});

Deno.test("scenario 005: rejects an empty patch", async () => {
  await failingScenario({ "foo.txt": "stable\n" }, "*** Begin Patch\n*** End Patch", "No files were modified");
});

Deno.test("scenario 006: rejects missing context and names the file", async () => {
  await failingScenario(
    { "modify.txt": "line1\nline2\n" },
    wrap("*** Update File: modify.txt\n@@\n-missing\n+changed"),
    "Failed to find expected lines in modify.txt:\nmissing",
  );
});

Deno.test("scenario 007: rejects deleting a missing file", async () => {
  await failingScenario({ "foo.txt": "stable\n" }, wrap("*** Delete File: missing.txt"), "Failed to delete file missing.txt");
});

Deno.test("scenario 008: rejects an empty update hunk", async () => {
  await failingScenario({ "foo.txt": "stable\n" }, wrap("*** Update File: foo.txt"), "Update file hunk for path 'foo.txt' is empty");
});

Deno.test("scenario 009: update requires an existing file", async () => {
  await failingScenario(
    { "foo.txt": "stable\n" },
    wrap("*** Update File: missing.txt\n@@\n-old\n+new"),
    "Failed to read file to update missing.txt",
  );
});

Deno.test("scenario 010: move overwrites an existing destination", async () => {
  await scenario(
    { "old/name.txt": "from\n", "old/other.txt": "unrelated file\n", "renamed/dir/name.txt": "existing\n" },
    wrap("*** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-from\n+new"),
    { "old/other.txt": "unrelated file\n", "renamed/dir/name.txt": "new\n" },
  );
});

Deno.test("scenario 011: add overwrites an existing file", async () => {
  await scenario({ "duplicate.txt": "old content\n" }, wrap("*** Add File: duplicate.txt\n+new content"), {
    "duplicate.txt": "new content\n",
  });
});

Deno.test("scenario 012: deleting a directory fails", async () => {
  await failingScenario({ "dir/foo.txt": "stable\n" }, wrap("*** Delete File: dir"), "Failed to delete file dir");
});

Deno.test("scenario 013: rejects an invalid hunk header", async () => {
  await failingScenario({ "foo.txt": "stable\n" }, wrap("*** Frobnicate File: foo"), "is not a valid hunk header");
});

Deno.test("scenario 014: update appends a trailing newline", async () => {
  await scenario(
    { "no_newline.txt": "no newline at end" },
    wrap("*** Update File: no_newline.txt\n@@\n-no newline at end\n+first line\n+second line"),
    { "no_newline.txt": "first line\nsecond line\n" },
  );
});

// Divergence from Codex (which leaves created.txt behind): verification runs
// before any write, so a failing hunk leaves the workspace untouched.
Deno.test("scenario 015 (diverges): a failing hunk after a valid one writes nothing", async () => {
  await failingScenario(
    {},
    wrap("*** Add File: created.txt\n+hello\n*** Update File: missing.txt\n@@\n-old\n+new"),
    "Failed to read file to update missing.txt",
  );
});

Deno.test("failure in a later file leaves earlier files untouched", async () => {
  await failingScenario(
    { "a.txt": "one\n", "b.txt": "two\n", "c.txt": "three\n" },
    wrap(
      "*** Update File: a.txt\n@@\n-one\n+ONE\n*** Delete File: c.txt\n*** Update File: b.txt\n@@\n-nope\n+NOPE",
    ),
    "Failed to find expected lines in b.txt:\nnope",
  );
});

Deno.test("scenario 016: a pure-addition chunk appends to the file", async () => {
  await scenario(
    { "input.txt": "line1\nline2\n" },
    wrap("*** Update File: input.txt\n@@\n+added line 1\n+added line 2"),
    { "input.txt": "line1\nline2\nadded line 1\nadded line 2\n" },
  );
});

Deno.test("scenario 017: whitespace-padded hunk header", async () => {
  await scenario({ "foo.txt": "old\n" }, "*** Begin Patch\n  *** Update File: foo.txt\n@@\n-old\n+new\n*** End Patch", {
    "foo.txt": "new\n",
  });
});

Deno.test("scenario 018: whitespace-padded patch markers", async () => {
  await scenario({ "file.txt": "one\n" }, " *** Begin Patch\n*** Update File: file.txt\n@@\n-one\n+two\n*** End Patch ", {
    "file.txt": "two\n",
  });
});

Deno.test("scenario 019: unicode content", async () => {
  await scenario(
    { "foo.txt": "line1\nnaïve café\nline3\n" },
    wrap("*** Update File: foo.txt\n@@\n line1\n-naïve café\n+naïve café ✅"),
    { "foo.txt": "line1\nnaïve café ✅\nline3\n" },
  );
});

Deno.test("scenario 020: whitespace-padded marker lines", async () => {
  await scenario({ "file.txt": "one\n" }, "*** Begin Patch \n*** Update File: file.txt\n@@\n-one\n+two\n *** End Patch", {
    "file.txt": "two\n",
  });
});

Deno.test("scenario 020: delete file", async () => {
  const out = await scenario({ "obsolete.txt": "obsolete\n", "keep.txt": "keep\n" }, wrap("*** Delete File: obsolete.txt"), {
    "keep.txt": "keep\n",
  });
  assertEquals(out, "Success. Updated the following files:\nD obsolete.txt");
});

Deno.test("scenario 021: deletion-only update", async () => {
  await scenario(
    { "lines.txt": "line1\nline2\nline3\n" },
    wrap("*** Update File: lines.txt\n@@\n line1\n-line2\n line3"),
    { "lines.txt": "line1\nline3\n" },
  );
});

Deno.test("scenario 022: End of File marker", async () => {
  await scenario(
    { "tail.txt": "first\nsecond\n" },
    wrap("*** Update File: tail.txt\n@@\n first\n-second\n+second updated\n*** End of File"),
    { "tail.txt": "first\nsecond updated\n" },
  );
});

Deno.test("scenario 023: preserves CRLF line endings", async () => {
  await scenario(
    { "lines.txt": "one\r\ntwo\r\nthree\r\n" },
    wrap("*** Update File: lines.txt\n@@\n-one\n+ONE\n two\n+between\n three"),
    { "lines.txt": "ONE\r\ntwo\r\nbetween\r\nthree\r\n" },
  );
});

Deno.test("scenario 024: preserves mixed line endings", async () => {
  await scenario(
    { "lines.txt": "one\r\ntwo\rthree\nfour\r\n" },
    wrap("*** Update File: lines.txt\n@@\n one\n two\n-three\n+THREE\n four"),
    { "lines.txt": "one\r\ntwo\rTHREE\r\nfour\r\n" },
  );
});

// ---------------------------------------------------------------------------
// lib.rs / file_update_tests.rs cases
// ---------------------------------------------------------------------------

Deno.test("multiple update chunks with context apply to one file", async () => {
  await scenario(
    { "multi.txt": "foo\nbar\nbaz\nqux\n" },
    wrap("*** Update File: multi.txt\n@@\n foo\n-bar\n+BAR\n@@\n baz\n-qux\n+QUX"),
    { "multi.txt": "foo\nBAR\nbaz\nQUX\n" },
  );
});

Deno.test("interleaved changes with an EOF append", async () => {
  const out = await scenario(
    { "interleaved.txt": "a\nb\nc\nd\ne\nf\n" },
    wrap("*** Update File: interleaved.txt\n@@\n a\n-b\n+B\n@@\n c\n d\n-e\n+E\n@@\n f\n+g\n*** End of File"),
    { "interleaved.txt": "a\nB\nc\nd\nE\nf\ng\n" },
  );
  assertEquals(out, "Success. Updated the following files:\nM interleaved.txt");
});

Deno.test("insert at EOF with an End of File chunk", async () => {
  await scenario(
    { "insert.txt": "foo\nbar\nbaz\n" },
    wrap("*** Update File: insert.txt\n@@\n+quux\n*** End of File"),
    { "insert.txt": "foo\nbar\nbaz\nquux\n" },
  );
});

Deno.test("End of File anchors to the last occurrence of repeated lines", async () => {
  await scenario(
    { "rep.txt": "x\ny\nmid\nx\ny\n" },
    wrap("*** Update File: rep.txt\n@@\n x\n-y\n+Y\n*** End of File"),
    { "rep.txt": "x\ny\nmid\nx\nY\n" },
  );
});

Deno.test("pure addition chunk followed by a removal", async () => {
  await scenario(
    { "panic.txt": "line1\nline2\nline3\n" },
    wrap("*** Update File: panic.txt\n@@\n+after-context\n+second-line\n@@\n line1\n-line2\n-line3\n+line2-replacement"),
    { "panic.txt": "line1\nline2-replacement\nafter-context\nsecond-line\n" },
  );
});

Deno.test("@@ context header narrows the match to after that line", async () => {
  await scenario(
    { "f.py": "def a():\n    return 1\n\ndef b():\n    return 1\n" },
    wrap("*** Update File: f.py\n@@ def b():\n-    return 1\n+    return 2"),
    { "f.py": "def a():\n    return 1\n\ndef b():\n    return 2\n" },
  );
});

Deno.test("missing @@ context line fails with a precise error", async () => {
  await failingScenario(
    { "f.py": "def a():\n    pass\n" },
    wrap("*** Update File: f.py\n@@ def zzz():\n-    pass\n+    return 2"),
    "Failed to find context 'def zzz():' in f.py",
  );
});

Deno.test("fuzzy tiers: trailing whitespace, indentation, unicode punctuation", async () => {
  await scenario(
    { "t.txt": "alpha   \n    beta\nimport asyncio  # local import – avoids top‑level dep\n" },
    wrap(
      [
        "*** Update File: t.txt",
        "@@",
        "-alpha",
        "+ALPHA",
        "@@",
        "-beta",
        "+    BETA",
        "@@",
        "-import asyncio  # local import - avoids top-level dep",
        "+import asyncio  # HELLO",
      ].join("\n"),
    ),
    { "t.txt": "ALPHA\n    BETA\nimport asyncio  # HELLO\n" },
  );
});

Deno.test("multiple files in one patch, including add then update of the same file", async () => {
  const out = await scenario(
    { "a.txt": "a\n", "b.txt": "b\n" },
    wrap("*** Add File: c.txt\n+c\n*** Update File: c.txt\n@@\n-c\n+C\n*** Update File: a.txt\n@@\n-a\n+A\n*** Update File: b.txt\n@@\n-b\n+B"),
    { "a.txt": "A\n", "b.txt": "B\n", "c.txt": "C\n" },
  );
  assertEquals(out, "Success. Updated the following files:\nA c.txt\nM c.txt\nM a.txt\nM b.txt");
});

Deno.test("a heredoc-wrapped patch applies", async () => {
  await scenario({ "a.txt": "x\n" }, `<<'EOF'\n${wrap("*** Update File: a.txt\n@@\n-x\n+y")}\nEOF\n`, { "a.txt": "y\n" });
});

// ---------------------------------------------------------------------------
// path safety
// ---------------------------------------------------------------------------

Deno.test("path safety: rejects traversal, absolute paths and .git, writing nothing", async () => {
  for (
    const patch of [
      wrap("*** Add File: ../escape.txt\n+x"),
      wrap("*** Add File: /etc/evil\n+x"),
      wrap("*** Add File: .git/hooks/pre-commit\n+x"),
      wrap("*** Update File: a.txt\n*** Move to: ../out.txt\n@@\n-a\n+b"),
      wrap("*** Add File: ok.txt\n+x\n*** Delete File: ../../etc/passwd"),
    ]
  ) {
    const dir = await makeTree({ "a.txt": "a\n" });
    try {
      await assertRejects(() => applyPatch(dir, patch));
      assertEquals(await readTree(dir), { "a.txt": "a\n" });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

// ---------------------------------------------------------------------------
// tool definition
// ---------------------------------------------------------------------------

Deno.test("tool: shape and consent", () => {
  assertEquals(applyPatchTool.name, "ApplyPatch");
  assertEquals(applyPatchTool.defaultConsent, "ask");
  assertEquals(applyPatchTool.modifiesState, true);
  assertEquals(applyPatchTool.parameters.required, ["patch"]);
  assertStringIncludes(applyPatchTool.description, "*** Begin Patch");
});

Deno.test("tool: consent preview lists the files", () => {
  const preview = applyPatchTool.getConsentPreview!({
    patch: wrap("*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-x\n+y\n*** Delete File: d.txt"),
  });
  assertStringIncludes(preview, "a.txt");
  assertStringIncludes(preview, "b.txt");
  assertStringIncludes(preview, "c.txt");
  assertStringIncludes(preview, "d.txt");
});

Deno.test("tool: execute applies under ctx.workspacePath", async () => {
  const dir = await makeTree({ "a.txt": "x\n" });
  try {
    const out = await applyPatchTool.execute(
      { patch: wrap("*** Update File: a.txt\n@@\n-x\n+y") },
      { workspacePath: dir } as never,
    );
    assertEquals(out, "Success. Updated the following files:\nM a.txt");
    assertEquals(await Deno.readTextFile(join(dir, "a.txt")), "y\n");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("tool: failure message says nothing was written", async () => {
  const dir = await makeTree({ "a.txt": "x\n" });
  try {
    const err = await assertRejects(() =>
      applyPatchTool.execute({ patch: wrap("*** Update File: a.txt\n@@\n-zzz\n+y") }, { workspacePath: dir } as never)
    );
    assert((err as Error).message.startsWith("Failed to find expected lines in a.txt:\nzzz"));
    assertStringIncludes((err as Error).message, "No files were modified");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
