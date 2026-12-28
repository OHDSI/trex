// @ts-nocheck - Deno edge function
import type { ToolDefinition } from "./types.ts";
import { createSessionStore, hasChat, noChatError } from "./chat_scope.ts";

// devx.agent_todos.chat_id is a NOT NULL uuid referencing devx.chats, so a
// run without a chat (see chat_scope.ts) keeps its tasks per agent session
// in memory instead, with the same fields the table has.
type SessionTask = { id: string; content: string; status: string; created_at: string; updated_at: string };
const sessionTasks = createSessionStore<SessionTask[]>();

function findSessionTask(ctx, taskId: string): SessionTask | undefined {
  return sessionTasks.get(ctx.sessionId)?.find((t) => t.id === taskId);
}

export const taskCreateTool: ToolDefinition<{
  subject: string;
  description?: string;
  status?: string;
}> = {
  name: "TaskCreate",
  description:
    "Create a new task for the current conversation. Tasks are stored in the database and can be listed, updated, or removed.",
  parameters: {
    type: "object",
    properties: {
      subject: {
        type: "string",
        description: "Short subject/title for the task",
      },
      description: {
        type: "string",
        description: "Longer description of the task (optional)",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed"],
        description: "Initial status of the task (default: pending)",
      },
    },
    required: ["subject"],
  },
  defaultConsent: "always",
  modifiesState: true,

  async execute(args, ctx) {
    const { subject, description, status = "pending" } = args;
    const content = description ? `${subject}: ${description}` : subject;

    if (!hasChat(ctx)) {
      // Nowhere to keep the task across calls without a session either.
      if (!ctx.sessionId) return noChatError("TaskCreate", "Track work with TodoWrite instead.");
      const now = new Date().toISOString();
      const tasks = sessionTasks.get(ctx.sessionId) ?? [];
      sessionTasks.set(ctx.sessionId, [...tasks, { id: crypto.randomUUID(), content, status, created_at: now, updated_at: now }]);
      return `Task created: ${subject}`;
    }

    await ctx.sql(
      `INSERT INTO devx.agent_todos (chat_id, content, status) VALUES ($1, $2, $3)`,
      [ctx.chatId, content, status],
    );

    return `Task created: ${subject}`;
  },
};

export const taskGetTool: ToolDefinition<{
  task_id: string;
}> = {
  name: "TaskGet",
  description:
    "Get details of a specific task by its ID.",
  parameters: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        description: "The ID of the task to retrieve",
      },
    },
    required: ["task_id"],
  },
  defaultConsent: "always",
  modifiesState: false,

  async execute(args, ctx) {
    const { task_id } = args;

    // Scoped to the conversation like TaskStop: an id alone must not reach
    // another chat's task. Without a chat only this session's tasks are
    // visible.
    if (!hasChat(ctx)) {
      const task = findSessionTask(ctx, task_id);
      if (!task) return `Task not found: ${task_id}`;
      return `Task ${task.id}:\n  Content: ${task.content}\n  Status: ${task.status}\n  Created: ${task.created_at}\n  Updated: ${task.updated_at}`;
    }
    const result = await ctx.sql(
      `SELECT id, content, status, created_at, updated_at FROM devx.agent_todos WHERE id = $1 AND chat_id = $2`,
      [task_id, ctx.chatId],
    );

    if (result.rows.length === 0) {
      return `Task not found: ${task_id}`;
    }

    const task = result.rows[0];
    return `Task ${task.id}:\n  Content: ${task.content}\n  Status: ${task.status}\n  Created: ${task.created_at}\n  Updated: ${task.updated_at}`;
  },
};

export const taskListTool: ToolDefinition<Record<string, never>> = {
  name: "TaskList",
  description:
    "List all tasks for the current conversation.",
  parameters: {
    type: "object",
    properties: {},
    required: [],
  },
  defaultConsent: "always",
  modifiesState: false,

  async execute(_args, ctx) {
    const result = hasChat(ctx)
      ? await ctx.sql(
        `SELECT id, content, status FROM devx.agent_todos WHERE chat_id = $1 ORDER BY created_at ASC`,
        [ctx.chatId],
      )
      : { rows: sessionTasks.get(ctx.sessionId) ?? [] };

    if (result.rows.length === 0) {
      return "No tasks found for this conversation.";
    }

    const lines = result.rows.map(
      (t: any) => `- [${t.status}] ${t.content} (id: ${t.id})`,
    );
    return `Tasks (${result.rows.length}):\n${lines.join("\n")}`;
  },
};

export const taskUpdateTool: ToolDefinition<{
  task_id: string;
  status?: string;
  content?: string;
}> = {
  name: "TaskUpdate",
  description:
    "Update a task's status or content by its ID.",
  parameters: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        description: "The ID of the task to update",
      },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "completed"],
        description: "New status for the task",
      },
      content: {
        type: "string",
        description: "New content for the task",
      },
    },
    required: ["task_id"],
  },
  defaultConsent: "always",
  modifiesState: true,

  async execute(args, ctx) {
    const { task_id, status, content } = args;

    const sets: string[] = [];
    const params: unknown[] = [];
    if (status) {
      params.push(status);
      sets.push(`status = $${params.length}`);
    }
    if (content) {
      params.push(content);
      sets.push(`content = $${params.length}`);
    }
    if (sets.length === 0) {
      return "No updates provided. Specify status or content to update.";
    }
    // Scoped to the conversation like TaskStop: an id alone must not reach
    // another chat's task. Without a chat only this session's tasks are
    // reachable.
    if (!hasChat(ctx)) {
      const task = findSessionTask(ctx, task_id);
      if (!task) return `Error: task ${task_id} not found in this conversation`;
      if (status) task.status = status;
      if (content) task.content = content;
      task.updated_at = new Date().toISOString();
      return "Task updated";
    }
    params.push(task_id, ctx.chatId);
    const result = await ctx.sql(
      `UPDATE devx.agent_todos SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${params.length - 1} AND chat_id = $${params.length} RETURNING id`,
      params,
    );
    if (result.rows.length === 0) {
      return `Error: task ${task_id} not found in this conversation`;
    }

    return "Task updated";
  },
};

export const taskStopTool: ToolDefinition<{
  task_id: string;
}> = {
  name: "TaskStop",
  description:
    "Delete/cancel a task of the current conversation by its ID, removing it from the database.",
  parameters: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        description: "The ID of the task to remove",
      },
    },
    required: ["task_id"],
  },
  defaultConsent: "always",
  modifiesState: true,

  async execute(args, ctx) {
    const { task_id } = args;

    // Scoped to the conversation like TaskCreate/TaskList: an id alone must
    // not reach another chat's task. Without a chat (none, or one that could
    // not be verified as the caller's) only this session's tasks are
    // reachable, and the DB is never touched.
    if (!hasChat(ctx)) {
      const tasks = sessionTasks.get(ctx.sessionId) ?? [];
      if (!tasks.some((t) => t.id === task_id)) {
        return `Error: task ${task_id} not found in this conversation`;
      }
      sessionTasks.set(ctx.sessionId, tasks.filter((t) => t.id !== task_id));
      return "Task removed";
    }
    const result = await ctx.sql(
      `DELETE FROM devx.agent_todos WHERE id = $1 AND chat_id = $2 RETURNING id`,
      [task_id, ctx.chatId],
    );
    if (result.rows.length === 0) {
      return `Error: task ${task_id} not found in this conversation`;
    }

    return "Task removed";
  },
};
