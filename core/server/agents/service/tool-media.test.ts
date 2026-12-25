// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert";
import { stepCountIs, streamText } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { buildSdkTools } from "./toolset.ts";
import { DEFAULT_CONTEXT_CONFIG } from "./context/budget.ts";
import {
  createMediaStash,
  IMAGE_INPUT_ENV,
  IMAGE_INPUT_MODELS_ENV,
  IMAGE_TOKEN_ESTIMATE,
  isToolMediaResult,
  mediaAwareJson,
  mediaToModelOutput,
  modelAcceptsImages,
  resolveMediaResult,
} from "./tool-media.ts";

const env = (vars: Record<string, string> = {}) => (k: string) => vars[k];
const img = { type: "image" as const, data: "iVBORw0KGgo=", mediaType: "image/png", label: "shot.png" };

Deno.test("isToolMediaResult: recognises the media shape and nothing else", () => {
  assert(isToolMediaResult({ type: "tool-media", text: "t", media: [img] }));
  assert(!isToolMediaResult("text"));
  assert(!isToolMediaResult({ type: "tool-media", text: "t" }));
  assert(!isToolMediaResult({ type: "other", text: "t", media: [] }));
  assert(!isToolMediaResult(null));
});

Deno.test("modelAcceptsImages: known multimodal providers default on", () => {
  assert(modelAcceptsImages({ provider: "anthropic.messages", modelId: "claude-sonnet-4-5" }, env()));
  assert(modelAcceptsImages({ provider: "vertex.anthropic.messages", modelId: "claude-opus-4" }, env()));
  assert(modelAcceptsImages({ provider: "google.generative-ai", modelId: "gemini-2.5-pro" }, env()));
  assert(modelAcceptsImages({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-4-5-v1:0" }, env()));
  assert(modelAcceptsImages({ provider: "openai.responses", modelId: "gpt-5" }, env()));
  assert(modelAcceptsImages({ provider: "azure.responses", modelId: "gpt-4.1" }, env()));
});

Deno.test("modelAcceptsImages: unknown or text-only models default off", () => {
  // devx maps every self-hosted/OpenAI-compatible endpoint onto the openai provider.
  assert(!modelAcceptsImages({ provider: "openai.responses", modelId: "qwen2.5-coder:32b" }, env()));
  // The chat-completions converter stringifies content results (base64 as text).
  assert(!modelAcceptsImages({ provider: "openai.chat", modelId: "gpt-4o" }, env()));
  assert(!modelAcceptsImages({ provider: "amazon-bedrock", modelId: "openai.gpt-oss-120b-1:0" }, env()));
  assert(!modelAcceptsImages(undefined, env()));
  assert(!modelAcceptsImages({}, env()));
});

Deno.test("modelAcceptsImages: env override forces on/off; model regex opts a model in", () => {
  const local = { provider: "openai.responses", modelId: "qwen2.5-vl-7b" };
  assert(modelAcceptsImages(local, env({ [IMAGE_INPUT_ENV]: "on" })));
  assert(modelAcceptsImages(local, env({ [IMAGE_INPUT_MODELS_ENV]: "qwen2\\.5-vl|llava" })));
  assert(!modelAcceptsImages({ provider: "anthropic.messages", modelId: "claude-x" }, env({ [IMAGE_INPUT_ENV]: "off" })));
  // An invalid regex is ignored rather than thrown.
  assert(!modelAcceptsImages(local, env({ [IMAGE_INPUT_MODELS_ENV]: "(" })));
  // Even forced on, chat-completions providers stay off: their converter would send base64 as text.
  assert(!modelAcceptsImages({ provider: "openai.chat", modelId: "gpt-4o" }, env({ [IMAGE_INPUT_ENV]: "on" })));
});

Deno.test("resolveMediaResult: stashes images and returns text with a replay note when images are accepted", () => {
  const stash = createMediaStash();
  const out = resolveMediaResult({ type: "tool-media", text: "Screenshot captured", media: [img] }, {
    acceptsImages: true,
    toolCallId: "c1",
    stash,
  });
  assert(typeof out === "string");
  assertStringIncludes(out, "Screenshot captured");
  assertStringIncludes(out, "shot.png");
  assertMatch(out, /Read .* again/i);
  assert(!out.includes(img.data), "base64 must never reach the stored/streamed result");
  assertEquals(stash.get("c1")?.length, 1);
});

Deno.test("resolveMediaResult: text-only model gets an explicit note and nothing is stashed", () => {
  const stash = createMediaStash();
  const out = resolveMediaResult({ type: "tool-media", text: "Screenshot captured", media: [img] }, {
    acceptsImages: false,
    toolCallId: "c1",
    stash,
  });
  assertStringIncludes(out as string, "not shown");
  assertStringIncludes(out as string, IMAGE_INPUT_ENV);
  assertEquals(stash.get("c1"), undefined);
});

Deno.test("resolveMediaResult: no toolCallId means no way to attach the image; falls back to the note", () => {
  const stash = createMediaStash();
  const out = resolveMediaResult({ type: "tool-media", text: "x", media: [img] }, { acceptsImages: true, stash });
  assertStringIncludes(out as string, "not shown");
});

Deno.test("resolveMediaResult: a non-media result passes through unchanged", () => {
  const stash = createMediaStash();
  const obj = { a: 1 };
  assertEquals(resolveMediaResult(obj, { acceptsImages: true, toolCallId: "c", stash }), obj);
  assertEquals(resolveMediaResult("s", { acceptsImages: true, toolCallId: "c", stash }), "s");
});

Deno.test("mediaToModelOutput: a stashed call becomes content with text + image-data", async () => {
  const stash = createMediaStash();
  const text = resolveMediaResult({ type: "tool-media", text: "hello", media: [img] }, {
    acceptsImages: true,
    toolCallId: "c9",
    stash,
  });
  const out = await mediaToModelOutput(stash)({ toolCallId: "c9", input: {}, output: text });
  assertEquals(out, {
    type: "content",
    value: [{ type: "text", text: text as string }, { type: "image-data", data: img.data, mediaType: "image/png" }],
  });
});

Deno.test("mediaToModelOutput: anything else matches the SDK's default mapping exactly", async () => {
  const f = mediaToModelOutput(createMediaStash());
  assertEquals(await f({ toolCallId: "x", input: {}, output: "plain" }), { type: "text", value: "plain" });
  assertEquals(await f({ toolCallId: "x", input: {}, output: { a: 1 } }), { type: "json", value: { a: 1 } });
  assertEquals(await f({ toolCallId: "x", input: {}, output: undefined }), { type: "json", value: null });
});

Deno.test("createMediaStash: bounded, evicting the oldest entry", () => {
  const stash = createMediaStash(2);
  stash.put("a", [img]);
  stash.put("b", [img]);
  stash.put("c", [img]);
  assertEquals(stash.get("a"), undefined);
  assert(stash.get("b") && stash.get("c"));
  stash.delete("b");
  assertEquals(stash.get("b"), undefined);
});

Deno.test("mediaAwareJson: base64 image payloads are counted as a fixed token estimate, not their length", () => {
  const big = "A".repeat(400_000);
  const msgs = [{
    role: "tool",
    content: [{
      type: "tool-result",
      toolCallId: "c",
      toolName: "Read",
      output: { type: "content", value: [{ type: "text", text: "hi" }, { type: "image-data", data: big, mediaType: "image/png" }] },
    }],
  }];
  const { json, images } = mediaAwareJson(msgs);
  assertEquals(images, 1);
  assert(json.length < 1000, `json should drop the payload, got ${json.length} chars`);
  assert(IMAGE_TOKEN_ESTIMATE > 0);
});

// End to end through the real SDK: a tool's image result must reach the
// provider prompt of the NEXT step as image-data, while the step's tool-result
// output (what runner.ts persists and streams) stays plain text.
Deno.test("streamText: an authored tool's image reaches the next step's prompt; the streamed tool output is text", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const agent: any = {
    dir: "media-e2e",
    tools: {
      look: {
        description: "look",
        inputSchema: { type: "object", properties: {} },
        execute: () =>
          Promise.resolve({
            type: "tool-media",
            text: "a screenshot",
            media: [{ type: "image", data: PNG, mediaType: "image/png", label: "a.png" }],
          }),
      },
    },
    skills: [],
    subagents: {},
    connections: {},
    config: { context: DEFAULT_CONTEXT_CONFIG, maxSteps: 5 },
  };
  const finish = (unified: string) => ({
    type: "finish",
    finishReason: { unified, raw: unified },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
  });
  const prompts: any[] = [];
  let call = 0;
  const model = new MockLanguageModelV3({
    provider: "anthropic.messages",
    modelId: "claude-sonnet-4-5",
    doStream: (opts: any) => {
      prompts.push(opts.prompt);
      // deno-lint-ignore no-explicit-any
      const chunks: any[] = call++ === 0
        ? [{ type: "tool-call", toolCallId: "c1", toolName: "look", input: "{}" }, finish("tool-calls")]
        : [{ type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: "ok" }, { type: "text-end", id: "1" }, finish("stop")];
      return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
    },
  } as any);
  const tools = await buildSdkTools({
    agent,
    sessionId: "s",
    depth: 0,
    hookCtx: { sql: () => Promise.resolve({ rows: [] }) } as any,
    model,
  });
  const result = streamText({ model, tools, messages: [{ role: "user", content: "look" }], stopWhen: stepCountIs(3) });
  const toolOutputs: unknown[] = [];
  for await (const part of result.fullStream) {
    if (part.type === "tool-result") toolOutputs.push((part as any).output);
    if (part.type === "error") throw (part as any).error;
  }
  assertEquals(toolOutputs.length, 1);
  assert(typeof toolOutputs[0] === "string" && !(toolOutputs[0] as string).includes(PNG));
  const toolMsg = prompts[1].find((m: any) => m.role === "tool");
  const output = toolMsg.content[0].output;
  assertEquals(output.type, "content");
  assertEquals(output.value[1], { type: "image-data", data: PNG, mediaType: "image/png" });
});
