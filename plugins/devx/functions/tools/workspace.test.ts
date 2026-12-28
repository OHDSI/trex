import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { NESTED_INSTRUCTIONS_LIMIT, PROJECT_INSTRUCTIONS_BUDGET, readLayeredProjectInstructions, readProjectRules } from "./workspace.ts";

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

// A workspace is user/agent-writable: an instruction file symlinked outside
// it (e.g. AGENTS.md -> /proc/self/environ) must not pull server-side
// content into the prompt.
async function secretOutside(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "devx-outside-" });
  const secret = `${dir}/environ`;
  await Deno.writeTextFile(secret, "ANTHROPIC_API_KEY=sk-leak");
  return secret;
}

Deno.test("layered instructions: a symlink pointing outside the workspace is skipped", async () => {
  const root = await tree({ "TREX.md": "trex rules" });
  await Deno.symlink(await secretOutside(), `${root}/AGENTS.md`);
  const out = await readLayeredProjectInstructions(root, root);
  assert(out !== undefined);
  assert(!out.includes("sk-leak"), "symlink target leaked into instructions");
  assertStringIncludes(out, "trex rules");
});

Deno.test("layered instructions: a symlinked directory leading outside is not followed", async () => {
  const root = await tree({ "AGENTS.md": "root rules" });
  const outsideDir = (await secretOutside()).replace(/\/environ$/, "");
  await Deno.writeTextFile(`${outsideDir}/AGENTS.md`, "outside sk-leak");
  await Deno.symlink(outsideDir, `${root}/sub`);
  const out = await readLayeredProjectInstructions(root, `${root}/sub`);
  assert(out !== undefined && !out.includes("sk-leak"), "followed a directory symlink out of the workspace");
  assertStringIncludes(out, "root rules");
});

Deno.test("layered instructions: /proc/self/environ via symlink is never read", async () => {
  const root = await tree({});
  await Deno.symlink("/proc/self/environ", `${root}/AGENTS.md`);
  assertEquals(await readLayeredProjectInstructions(root, root), undefined);
});

Deno.test("layered instructions: a symlink to a file inside the workspace is still read", async () => {
  const root = await tree({ "docs/rules.md": "shared rules" });
  await Deno.symlink(`${root}/docs/rules.md`, `${root}/AGENTS.md`);
  assertStringIncludes((await readLayeredProjectInstructions(root, root))!, "shared rules");
});

Deno.test("readProjectRules: skips a symlinked TREX.md and falls back to a real AI_RULES.md", async () => {
  const root = await tree({ "AI_RULES.md": "legacy rules" });
  await Deno.symlink(await secretOutside(), `${root}/TREX.md`);
  assertEquals(await readProjectRules(root), "legacy rules");
});

Deno.test("readProjectRules: a symlink out of the workspace alone yields undefined", async () => {
  const root = await tree({});
  await Deno.symlink(await secretOutside(), `${root}/TREX.md`);
  assertEquals(await readProjectRules(root), undefined);
});

// Only the root-to-cwd files are inlined; deeper ones are listed by path so
// the coder knows they exist and reads them before editing under them.
Deno.test("layered instructions: nested instruction files elsewhere in the tree are listed by path, not inlined", async () => {
  const root = await tree({
    "AGENTS.md": "root rules",
    "packages/api/AGENTS.md": "api rules",
    "packages/web/TREX.md": "web rules",
    "node_modules/pkg/AGENTS.md": "vendored",
    ".git/AGENTS.md": "hidden",
  });
  const out = (await readLayeredProjectInstructions(root, root))!;
  assertStringIncludes(out, "## AGENTS.md\nroot rules");
  assertStringIncludes(out, "deeper wins");
  assertStringIncludes(out, "- packages/api/AGENTS.md\n- packages/web/TREX.md");
  assert(!out.includes("api rules") && !out.includes("web rules"), "nested files must be listed, not inlined");
  assert(!out.includes("node_modules") && !out.includes(".git/"), out);
});

Deno.test("layered instructions: nested files alone still produce the listing", async () => {
  const root = await tree({ "sub/AGENTS.md": "sub rules" });
  assertStringIncludes((await readLayeredProjectInstructions(root, root))!, "- sub/AGENTS.md");
});

Deno.test("layered instructions: files already inlined on the root-to-cwd path are not listed again", async () => {
  const root = await tree({ "sub/AGENTS.md": "sub rules", "sub/deeper/TREX.md": "deeper rules" });
  const out = (await readLayeredProjectInstructions(root, `${root}/sub`))!;
  assertStringIncludes(out, "## sub/AGENTS.md\nsub rules");
  assert(!out.includes("- sub/AGENTS.md"), out);
  assertStringIncludes(out, "- sub/deeper/TREX.md");
});

Deno.test("layered instructions: the nested listing is capped", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < NESTED_INSTRUCTIONS_LIMIT + 5; i++) files[`p${String(i).padStart(2, "0")}/AGENTS.md`] = "x";
  const out = (await readLayeredProjectInstructions(await tree(files)))!;
  assertEquals(out.split("\n- p").length - 1, NESTED_INSTRUCTIONS_LIMIT);
  assertStringIncludes(out, "5 more not listed");
});

Deno.test("readProjectRules: a regular file still reads", async () => {
  const root = await tree({ "TREX.md": "trex rules" });
  assertEquals(await readProjectRules(root), "trex rules");
});

// ── Nested listing via git (respects .gitignore), cached, placed last ─────

Deno.test("layered instructions: in a git repo the nested listing comes from git, so ignored dirs are not listed", async () => {
  const root = await tree({
    "AGENTS.md": "root rules",
    "packages/api/AGENTS.md": "api rules",
    "target/debug/AGENTS.md": "build output",
    "venv/lib/AGENTS.md": "vendored",
  });
  const out = (await readLayeredProjectInstructions(root, root, PROJECT_INSTRUCTIONS_BUDGET, {
    listFiles: () => Promise.resolve(["AGENTS.md", "packages/api/AGENTS.md"]),
  }))!;
  assertStringIncludes(out, "- packages/api/AGENTS.md");
  assert(!out.includes("target/") && !out.includes("venv/"), out);
});

Deno.test("layered instructions: the git listing is cached per workspace for a short while", async () => {
  const root = await tree({ "AGENTS.md": "root rules", "a/AGENTS.md": "a" });
  let calls = 0;
  const listFiles = () => (calls++, Promise.resolve(["AGENTS.md", "a/AGENTS.md"]));
  await readLayeredProjectInstructions(root, root, PROJECT_INSTRUCTIONS_BUDGET, { listFiles });
  await readLayeredProjectInstructions(root, root, PROJECT_INSTRUCTIONS_BUDGET, { listFiles });
  assertEquals(calls, 1);
});

Deno.test("layered instructions: not a git repo (lister gives null) falls back to the walk", async () => {
  const root = await tree({ "sub/AGENTS.md": "sub rules" });
  const out = (await readLayeredProjectInstructions(root, root, PROJECT_INSTRUCTIONS_BUDGET, {
    listFiles: () => Promise.resolve(null),
  }))!;
  assertStringIncludes(out, "- sub/AGENTS.md");
});

Deno.test("layered instructions: the nested listing follows the inlined files, matching 'later sections take precedence'", async () => {
  const root = await tree({ "AGENTS.md": "root rules", "sub/AGENTS.md": "sub rules" });
  const out = (await readLayeredProjectInstructions(root, root))!;
  assert(out.indexOf("## AGENTS.md") < out.indexOf("## Nested instruction files"), out);
});
