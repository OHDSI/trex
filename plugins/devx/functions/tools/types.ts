// @ts-nocheck - Deno edge function
/**
 * Tool definition types for the DevX agent system.
 */

export type ConsentLevel = "always" | "ask" | "never";

export interface ToolDefinition<T = any> {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the tool's parameters (used by AI SDK) */
  readonly parameters: Record<string, any>;
  readonly defaultConsent: ConsentLevel;
  /** If true, this tool modifies state. Filtered out in read-only/ask mode. */
  readonly modifiesState?: boolean;
  /** Execute the tool with validated args */
  execute: (args: T, ctx: AgentContext) => Promise<string>;
  /**
   * Agents-loop variant (agent/lib/context.ts wrap() prefers it): may return
   * core's ToolMediaResult `{type:"tool-media", text, media:[{type:"image",
   * data, mediaType, label}]}` so the model can see an image. The legacy loop
   * keeps calling the string-only execute.
   */
  executeRich?: (args: T, ctx: AgentContext) => Promise<unknown>;
  /** Human-readable preview for consent prompt */
  getConsentPreview?: (args: T) => string;
}

export interface AgentContext {
  /** devx.chats id, or "" when the run has no (verified) chat, e.g. a channel session */
  chatId: string;
  /** Agent session id on the eve loop; absent on the legacy chat route */
  sessionId?: string;
  userId: string;
  /** App ID this chat belongs to (null for non-app chats) */
  appId?: string | null;
  /** Absolute path to the user's workspace directory */
  workspacePath: string;
  /** SSE send function for streaming events to client */
  send: (data: unknown) => void;
  /** SQL query helper */
  sql: (query: string, params?: unknown[]) => Promise<{ rows: any[] }>;
  /** Request consent from user. Returns true if approved, false if denied. */
  requireConsent: (params: {
    toolName: string;
    toolDescription?: string;
    inputPreview?: string;
  }) => Promise<boolean>;
  /** The turn's abort signal (cancel, agent_stop, a reaped turn); absent on the legacy route */
  signal?: AbortSignal;
}

export interface AgentTodo {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
}
