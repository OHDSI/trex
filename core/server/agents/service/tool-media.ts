// Image results from authored tools (devx Read/BrowserScreenshot, MCP tools).
//
// A tool returns a ToolMediaResult ({type:"tool-media", text, media}) to hand
// the model an image. authoredTool (toolset.ts) resolves it right after the
// tool runs:
//   - the base64 goes into a per-build, in-memory stash keyed by toolCallId,
//     and the tool's visible result becomes plain TEXT plus a short note. That
//     text is what runner.ts persists to agents.steps and streams to clients,
//     so no base64 ever lands in the database, the event stream, or the UI;
//   - the tool's toModelOutput (mediaToModelOutput below) looks the call up
//     and sends text + image-data to the model for the rest of THIS turn.
//
// Replay decision: later turns get only the text note (history.ts replays the
// stored string), which names the file so the model can Read it again. Images
// are expensive and re-sending every screenshot on every later turn would
// grow each request by ~1.5k tokens per image for no benefit; within a turn
// the model keeps seeing it until mid-turn compaction summarizes that step.
//
// Capability gate: only models known to accept image input in tool results
// get the image (modelAcceptsImages); everything else gets the text plus an
// explicit "not shown" note, i.e. the previous text-only behaviour.
// deno-lint-ignore-file no-explicit-any
import type { ToolMediaResult, ToolMediaImage } from "../eve-shim/types.ts";

export type { ToolMediaImage, ToolMediaResult };

/** "on" | "off" | "auto" (default): force image input on/off for every model. */
export const IMAGE_INPUT_ENV = "AGENTS_IMAGE_INPUT";
/** Regex over the model id that opts more models in (e.g. local vision models). */
export const IMAGE_INPUT_MODELS_ENV = "AGENTS_IMAGE_INPUT_MODELS";
/** Rough token cost of one image (Anthropic: ~1.6k for a 1568px-edge image). */
export const IMAGE_TOKEN_ESTIMATE = 1600;

export function isToolMediaResult(v: unknown): v is ToolMediaResult {
  const r = v as ToolMediaResult | null;
  return !!r && typeof r === "object" && r.type === "tool-media" && typeof r.text === "string" &&
    Array.isArray(r.media);
}

type EnvFn = (k: string) => string | undefined;

// OpenAI-style families: only the Responses converter turns image-data into
// an input_image; the chat-completions one JSON-stringifies a content result,
// which would put the base64 into the prompt as text. So a `.chat` model is
// never sent an image, not even when forced on.
const OPENAI_VISION_IDS = /^(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-4-turbo|gpt-5|chatgpt-4o|o1|o3|o4)/i;

function compiled(pattern: string | undefined): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern, "i");
  } catch {
    console.warn(`agents: ${IMAGE_INPUT_MODELS_ENV} is not a valid regex, ignoring it: ${pattern}`);
    return undefined;
  }
}

/**
 * Whether `model` (an AI SDK language model: `.provider`, `.modelId`) accepts
 * images in tool results. Unknown models are treated as text-only — sending
 * an image a model cannot take fails the request, while withholding one only
 * costs the model a look.
 */
export function modelAcceptsImages(model: any, env: EnvFn = (k) => Deno.env.get(k)): boolean {
  const provider = typeof model?.provider === "string" ? model.provider : "";
  const modelId = typeof model?.modelId === "string" ? model.modelId : "";
  if (!provider) return false;
  if (/^(openai|azure)\..*chat$/.test(provider)) return false;
  const mode = (env(IMAGE_INPUT_ENV) ?? "auto").trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(mode)) return false;
  if (["on", "1", "true", "yes"].includes(mode)) return true;
  if (compiled(env(IMAGE_INPUT_MODELS_ENV))?.test(modelId)) return true;

  if (provider === "anthropic.messages" || provider === "vertex.anthropic.messages") return true;
  if (provider.startsWith("google.")) return /gemini/i.test(modelId) || provider === "google.generative-ai";
  if (provider === "amazon-bedrock") return /(^|\.)anthropic\.|(^|\.)amazon\.nova-(pro|lite|premier)/i.test(modelId);
  if (/^(openai|azure)\./.test(provider) && /\.responses$/.test(provider)) return OPENAI_VISION_IDS.test(modelId);
  return false;
}

export interface MediaStash {
  put(toolCallId: string, media: ToolMediaImage[]): void;
  get(toolCallId: string): ToolMediaImage[] | undefined;
  delete(toolCallId: string): void;
}

/**
 * Per-buildSdkTools (so per-turn) holder of the images awaiting
 * toModelOutput. Bounded so a turn that screenshots in a loop cannot pin
 * unbounded memory; an evicted entry only means that one call's image falls
 * back to its text (toModelOutput runs right after execute, so in practice
 * nothing still needed is ever evicted).
 */
export function createMediaStash(max = 8): MediaStash {
  const m = new Map<string, ToolMediaImage[]>();
  return {
    put(id, media) {
      m.delete(id);
      while (m.size >= max) {
        const oldest = m.keys().next().value;
        if (oldest === undefined) break;
        m.delete(oldest);
      }
      m.set(id, media);
    },
    get: (id) => m.get(id),
    delete: (id) => void m.delete(id),
  };
}

function describe(img: ToolMediaImage): string {
  const kb = Math.round((img.data.length * 3) / 4 / 1024);
  return `${img.label ?? "image"} (${img.mediaType}, ${kb} KB)`;
}

/**
 * Turns a ToolMediaResult into the text the SDK, the step store and the
 * client see, stashing the images for toModelOutput when they can be sent.
 * Any other result is returned as-is.
 */
export function resolveMediaResult(
  result: unknown,
  opts: { acceptsImages: boolean; toolCallId?: string; stash: MediaStash },
): unknown {
  if (!isToolMediaResult(result)) return result;
  const images = result.media.filter((m) =>
    m && m.type === "image" && typeof m.data === "string" && m.data.length > 0 && typeof m.mediaType === "string"
  );
  if (images.length === 0) return result.text;
  const names = images.map(describe).join(", ");
  if (opts.acceptsImages && opts.toolCallId) {
    opts.stash.put(opts.toolCallId, images);
    return `${result.text}\n\n[Image shown to you with this result: ${names}. ` +
      `Later turns see only this note — Read the file (or re-run the tool) to look at it again.]`;
  }
  return `${result.text}\n\n[Image not shown: ${names}. The current model is not configured for image input ` +
    `(set ${IMAGE_INPUT_ENV}=on or ${IMAGE_INPUT_MODELS_ENV}=<model-id regex> if it accepts images); ` +
    `rely on the text above.]`;
}

/**
 * toModelOutput for an authored tool: a call with stashed images goes to the
 * model as text + image-data; anything else maps exactly like the SDK's own
 * default (string -> text, otherwise json, undefined -> null).
 */
export function mediaToModelOutput(stash: MediaStash) {
  return ({ toolCallId, output }: { toolCallId: string; input: unknown; output: unknown }): any => {
    const images = stash.get(toolCallId);
    if (images && typeof output === "string") {
      return {
        type: "content",
        value: [
          { type: "text", text: output },
          ...images.map((i) => ({ type: "image-data", data: i.data, mediaType: i.mediaType })),
        ],
      };
    }
    return typeof output === "string" ? { type: "text", value: output } : { type: "json", value: output ?? null };
  };
}

const MEDIA_PART_TYPES = new Set(["image-data", "file-data", "media", "image"]);

/**
 * JSON of `v` with every inline image/file payload replaced by a marker, plus
 * how many were replaced — for size estimates over live messages (midturn.ts)
 * that would otherwise count a base64 screenshot as ~100k "tokens" and force
 * a compaction the real prompt never needed.
 */
export function mediaAwareJson(v: unknown): { json: string; images: number } {
  let images = 0;
  const json = JSON.stringify(v, function (this: any, key, value) {
    if (key === "data" && typeof value === "string" && this && MEDIA_PART_TYPES.has(this.type)) {
      images++;
      return "[image]";
    }
    if (key === "image" && typeof value === "string" && this?.type === "image") {
      images++;
      return "[image]";
    }
    return value;
  }) ?? "";
  return { json, images };
}
