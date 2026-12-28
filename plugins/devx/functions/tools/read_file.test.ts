// cd plugins/devx && deno test --no-check --allow-all --node-modules-dir=none functions/tools/read_file.test.ts
import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert";
import { MAX_LINE_CHARS, MAX_PAGE_CHARS, readFileTool } from "./read_file.ts";

async function withFile(content: string, fn: (ctx: { workspacePath: string }, path: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "read_file_test_" });
  try {
    await Deno.writeTextFile(`${dir}/f.txt`, content);
    await fn({ workspacePath: dir }, "f.txt");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const read = (args: Record<string, unknown>, ctx: { workspacePath: string }) =>
  readFileTool.execute(args as never, ctx as never) as Promise<string>;

// Numbered body lines only (drops the trailing paging notice, if any).
function bodyLines(out: string): string[] {
  return out.split("\n").filter((l) => /^\d+\t/.test(l));
}

Deno.test("Read numbers every line, whole small file, no paging notice", async () => {
  await withFile("alpha\nbeta\ngamma\n", async (ctx, path) => {
    const out = await read({ path }, ctx);
    assertEquals(out, "1\talpha\n2\tbeta\n3\tgamma");
  });
});

Deno.test("Read pages a 5,000-line file and the pages round-trip to the original", async () => {
  // Short lines so a full 2,000-line page stays under MAX_PAGE_CHARS.
  const lines = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(97 + (i % 26)));
  await withFile(lines.join("\n") + "\n", async (ctx, path) => {
    const first = await read({ path }, ctx);
    assertEquals(bodyLines(first).length, 2000, "default limit is 2,000 lines");
    assertStringIncludes(first, "[showing lines 1–2000 of 5000; call Read again with offset=2001 to continue]");

    const collected: string[] = [];
    let offset = 1;
    for (let guard = 0; guard < 10; guard++) {
      const out = await read({ path, offset }, ctx);
      for (const l of bodyLines(out)) {
        const [n, text] = l.split("\t");
        assertEquals(Number(n), collected.length + 1, "line numbers are contiguous across pages");
        collected.push(text);
      }
      const m = out.match(/offset=(\d+) to continue\]$/);
      if (!m) break;
      offset = Number(m[1]);
    }
    assertEquals(collected, lines);
  });
});

Deno.test("Read honours an explicit limit", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `l${i + 1}`);
  await withFile(lines.join("\n"), async (ctx, path) => {
    const out = await read({ path, offset: 10, limit: 5 }, ctx);
    assertEquals(bodyLines(out), ["10\tl10", "11\tl11", "12\tl12", "13\tl13", "14\tl14"]);
    assertStringIncludes(out, "[showing lines 10–14 of 50; call Read again with offset=15 to continue]");
  });
});

Deno.test("Read still accepts start_line/end_line (inclusive) for backward compatibility", async () => {
  const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
  await withFile(lines.join("\n"), async (ctx, path) => {
    const out = await read({ path, start_line: 3, end_line: 5 }, ctx);
    assertEquals(bodyLines(out), ["3\tl3", "4\tl4", "5\tl5"]);
    assertStringIncludes(out, "offset=6");
    const onlyStart = await read({ path, start_line: 18 }, ctx);
    assertEquals(bodyLines(onlyStart), ["18\tl18", "19\tl19", "20\tl20"]);
    const onlyEnd = await read({ path, end_line: 2 }, ctx);
    assertEquals(bodyLines(onlyEnd), ["1\tl1", "2\tl2"]);
  });
});

Deno.test("Read caps a very long single line with a marker", async () => {
  const long = "x".repeat(MAX_LINE_CHARS + 500);
  await withFile(`short\n${long}\nend\n`, async (ctx, path) => {
    const out = await read({ path }, ctx);
    const [, second] = bodyLines(out);
    assert(second.startsWith("2\t" + "x".repeat(MAX_LINE_CHARS)));
    assert(!second.includes("x".repeat(MAX_LINE_CHARS + 1)), "line not capped");
    assertStringIncludes(second, `line truncated, ${MAX_LINE_CHARS + 500} chars total`);
    assertStringIncludes(out, "3\tend");
  });
});

Deno.test("Read stops a page early at a line boundary when it would exceed the page char budget", async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `${i + 1}`.padEnd(100, "y"));
  await withFile(lines.join("\n"), async (ctx, path) => {
    const out = await read({ path }, ctx);
    assert(out.length <= MAX_PAGE_CHARS + 200, `page too large: ${out.length}`);
    const body = bodyLines(out);
    assert(body.length < 1000 && body.length > 0);
    const last = body.length;
    assertStringIncludes(out, `[showing lines 1–${last} of 1000; call Read again with offset=${last + 1} to continue]`);
  });
});

Deno.test("Read of an empty file says so", async () => {
  await withFile("", async (ctx, path) => {
    const out = await read({ path }, ctx);
    assertMatch(out, /empty/i);
  });
});

Deno.test("Read with an offset past the end reports the file length instead of returning nothing", async () => {
  await withFile("a\nb\nc\n", async (ctx, path) => {
    const out = await read({ path, offset: 10 }, ctx);
    assertStringIncludes(out, "offset 10 is beyond the end of the file");
    assertStringIncludes(out, "3 lines");
  });
});

// --- Images --------------------------------------------------------------
// executeRich (the agents-loop entry, agent/tools/Read.ts) returns an image as
// core's ToolMediaResult; execute (the legacy loop, string-only) describes it
// instead of dumping binary as text.

const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_1X1 = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));

async function withBytes(name: string, bytes: Uint8Array, fn: (ctx: { workspacePath: string }) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "read_file_img_" });
  try {
    await Deno.mkdir(`${dir}/attachments`, { recursive: true });
    await Deno.writeFile(`${dir}/${name}`, bytes);
    await fn({ workspacePath: dir });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const readRich = (args: Record<string, unknown>, ctx: { workspacePath: string }) =>
  // deno-lint-ignore no-explicit-any
  (readFileTool as any).executeRich(args, ctx) as Promise<unknown>;

Deno.test("Read (rich) returns a PNG as an image result", async () => {
  await withBytes("attachments/0-mock.png", PNG_1X1, async (ctx) => {
    // deno-lint-ignore no-explicit-any
    const out = await readRich({ path: "attachments/0-mock.png" }, ctx) as any;
    assertEquals(out.type, "tool-media");
    assertStringIncludes(out.text, "attachments/0-mock.png");
    assertEquals(out.media.length, 1);
    assertEquals(out.media[0].mediaType, "image/png");
    assertEquals(out.media[0].data, PNG_1X1_B64);
    assertEquals(out.media[0].label, "attachments/0-mock.png");
  });
});

Deno.test("Read (rich) recognises an image by its bytes even without an image extension", async () => {
  await withBytes("attachments/0-image", PNG_1X1, async (ctx) => {
    // deno-lint-ignore no-explicit-any
    const out = await readRich({ path: "attachments/0-image" }, ctx) as any;
    assertEquals(out.type, "tool-media");
  });
});

Deno.test("Read (rich) on a text file is identical to the plain Read", async () => {
  await withFile("alpha\nbeta\n", async (ctx, path) => {
    assertEquals(await readRich({ path }, ctx), await read({ path }, ctx));
  });
});

Deno.test("Read (rich) refuses a too-large image with a clear message instead of sending it", async () => {
  const big = new Uint8Array(4 * 1024 * 1024);
  big.set(PNG_1X1.slice(0, 24));
  await withBytes("big.png", big, async (ctx) => {
    const out = await readRich({ path: "big.png" }, ctx);
    assert(typeof out === "string");
    assertStringIncludes(out as string, "too large");
  });
});

Deno.test("Read (legacy, string-only) describes an image instead of dumping binary", async () => {
  await withBytes("shot.png", PNG_1X1, async (ctx) => {
    const out = await read({ path: "shot.png" }, ctx);
    assertStringIncludes(out, "image/png");
    assertStringIncludes(out, "1x1");
    assert(!out.includes("�"), "no decoded binary garbage");
  });
});
