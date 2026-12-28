// deno test --no-check --allow-all --node-modules-dir=none functions/tools/edit_file.test.ts
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";
import { join } from "node:path";
import { editFileTool } from "./edit_file.ts";

async function withFile(
  content: string,
  fn: (dir: string, read: () => Promise<string>) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "devx-edit-file-test-" });
  const path = join(dir, "f.ts");
  await Deno.writeTextFile(path, content);
  try {
    await fn(dir, () => Deno.readTextFile(path));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function edit(dir: string, old_text: string, new_text: string): Promise<string> {
  return editFileTool.execute({ path: "f.ts", old_text, new_text }, { workspacePath: dir } as never);
}

Deno.test("exact unique match is replaced", async () => {
  await withFile("a\nb\nc\n", async (dir, read) => {
    await edit(dir, "b", "B");
    assertEquals(await read(), "a\nB\nc\n");
  });
});

Deno.test("exact match that appears twice is rejected and nothing is written", async () => {
  await withFile("x\nx\n", async (dir, read) => {
    const err = await assertRejects(() => edit(dir, "x", "y"));
    assertStringIncludes((err as Error).message, "found 2 times in f.ts");
    assertEquals(await read(), "x\nx\n");
  });
});

Deno.test("falls back to ignoring trailing whitespace", async () => {
  await withFile("const a = 1;   \nconst b = 2;\t\nconst c = 3;\n", async (dir, read) => {
    await edit(dir, "const a = 1;\nconst b = 2;", "const a = 10;\nconst b = 20;");
    assertEquals(await read(), "const a = 10;\nconst b = 20;\nconst c = 3;\n");
  });
});

Deno.test("falls back to ignoring indentation and re-indents the replacement", async () => {
  await withFile("function f() {\n    if (x) {\n        go();\n    }\n}\n", async (dir, read) => {
    await edit(dir, "if (x) {\n    go();\n}", "if (y) {\n    stop();\n}");
    assertEquals(await read(), "function f() {\n    if (y) {\n        stop();\n    }\n}\n");
  });
});

Deno.test("a fuzzy match must still be unique", async () => {
  await withFile("  foo\n  bar\n    foo\n    bar\n", async (dir, read) => {
    const err = await assertRejects(() => edit(dir, "foo\nbar", "X"));
    assertStringIncludes((err as Error).message, "matched 2 locations in f.ts");
    assertStringIncludes((err as Error).message, "ignoring leading and trailing whitespace");
    assertEquals(await read(), "  foo\n  bar\n    foo\n    bar\n");
  });
});

Deno.test("an earlier tier's unique match wins over a later tier's ambiguity", async () => {
  // Ignoring trailing whitespace finds exactly one block; trimming would find two.
  await withFile("foo \nbar\n  foo\n  bar\n", async (dir, read) => {
    await edit(dir, "foo\nbar", "FOO\nBAR");
    assertEquals(await read(), "FOO\nBAR\n  foo\n  bar\n");
  });
});

Deno.test("CRLF files match LF old_text and keep CRLF", async () => {
  await withFile("one\r\ntwo\r\nthree\r\n", async (dir, read) => {
    await edit(dir, "one\ntwo", "ONE\nTWO\nextra");
    assertEquals(await read(), "ONE\r\nTWO\r\nextra\r\nthree\r\n");
  });
});

Deno.test("not found anywhere is a precise error", async () => {
  await withFile("a\n", async (dir, read) => {
    const err = await assertRejects(() => edit(dir, "zzz", "y"));
    assertStringIncludes((err as Error).message, "old_text not found in f.ts");
    assertEquals(await read(), "a\n");
  });
});

Deno.test("result is a unified-diff snippet with context", async () => {
  await withFile("l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n", async (dir) => {
    const out = await edit(dir, "l5", "L5\nL5b");
    assertEquals(
      out,
      [
        "Edited f.ts:",
        "@@ -2,7 +2,8 @@",
        " l2",
        " l3",
        " l4",
        "-l5",
        "+L5",
        "+L5b",
        " l6",
        " l7",
        " l8",
      ].join("\n"),
    );
  });
});

Deno.test("result notes a whitespace-tolerant match", async () => {
  await withFile("a  \nb\n", async (dir) => {
    const out = await edit(dir, "a\nb", "A\nB");
    assertStringIncludes(out, "ignoring trailing whitespace");
    assertStringIncludes(out, "-a  \n-b\n+A\n+B");
  });
});

Deno.test("a large change truncates the snippet", async () => {
  const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") + "\n";
  await withFile(big, async (dir) => {
    const out = await edit(dir, big, "replaced\n");
    assert(out.split("\n").length < 80, "snippet should be capped");
    assertStringIncludes(out, "more lines");
  });
});
