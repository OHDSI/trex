// The ApplyPatch wrapper (tools/ApplyPatch.ts), checked the same way
// tools_batch_a.test.ts checks the batch-A file tools: the eve brand, consent
// and description pass through from the legacy def, and execute() reaches the
// real filesystem through wrap()'s toDevxCtx adapter. Lives in lib/, not
// tools/, because loader.ts treats every tools/*.ts as a tool.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert";
import type { ToolContext } from "../../../../core/server/agents/eve-shim/types.ts";
import ApplyPatchTool from "../tools/ApplyPatch.ts";
import WriteTool from "../tools/Write.ts";
import ReadTool from "../tools/Read.ts";
import { applyPatchTool } from "../../functions/tools/apply_patch.ts";

const SCRATCH = await Deno.makeTempDir({ prefix: "devx-agent-apply-patch-test-" });
Deno.env.set("DEVX_WORKSPACE_DIR", SCRATCH);

type FakeCtx = ToolContext & { sql: NonNullable<ToolContext["sql"]> };
type Exec = { execute: (i: unknown, c: FakeCtx) => Promise<unknown> };

function fakeToolContext(): FakeCtx {
  return {
    sessionId: "s-1",
    userId: "patch-user",
    metadata: { mode: "build", chatId: "c-1" },
    sql: () => Promise.resolve({ rows: [] }),
  } as FakeCtx;
}

Deno.test("ApplyPatch: wrapper mirrors the legacy def", () => {
  const wrapped = ApplyPatchTool as unknown as Record<string, unknown>;
  assertEquals(wrapped.__trexTool, true);
  assertEquals(wrapped.needsApproval, true);
  assertEquals(applyPatchTool.defaultConsent, "ask");
  assertEquals(wrapped.modifiesState, true);
  assertEquals(wrapped.description, applyPatchTool.description);
  assert(typeof wrapped.execute === "function");
});

Deno.test("ApplyPatch: execute patches a file in the real workspace", async () => {
  const ctx = fakeToolContext();
  await (WriteTool as unknown as Exec).execute({ path: "p.txt", content: "one\ntwo\n" }, ctx);
  const out = await (ApplyPatchTool as unknown as Exec).execute(
    { patch: "*** Begin Patch\n*** Update File: p.txt\n@@\n one\n-two\n+TWO\n*** End Patch" },
    ctx,
  );
  assertMatch(String(out), /^Success\. Updated the following files:\nM p\.txt$/);
  assertEquals(await (ReadTool as unknown as Exec).execute({ path: "p.txt" }, ctx), "1\tone\n2\tTWO");
});
