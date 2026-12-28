// @ts-nocheck - Deno edge function
/**
 * Helpers for tools whose state lives on a devx chat.
 *
 * Every chat-scoped devx table keys its rows by a NOT NULL uuid chat_id that
 * references devx.chats. A run without a chat (a channel session driven by
 * the facilitator, or a client-supplied chatId that failed ownership
 * verification in agent/lib/context.ts) gets ctx.chatId === "", which must
 * never reach one of those columns. Tools check hasChat() first and then
 * either skip a cosmetic write, keep their state in a session store, or
 * return noChatError().
 */
import type { AgentContext } from "./types.ts";

export function hasChat(ctx: Pick<AgentContext, "chatId">): boolean {
  return typeof ctx.chatId === "string" && ctx.chatId !== "";
}

export function noChatMessage(toolName: string, hint?: string): string {
  return `${toolName} needs a devx chat and is not available in channel sessions.${hint ? ` ${hint}` : ""}`;
}

/** Tool result string for tools that report failures as "Error: ..." */
export function noChatError(toolName: string, hint?: string): string {
  return `Error: ${noChatMessage(toolName, hint)}`;
}

const DEFAULT_MAX_SESSIONS = 500;

/**
 * Per-agent-session state for runs without a chat, kept for the lifetime of
 * the worker. Capped and FIFO-evicted (Map keeps insertion order, and set()
 * re-inserts) to bound memory on a long-lived worker. Without a session id
 * there is nothing to keep state under across calls, so get() returns
 * undefined and set() is a no-op.
 */
export function createSessionStore<T>(maxSessions = DEFAULT_MAX_SESSIONS) {
  const entries = new Map<string, T>();
  return {
    get(sessionId: string | undefined): T | undefined {
      return sessionId ? entries.get(sessionId) : undefined;
    },
    set(sessionId: string | undefined, value: T): void {
      if (!sessionId) return;
      entries.delete(sessionId);
      if (entries.size >= maxSessions) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) entries.delete(oldestKey);
      }
      entries.set(sessionId, value);
    },
  };
}
