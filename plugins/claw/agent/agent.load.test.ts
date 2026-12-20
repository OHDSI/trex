// plugins/claw/agent/agent.load.test.ts
import { assert, assertEquals } from "jsr:@std/assert";
import { loadAgent } from "../../../core/server/agents/loader.ts";
import { DEFAULT_CONTEXT_CONFIG } from "../../../core/server/agents/service/context/budget.ts";
import { TRUNCATION_HEADER_OVERHEAD } from "../../../core/server/agents/service/context/truncate.ts";

const DIR = new URL("./", import.meta.url).pathname;

Deno.test("claw agent loads with instructions and a model", async () => {
  const a = await loadAgent(DIR);
  assert(a.instructions.length > 0, "instructions.md must be non-empty");
  assert(a.config.model || a.config.resolveModel, "a model or resolveModel must be configured");
});

Deno.test("claw agent exposes its facilitator tools", async () => {
  const a = await loadAgent(DIR);
  const names = Object.keys(a.tools);
  assertEquals(names.includes("askCodeAgent"), true);
  assertEquals(names.includes("fetchChannelHistory"), true);
  // recordDecision must be loaded so claw can actually call it per
  // facilitate-coding-task.md's instruction.
  assertEquals(names.includes("recordDecision"), true);
  // Without this the coder's own approval gates have no way back to it and its
  // parked turn just times out.
  assertEquals(names.includes("resolveCoderApproval"), true);
  // the old plan/build/ship tools are gone
  assertEquals(names.includes("dispatchToCode"), false);
  assertEquals(names.includes("shipIt"), false);
});

Deno.test("claw agent loads the facilitate-coding-task skill", async () => {
  const a = await loadAgent(DIR);
  const skill = a.skills.find((s) => s.name === "facilitate-coding-task");
  assert(skill, "facilitate-coding-task skill must be present");
  assert(skill!.description.length > 0, "facilitate-coding-task skill must have a non-empty description");
});

Deno.test("claw agent loads the support tools and skill", async () => {
  const a = await loadAgent(DIR);
  const names = Object.keys(a.tools);
  for (const t of ["lookupDiscordIds", "postDevSummary", "getSupportTask", "updateSupportTask", "replyToSupport"]) {
    assertEquals(names.includes(t), true, `missing tool ${t}`);
  }
  const skill = a.skills.find((s) => s.name === "handle-support-task");
  assert(skill, "handle-support-task skill must be present");
});

// A skill result over the fresh tool-output cap is cut in the MIDDLE
// (toolset.ts wrapToolWithCap): claw silently lost steps 5-7 of its main skill
// that way, including its gate rules. Every skill must load whole.
Deno.test("every claw skill fits the tool-output cap when loaded", async () => {
  const a = await loadAgent(DIR);
  const cap = DEFAULT_CONTEXT_CONFIG.freshToolOutputChars - TRUNCATION_HEADER_OVERHEAD;
  for (const s of a.skills) {
    const content = s.content ?? await Deno.readTextFile(s.path);
    const size = JSON.stringify({ name: s.name, dir: s.path, content }).length;
    assert(size <= cap, `skill ${s.name} is ${size} chars loaded; the cap is ${cap} — split it`);
  }
});

Deno.test("the coding-task procedure's three parts all load", async () => {
  const a = await loadAgent(DIR);
  for (const n of ["facilitate-coding-task", "build-coding-task", "ship-coding-task"]) {
    const skill = a.skills.find((s) => s.name === n);
    assert(skill && skill.description.length > 0, `${n} must be present with a description`);
  }
});
