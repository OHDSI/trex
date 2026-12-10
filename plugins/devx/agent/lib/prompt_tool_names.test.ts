// Every tool the coder's system prompt names must be a tool this loop
// registers. The prompt is shared with the legacy loops and outlived several
// tool renames, so it kept steering the model to tools that were gone
// (SendMessage, set_chat_summary, mcp__ask__ask_question on a loop without
// it). A model told to call a tool it does not have either fails the call or
// works around the instruction; neither is what the prompt meant.
//
// The prompts checked are the ones this loop actually sends: buildInstructions'
// output for each mode that has tools, for both the browser ("ui") and claw
// ("channel") profiles. Build mode is left out: filterTools gives it no tools
// at all, and its prompt is a code-tag protocol whose React examples are full
// of PascalCase identifiers that are not tool names.
import { assertEquals } from "jsr:@std/assert";
import { buildInstructions } from "../agent.ts";

// Core's built-in tools (core/server/agents/service/toolset.ts and
// connections/search.ts) — every other tool is a file in ../tools.
const CORE_BUILTINS = [
  "skill",
  "agent",
  "agent_spawn",
  "agent_list",
  "agent_wait",
  "agent_result",
  "agent_stop",
  "agent_send",
  "connection_search",
  "ToolSearch",
];

async function registeredTools(): Promise<Set<string>> {
  const names = new Set(CORE_BUILTINS);
  for await (const e of Deno.readDir(new URL("../tools/", import.meta.url))) {
    if (e.isFile && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) names.add(e.name.slice(0, -3));
  }
  return names;
}

// Tool-shaped words in the prompts that are not tool names: languages and
// products, OHDSI package names the knowledge-base block points at, tool
// parameters and handoff-trailer attributes.
const NOT_TOOLS = new Set([
  "TypeScript", "JavaScript", "Data2Evidence", "GitHub", "PostgreSQL", "DuckDB", "OpenAI",
  "CohortMethod", "SelfControlledCaseSeries", "PatientLevelPrediction",
  "old_text", "new_text",
]);

// A name is "tool-shaped" when it is PascalCase, snake_case, or an MCP name —
// plain lowercase words in backticks are file names, skills, or attributes.
const TOOL_SHAPED = /^(?:mcp__\w+|[A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)*|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/;

export function toolNamesIn(prompt: string): Set<string> {
  const found = new Set<string>();
  const add = (name: string) => {
    if (TOOL_SHAPED.test(name) && !NOT_TOOLS.has(name)) found.add(name);
  };
  // `Name` in code spans.
  for (const m of prompt.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) add(m[1]);
  // Bare multi-hump PascalCase (SendMessage, TodoRead): never ordinary prose.
  for (const m of prompt.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b/g)) add(m[0]);
  // MCP names anywhere.
  for (const m of prompt.matchAll(/\bmcp__[A-Za-z0-9]+__[A-Za-z0-9_]+/g)) add(m[0]);
  // "the Skill tool", "Invoke Read tool": a capitalised word used as a tool name.
  for (const m of prompt.matchAll(/\b(?:[Tt]he|[Aa]|[Yy]our|[Ii]nvoke|[Uu]se|[Cc]all) ([A-Z][A-Za-z]+) tool\b/g)) add(m[1]);
  return found;
}

function fakeCtx(metadata: unknown) {
  return {
    sessionId: "s-tool-names",
    userId: "u-tool-names",
    metadata,
    env: () => undefined,
    sql: (q: string) =>
      Promise.resolve({ rows: q.includes("FROM agents.sessions") ? [{}] : [] }),
  } as any;
}

const PROMPTS: Array<[string, unknown]> = [
  ["ui/agent", {}],
  ["ui/plan", { mode: "plan" }],
  ["ui/ask", { mode: "ask" }],
  ["channel", { profile: "channel" }],
];

Deno.test("toolNamesIn finds code-span, PascalCase, MCP and 'X tool' names", () => {
  const found = toolNamesIn(
    "Use `Edit` or `set_chat_summary`; call SendMessage or mcp__ask__ask_question; the Skill tool; `track`; TypeScript.",
  );
  assertEquals([...found].sort(), ["Edit", "SendMessage", "Skill", "mcp__ask__ask_question", "set_chat_summary"]);
});

for (const [label, metadata] of PROMPTS) {
  Deno.test(`every tool the ${label} prompt names is registered`, async () => {
    const tools = await registeredTools();
    const prompt = await buildInstructions("BASE", fakeCtx(metadata));
    const unknown = [...toolNamesIn(prompt)].filter((n) => !tools.has(n)).sort();
    assertEquals(unknown, [], `${label} prompt names tools this loop does not have`);
  });
}
