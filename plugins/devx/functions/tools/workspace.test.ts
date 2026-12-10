import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { PROJECT_INSTRUCTIONS_BUDGET, readLayeredProjectInstructions } from "./workspace.ts";

async function tree(files: Record<string, string>): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "devx-layered-instructions-" });
  for (const [rel, content] of Object.entries(files)) {
    const path = `${root}/${rel}`;
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(path, content);
  }
  return root;
}

Deno.test("layered instructions: nothing present -> undefined", async () => {
  const root = await tree({});
  assertEquals(await readLayeredProjectInstructions(root, root), undefined);
});

Deno.test("layered instructions: AGENTS.md, TREX.md, AI_RULES.md in one dir, in that order, headed by relative path", async () => {
  const root = await tree({ "AI_RULES.md": "legacy rules", "TREX.md": "trex rules", "AGENTS.md": "agents rules" });
  const out = (await readLayeredProjectInstructions(root, root))!;
  const a = out.indexOf("## AGENTS.md\nagents rules");
  const t = out.indexOf("## TREX.md\ntrex rules");
  const l = out.indexOf("## AI_RULES.md\nlegacy rules");
  assert(a >= 0 && t > a && l > t, out);
});

Deno.test("layered instructions: root first, nested later, only along the path to cwd", async () => {
  const root = await tree({
    "AGENTS.md": "root rules",
    "packages/AGENTS.md": "packages rules",
    "packages/api/TREX.md": "api rules",
    "packages/web/AGENTS.md": "sibling rules",
  });
  const out = (await readLayeredProjectInstructions(root, `${root}/packages/api`))!;
  assertStringIncludes(out, "take precedence");
  const r = out.indexOf("## AGENTS.md\nroot rules");
  const p = out.indexOf("## packages/AGENTS.md\npackages rules");
  const a = out.indexOf("## packages/api/TREX.md\napi rules");
  assert(r >= 0 && p > r && a > p, out);
  assert(!out.includes("sibling rules"), "a directory off the root-to-cwd path must not be read");
});

Deno.test("layered instructions: a cwd outside root reads only the root", async () => {
  const root = await tree({ "AGENTS.md": "root rules" });
  const other = await tree({ "AGENTS.md": "elsewhere" });
  const out = (await readLayeredProjectInstructions(root, other))!;
  assertStringIncludes(out, "root rules");
  assert(!out.includes("elsewhere"));
});

Deno.test("layered instructions: total output stays within the 32 KiB budget and marks the cut", async () => {
  assertEquals(PROJECT_INSTRUCTIONS_BUDGET, 32 * 1024);
  const root = await tree({
    "AGENTS.md": "a".repeat(20 * 1024),
    "sub/AGENTS.md": "b".repeat(20 * 1024),
    "sub/deeper/AGENTS.md": "never reached",
  });
  const out = (await readLayeredProjectInstructions(root, `${root}/sub/deeper`))!;
  assert(out.trimEnd().endsWith("truncated at the 32 KiB budget ...]"), "expected a truncation marker at the end");
  assert(new TextEncoder().encode(out).length <= PROJECT_INSTRUCTIONS_BUDGET, "output exceeds the budget");
  assertStringIncludes(out, "## sub/AGENTS.md");
  assert(!out.includes("never reached"));
});
