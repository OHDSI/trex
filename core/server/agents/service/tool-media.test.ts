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
  IMAGE_MAX_PER_REQUEST_ENV,
  IMAGE_TOKEN_ESTIMATE,
  imageDimensions,
  isToolMediaResult,
  limitRequestImages,
  maxImagesPerRequest,
  MEDIA_SHOWN_MARKER,
  mediaAwareJson,
  mediaToModelOutput,
  modelAcceptsImages,
  resolveMediaResult,
} from "./tool-media.ts";

const env = (vars: Record<string, string> = {}) => (k: string) => vars[k];
const img = { type: "image" as const, data: "iVBORw0KGgo=", mediaType: "image/png", label: "shot.png" };

function pngBase64(width: number, height: number): string {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return btoa(String.fromCharCode(...b));
}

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

Deno.test("modelAcceptsImages: text-only OpenAI reasoning and audio models stay off", () => {
  for (const id of ["o1-mini", "o1-mini-2024-09-12", "o1-preview", "o3-mini", "o3-mini-high", "gpt-4o-audio-preview", "gpt-4o-realtime-preview", "gpt-4o-mini-tts", "gpt-4o-transcribe"]) {
    assert(!modelAcceptsImages({ provider: "openai.responses", modelId: id }, env()), id);
  }
  for (const id of ["o1", "o1-2024-12-17", "o3", "o3-pro", "o4-mini", "gpt-4o-mini", "gpt-5-mini", "gpt-4.1-nano"]) {
    assert(modelAcceptsImages({ provider: "openai.responses", modelId: id }, env()), id);
  }
});

Deno.test("modelAcceptsImages: every *.chat provider is off, even when forced on or opted in by regex", () => {
  for (const provider of ["openai.chat", "azure.chat", "vertex.maas.chat", "ollama.chat", "my-gateway.chat", "xai.chat"]) {
    const m = { provider, modelId: "gpt-4o" };
    assert(!modelAcceptsImages(m, env()), provider);
    assert(!modelAcceptsImages(m, env({ [IMAGE_INPUT_ENV]: "on" })), `${provider} forced`);
    assert(!modelAcceptsImages(m, env({ [IMAGE_INPUT_MODELS_ENV]: "gpt" })), `${provider} regex`);
  }
});

Deno.test("modelAcceptsImages: Bedrock Nova 2 and inference-profile ARNs naming Claude", () => {
  assert(modelAcceptsImages({ provider: "amazon-bedrock", modelId: "amazon.nova-2-lite-v1:0" }, env()));
  assert(modelAcceptsImages({ provider: "amazon-bedrock", modelId: "us.amazon.nova-2-lite-v1:0" }, env()));
  assert(!modelAcceptsImages({ provider: "amazon-bedrock", modelId: "amazon.nova-micro-v1:0" }, env()));
  assert(!modelAcceptsImages({ provider: "amazon-bedrock", modelId: "amazon.nova-2-sonic-v1:0" }, env()));
  assert(modelAcceptsImages({
    provider: "amazon-bedrock",
    modelId: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-v1:0",
  }, env()));
  // An application inference profile names no model: only the env regex can opt it in.
  const app = { provider: "amazon-bedrock", modelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3" };
  assert(!modelAcceptsImages(app, env()));
  assert(modelAcceptsImages(app, env({ [IMAGE_INPUT_MODELS_ENV]: "application-inference-profile/a1b2c3" })));
  // Azure deployments are named by the operator; same escape hatch.
  assert(modelAcceptsImages({ provider: "azure.responses", modelId: "prod-vision" }, env({ [IMAGE_INPUT_MODELS_ENV]: "^prod-vision$" })));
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

Deno.test("createMediaStash: no count limit — more than 8 pending images in one step all survive until read", () => {
  const stash = createMediaStash();
  for (let i = 0; i < 12; i++) assert(stash.put(`c${i}`, [img]));
  for (let i = 0; i < 12; i++) assertEquals(stash.get(`c${i}`)?.length, 1, `c${i}`);
});

Deno.test("createMediaStash: an entry read by toModelOutput is released at the next put, not on the read", () => {
  const stash = createMediaStash();
  stash.put("a", [img]);
  // ai@6 reads each tool's model output twice per step (step result + next
  // step's prompt), so a read must not drop the entry by itself.
  assert(stash.get("a"));
  assert(stash.get("a"));
  stash.put("b", [img]);
  assertEquals(stash.get("a"), undefined);
  assert(stash.get("b"));
  stash.delete("b");
  assertEquals(stash.get("b"), undefined);
});

Deno.test("createMediaStash: bounded by pending bytes; a put over the budget is refused, not an eviction", () => {
  const big = { ...img, data: "A".repeat(600) };
  const stash = createMediaStash(1000);
  assert(stash.put("a", [big]));
  assert(!stash.put("b", [big]), "second image would exceed the budget");
  assert(stash.get("a"), "the earlier, unread image must not be evicted");
  assertEquals(stash.get("b"), undefined);
  // Once "a" was read (it reached the model), its bytes are released.
  assert(stash.put("c", [big]));
});

Deno.test("resolveMediaResult: an image the stash refuses (turn budget) gets an explicit not-shown note", () => {
  const stash = createMediaStash(10);
  const out = resolveMediaResult({ type: "tool-media", text: "x", media: [img] }, {
    acceptsImages: true,
    toolCallId: "c1",
    stash,
  }) as string;
  assertStringIncludes(out, "not shown");
  assert(!out.includes(MEDIA_SHOWN_MARKER));
});

Deno.test("resolveMediaResult: an image over 2000px per side is not sent, with a resize hint", () => {
  const stash = createMediaStash();
  const out = resolveMediaResult({ type: "tool-media", text: "x", media: [{ ...img, data: pngBase64(2400, 800) }] }, {
    acceptsImages: true,
    toolCallId: "c1",
    stash,
  }) as string;
  assertStringIncludes(out, "not shown");
  assertStringIncludes(out, "2400x800");
  assertMatch(out, /resize/i);
  assertEquals(stash.get("c1"), undefined);
  // At the limit it is fine.
  const ok = resolveMediaResult({ type: "tool-media", text: "x", media: [{ ...img, data: pngBase64(2000, 2000) }] }, {
    acceptsImages: true,
    toolCallId: "c2",
    stash,
  }) as string;
  assertStringIncludes(ok, MEDIA_SHOWN_MARKER);
});

Deno.test("imageDimensions: PNG, GIF, JPEG and WebP headers; null for unknown", () => {
  assertEquals(imageDimensions(pngBase64(640, 480), "image/png"), { width: 640, height: 480 });
  const gif = btoa(String.fromCharCode(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02));
  assertEquals(imageDimensions(gif, "image/gif"), { width: 800, height: 600 });
  const jpeg = btoa(String.fromCharCode(
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x0b, 0xb8, 0x07, 0xd0, 0x01, 0x01, 0x11, 0x00,
  ));
  assertEquals(imageDimensions(jpeg, "image/jpeg"), { width: 2000, height: 3000 });
  assertEquals(imageDimensions("bm90IGFuIGltYWdl", "image/png"), null);
});

Deno.test("mediaToModelOutput: an image no longer in the stash is reported as not shown, not as shown", async () => {
  const stash = createMediaStash();
  const text = resolveMediaResult({ type: "tool-media", text: "hello", media: [img] }, {
    acceptsImages: true,
    toolCallId: "c9",
    stash,
  }) as string;
  stash.delete("c9");
  const out = await mediaToModelOutput(stash)({ toolCallId: "c9", input: {}, output: text });
  assertEquals(out.type, "text");
  assert(!out.value.includes(MEDIA_SHOWN_MARKER), out.value);
  assertStringIncludes(out.value, "not shown");
  assertStringIncludes(out.value, "hello");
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

// --- per-request image cap (runner.ts prepareStep) ---------------------------

function imageStep(id: string, label = `${id}.png`) {
  const note = `${MEDIA_SHOWN_MARKER} ${label} (image/png, 1 KB). Later turns see only this note.]`;
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "Read", input: {} }] },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: id,
        toolName: "Read",
        output: {
          type: "content",
          value: [{ type: "text", text: `Image ${label}\n\n${note}` }, { type: "image-data", data: `DATA-${id}`, mediaType: "image/png" }],
        },
      }],
    },
  ] as any[];
}
const imagesIn = (msgs: any[]) => mediaAwareJson(msgs).images;

Deno.test("maxImagesPerRequest: default 4, env override, garbage falls back", () => {
  assertEquals(maxImagesPerRequest(env()), 4);
  assertEquals(maxImagesPerRequest(env({ [IMAGE_MAX_PER_REQUEST_ENV]: "10" })), 10);
  assertEquals(maxImagesPerRequest(env({ [IMAGE_MAX_PER_REQUEST_ENV]: "0" })), 0);
  assertEquals(maxImagesPerRequest(env({ [IMAGE_MAX_PER_REQUEST_ENV]: "-3" })), 4);
  assertEquals(maxImagesPerRequest(env({ [IMAGE_MAX_PER_REQUEST_ENV]: "lots" })), 4);
});

Deno.test("limitRequestImages: keeps the newest N image results, older ones become their text note", () => {
  const msgs = [{ role: "user", content: "look" }, ...["a", "b", "c", "d", "e", "f"].flatMap((id) => imageStep(id))];
  const out = limitRequestImages(msgs, 4);
  assertEquals(imagesIn(out), 4);
  assertEquals(imagesIn(msgs), 6, "input is not mutated");
  const outputOf = (id: string) =>
    out.flatMap((m: any) => m.role === "tool" ? m.content : []).find((p: any) => p.toolCallId === id).output;
  for (const id of ["a", "b"]) {
    const o = outputOf(id);
    assertEquals(o.type, "text", id);
    assert(!o.value.includes(MEDIA_SHOWN_MARKER), o.value);
    assertStringIncludes(o.value, "not shown");
    assertStringIncludes(o.value, `${id}.png`);
  }
  for (const id of ["c", "d", "e", "f"]) assertEquals(outputOf(id).type, "content", id);
  // Untouched messages keep their identity (cheap, and cache-friendly).
  assert(out[0] === msgs[0]);
  assert(out.at(-1) === msgs.at(-1));
});

Deno.test("limitRequestImages: within the cap nothing changes (same array back)", () => {
  const msgs = ["a", "b"].flatMap((id) => imageStep(id));
  assert(limitRequestImages(msgs, 4) === msgs);
});

Deno.test("limitRequestImages: N=0 strips every image; idempotent", () => {
  const msgs = ["a", "b"].flatMap((id) => imageStep(id));
  const out = limitRequestImages(msgs, 0);
  assertEquals(imagesIn(out), 0);
  assertEquals(JSON.stringify(limitRequestImages(out, 0)), JSON.stringify(out));
});

Deno.test("limitRequestImages: more parallel results in ONE tool message than the cap keeps only the newest", () => {
  const parts = ["a", "b", "c", "d", "e", "f"].map((id) => imageStep(id)[1].content[0]);
  const msgs = [{ role: "tool", content: parts }];
  const out = limitRequestImages(msgs, 4);
  assertEquals(imagesIn(out), 4);
  assertEquals((out[0] as any).content[0].output.type, "text");
  assertEquals((out[0] as any).content[1].output.type, "text");
  assertEquals((out[0] as any).content[2].output.type, "content");
  assertEquals((out[0] as any).content[5].output.type, "content");
});

// >8 parallel image calls in one step: ai@6 runs toModelOutput only at step
// end, so every image must still be stashed then.
Deno.test("streamText: ten parallel image calls in one step all reach the next step's prompt", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const agent: any = {
    dir: "media-parallel",
    tools: {
      look: {
        description: "look",
        inputSchema: { type: "object", properties: {} },
        execute: () => Promise.resolve({ type: "tool-media", text: "shot", media: [{ type: "image", data: PNG, mediaType: "image/png" }] }),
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
      const chunks: any[] = call++ === 0
        ? [...Array.from({ length: 10 }, (_, i) => ({ type: "tool-call", toolCallId: `c${i}`, toolName: "look", input: "{}" })), finish("tool-calls")]
        : [{ type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: "ok" }, { type: "text-end", id: "1" }, finish("stop")];
      return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
    },
  } as any);
  const tools = await buildSdkTools({ agent, sessionId: "s", depth: 0, hookCtx: { sql: () => Promise.resolve({ rows: [] }) } as any, model });
  const result = streamText({ model, tools, messages: [{ role: "user", content: "look" }], stopWhen: stepCountIs(3) });
  for await (const part of result.fullStream) if (part.type === "error") throw (part as any).error;
  const results = prompts[1].filter((m: any) => m.role === "tool").flatMap((m: any) => m.content);
  assertEquals(results.length, 10);
  for (const r of results) {
    assertEquals(r.output.type, "content", r.toolCallId);
    assertEquals(r.output.value[1].type, "image-data");
  }
});
