// cd plugins/devx && deno test --no-check --allow-all --node-modules-dir=none functions/tools/list_files.test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { listFilesTool, MAX_LISTING_CHARS } from "./list_files.ts";

async function withTree(files: string[], fn: (ctx: { workspacePath: string }) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "list_files_test_" });
  try {
    for (const f of files) {
      const slash = f.lastIndexOf("/");
      if (slash > 0) await Deno.mkdir(`${dir}/${f.slice(0, slash)}`, { recursive: true });
      await Deno.writeTextFile(`${dir}/${f}`, "");
    }
    await fn({ workspacePath: dir });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const list = (args: Record<string, unknown>, ctx: { workspacePath: string }) =>
  listFilesTool.execute(args as never, ctx as never) as Promise<string>;

Deno.test("Glob returns a small listing whole, sorted, without a truncation notice", async () => {
  await withTree(["b.ts", "a/x.ts", "node_modules/m.js"], async (ctx) => {
    assertEquals(await list({ recursive: true }, ctx), "a/\na/x.ts\nb.ts");
  });
});

Deno.test("Glob caps a huge recursive root listing and says how to narrow it", async () => {
  // ~1,600 entries with long names: well past the output budget.
  const files: string[] = [];
  for (let i = 0; i < 1200; i++) files.push(`big/sub${i % 4}/file-with-a-rather-long-name-${i}.ts`);
  for (let i = 0; i < 400; i++) files.push(`small/file-with-a-rather-long-name-${i}.ts`);
  await withTree(files, async (ctx) => {
    const out = await list({ recursive: true }, ctx);
    assert(out.length <= MAX_LISTING_CHARS + 2_000, `listing is ${out.length} chars`);
    assertStringIncludes(out, "[listing truncated: 1606 entries under the workspace root (recursive)");
    assertStringIncludes(out, "pass a more specific path or drop recursive");
    // The breakdown names the subdirectories so the next call can target one.
    assertStringIncludes(out, "  big/ (1204)");
    assertStringIncludes(out, "  small/ (400)");
    // The head is still a real listing, in order.
    assertEquals(out.split("\n")[1], "big/");
  });
});

Deno.test("Glob's breakdown is relative to the listed path", async () => {
  const files: string[] = [];
  for (let i = 0; i < 1500; i++) files.push(`pkg/src${i % 2}/file-with-a-rather-long-name-${i}.ts`);
  await withTree(files, async (ctx) => {
    const out = await list({ path: "pkg", recursive: true }, ctx);
    assertStringIncludes(out, `entries under "pkg" (recursive)`);
    assertStringIncludes(out, "  pkg/src0/ (750)");
    assertStringIncludes(out, "  pkg/src1/ (750)");
  });
});
