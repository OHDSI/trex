// GET /eve/v1/info body: eve's agent-info version 5 (AgentInfoResultSchema in
// eve 1.10's client). `eve eval --url` validates the response against that
// schema and refuses to run on a mismatch. Slots trex doesn't implement
// (channels, connections, hooks, schedules, ...) are present but empty.
//
// The schema allows extra keys, so trex's additions ride along inside the
// entries: `clientOnly` on tools (a client-rendered tool, matching the flag on
// actions.requested) and `pack` on skills (the skills-plugin pack that
// injected it; null when hand-authored in the agent dir).
import { packOfSkillName, type LoadedAgent } from "../loader.ts";

const owner = { kind: "application" } as const;

// eve requires every "module" source to carry a binding whose logicalPath and
// owner match the source's own.
function moduleSource(logicalPath: string, sourcePath: string) {
  return {
    logicalPath,
    owner,
    sourceId: logicalPath,
    sourceKind: "module",
    binding: {
      backing: { kind: "filesystem", externalDependencies: [], sourcePath },
      logicalPath,
      owner,
    },
  };
}

function modelInfo(model: unknown) {
  const id = typeof model === "string" && model ? model : "unknown";
  const slash = id.indexOf("/");
  return { id, routing: { kind: "external", provider: slash > 0 ? id.slice(0, slash) : "unknown" } };
}

export function agentInfo(agent: LoadedAgent, agentName: string) {
  const tools = Object.entries(agent.tools).map(([name, def]) => {
    const d = def as { description?: string; clientOnly?: boolean; needsApproval?: unknown; execute?: unknown; inputSchema?: unknown };
    return {
      name,
      ...moduleSource(`tools/${name}.ts`, `${agent.dir}/tools/${name}.ts`),
      description: d.description ?? "",
      hasAuth: false,
      hasExecute: !!d.execute,
      hasModelOutputProjection: false,
      hasOutputSchema: false,
      // A zod schema can't be JSON-serialized faithfully; eve only needs the key.
      inputSchema: d.inputSchema && typeof d.inputSchema === "object" && !("safeParse" in d.inputSchema)
        ? d.inputSchema
        : {},
      requiresApproval: !!d.needsApproval,
      clientOnly: !!d.clientOnly,
    };
  });
  const skills = agent.skills.map((s) => ({
    name: s.name,
    logicalPath: s.path.startsWith(`${agent.dir}/`) ? s.path.slice(agent.dir.length + 1) : s.path,
    owner,
    sourceId: s.path,
    sourceKind: "markdown",
    description: s.description,
    markdown: s.content ?? "",
    pack: packOfSkillName(s.name),
  }));
  const subagents = Object.entries(agent.subagents).map(([name, sub]) => ({
    name,
    ...moduleSource(`subagents/${name}`, sub.dir),
    description: sub.instructions.slice(0, 200),
    entryPath: sub.dir,
    nodeId: name,
    parentNodeId: "root",
    rootPath: sub.dir,
    summary: {
      channels: 0,
      connections: 0,
      hooks: 0,
      instructions: 1,
      memories: 0,
      schedules: 0,
      skills: sub.skills.length,
      tools: Object.keys(sub.tools).length,
    },
  }));
  return {
    kind: "eve-agent-info",
    version: 5,
    mode: "development",
    agent: {
      agentRoot: agent.dir,
      appRoot: agent.dir,
      config: moduleSource("agent.ts", `${agent.dir}/agent.ts`),
      model: modelInfo(agent.config.model),
      name: agentName,
      nodeId: "root",
    },
    capabilities: { devRoutes: false, ...(agent.config.requireSessionOwner ? { ownerBoundSessions: true } : {}) },
    channels: { routes: [], shadowed: [] },
    composition: { disabled: [], shadowed: [] },
    connections: [],
    diagnostics: { discoveryErrors: 0, discoveryWarnings: 0 },
    hooks: [],
    instructions: {
      dynamic: [],
      static: [{
        name: "instructions",
        logicalPath: "instructions.md",
        owner,
        sourceId: "instructions.md",
        sourceKind: "markdown",
        content: agent.instructions,
        role: "system",
      }],
    },
    kernelEffects: [],
    memories: [],
    remoteAgents: { entries: [], total: 0 },
    sandbox: { ...moduleSource("sandbox", agent.dir), revisionHash: "none" },
    schedules: [],
    skills: { dynamic: [], static: skills },
    subagents: { local: subagents, total: subagents.length },
    tools: { dynamic: [], static: tools },
    workspace: { resourceRoot: null, rootEntries: [] },
  };
}
