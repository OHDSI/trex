// Image results from authored tools (devx Read/BrowserScreenshot, MCP tools).
//
// A tool returns a ToolMediaResult ({type:"tool-media", text, media}) to hand
// the model an image. authoredTool (toolset.ts) resolves it right after the
// tool runs:
//   - the base64 goes into a per-turn, in-memory stash keyed by toolCallId,
//     and the tool's visible result becomes plain TEXT plus a short note. That
//     text is what runner.ts persists to agents.steps and streams to clients,
//     so no base64 ever lands in the database, the event stream, or the UI;
//   - the tool's toModelOutput (mediaToModelOutput below) looks the call up
//     and sends text + image-data to the model. ai@6 runs it when the STEP
//     ends, after all of that step's (parallel) calls executed;
//   - per request, only the newest AGENTS_IMAGE_MAX_PER_REQUEST images stay
//     (limitRequestImages, applied in runner.ts prepareStep); older ones fall
//     back to their text note, rewritten to say the image is not shown.
//
// Replay decision: later turns get only the text note (history.ts replays the
// stored string), which names the file so the model can Read it again. Images
// are expensive and re-sending every screenshot on every later turn would
// grow each request by ~1.5k tokens per image for no benefit; within a turn
// the model keeps seeing it while it is among the newest images (or until
// mid-turn compaction summarizes that step).
//
// Capability gate: only models known to accept image input in tool results
// get the image (modelAcceptsImages); everything else gets the text plus an
// explicit "not shown" note, i.e. the previous text-only behaviour.
//
// A provider that rejects an image anyway (an HTTP 400 naming the image) is
// not retried (retry.ts: not retryable) and fails the turn. Falling back to
// text for the rest of the turn would need a fresh streamText of the whole
// turn, which the retry layer only does before any output was acted on — so
// it is not attempted. The gate, the dimension/budget checks below and the
// per-request cap exist to keep that from happening; AGENTS_IMAGE_INPUT=off
// is the operator's escape hatch for a model the gate gets wrong.
// deno-lint-ignore-file no-explicit-any
import type { ToolMediaResult, ToolMediaImage } from "../eve-shim/types.ts";

export type { ToolMediaImage, ToolMediaResult };

/** "on" | "off" | "auto" (default): force image input on/off for every model. */
export const IMAGE_INPUT_ENV = "AGENTS_IMAGE_INPUT";
/** Regex over the model id that opts more models in (e.g. local vision models). */
export const IMAGE_INPUT_MODELS_ENV = "AGENTS_IMAGE_INPUT_MODELS";
/** How many of the turn's most recent tool images one model request carries. */
export const IMAGE_MAX_PER_REQUEST_ENV = "AGENTS_IMAGE_MAX_PER_REQUEST";
export const DEFAULT_IMAGE_MAX_PER_REQUEST = 4;
/** Rough token cost of one image (Anthropic: ~1.6k for a 1568px-edge image). */
export const IMAGE_TOKEN_ESTIMATE = 1600;
/**
 * Longest side an image may have to be sent. Anthropic refuses images over
 * 2000px per side once a request carries more than 20 images; staying under
 * it everywhere means that rule can never fail a turn.
 */
export const IMAGE_MAX_DIMENSION = 2000;
/**
 * Base64 characters of images that may wait in a turn's stash at once
 * (~18 MB raw), below the ~32 MB request ceilings of Anthropic/Bedrock.
 */
export const MEDIA_STASH_MAX_CHARS = 24 * 1024 * 1024;

/** Opening of the note on a result whose image was attached for the model. */
export const MEDIA_SHOWN_MARKER = "[Image attached for you with this result:";
const SHOWN_NOTE_TAIL = " It stays visible only while it is among the most recent images of this turn; " +
  "later turns see only this note — Read the file (or re-run the tool) to look at it again.]";

export function isToolMediaResult(v: unknown): v is ToolMediaResult {
  const r = v as ToolMediaResult | null;
  return !!r && typeof r === "object" && r.type === "tool-media" && typeof r.text === "string" &&
    Array.isArray(r.media);
}

type EnvFn = (k: string) => string | undefined;

// OpenAI families: only the Responses converter turns image-data into an
// input_image. Excluded inside the families: the text-only reasoning models
// (o1-mini, o1-preview, o3-mini) and the audio/realtime/speech variants.
const OPENAI_VISION_IDS = /^(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-4-turbo|gpt-5|chatgpt-4o|o1|o3|o4)/i;
const OPENAI_TEXT_ONLY_IDS = /^(o1-mini|o1-preview|o3-mini)|-(audio|realtime|tts|transcribe)(-|$)/i;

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
 *
 * A provider id ending in `.chat` (openai/azure chat completions,
 * vertex.maas.chat, @ai-sdk/openai-compatible's `<name>.chat`, ...) is never
 * sent an image, not even when forced on: those converters JSON-stringify a
 * content tool result, which would put the base64 into the prompt as text.
 *
 * Not detectable from the id, so off unless opted in through
 * AGENTS_IMAGE_INPUT_MODELS: Azure deployments (the model id is the
 * deployment name) and Bedrock application-inference-profile ARNs.
 */
export function modelAcceptsImages(model: any, env: EnvFn = (k) => Deno.env.get(k)): boolean {
  const provider = typeof model?.provider === "string" ? model.provider : "";
  const modelId = typeof model?.modelId === "string" ? model.modelId : "";
  if (!provider) return false;
  if (/\.chat$/.test(provider)) return false;
  const mode = (env(IMAGE_INPUT_ENV) ?? "auto").trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(mode)) return false;
  if (["on", "1", "true", "yes"].includes(mode)) return true;
  if (compiled(env(IMAGE_INPUT_MODELS_ENV))?.test(modelId)) return true;

  if (provider === "anthropic.messages" || provider === "vertex.anthropic.messages") return true;
  if (provider.startsWith("google.")) return /gemini/i.test(modelId) || provider === "google.generative-ai";
  if (provider === "amazon-bedrock") {
    // Plain ids, cross-region ids (us.anthropic...) and system inference-profile
    // ARNs (.../inference-profile/us.anthropic...) all name the model family.
    return /(^|[./:])anthropic\.|(^|[./:])amazon\.nova-(2-)?(pro|lite|premier|omni)/i.test(modelId);
  }
  if (/^(openai|azure)\./.test(provider) && /\.responses$/.test(provider)) {
    return OPENAI_VISION_IDS.test(modelId) && !OPENAI_TEXT_ONLY_IDS.test(modelId);
  }
  return false;
}

/** How many tool images one request may carry (AGENTS_IMAGE_MAX_PER_REQUEST, default 4; 0 = none). */
export function maxImagesPerRequest(env: EnvFn = (k) => Deno.env.get(k)): number {
  const raw = env(IMAGE_MAX_PER_REQUEST_ENV)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_IMAGE_MAX_PER_REQUEST;
  return Number(raw);
}

export interface MediaStash {
  /** False when the turn's image budget is used up; the caller then reports the image as not shown. */
  put(toolCallId: string, media: ToolMediaImage[]): boolean;
  get(toolCallId: string): ToolMediaImage[] | undefined;
  delete(toolCallId: string): void;
}

/**
 * Per-buildSdkTools (so per-turn, shared by all tools) holder of the images
 * awaiting toModelOutput.
 *
 * ai@6 calls toModelOutput only when a step ENDS — after every parallel call
 * of that step has executed — and calls it twice for the same result (once
 * for the step result, once for the next step's prompt). So an entry must
 * survive every other put of its own step and both reads: it is released at
 * the first put after it was read (by then its image is part of the SDK's
 * response messages), never by count. What bounds memory is the base64 size
 * of the entries still waiting: a put over `maxChars` is refused
 * (resolveMediaResult then says "not shown"), so an image already promised
 * to the model is never evicted.
 */
export function createMediaStash(maxChars = MEDIA_STASH_MAX_CHARS): MediaStash {
  const m = new Map<string, { media: ToolMediaImage[]; chars: number; read: boolean }>();
  let pending = 0;
  const remove = (id: string) => {
    const e = m.get(id);
    if (!e) return;
    pending -= e.chars;
    m.delete(id);
  };
  return {
    put(id, media) {
      for (const [k, e] of m) if (e.read) remove(k);
      remove(id);
      const chars = media.reduce((n, i) => n + i.data.length, 0);
      if (pending + chars > maxChars) return false;
      m.set(id, { media, chars, read: false });
      pending += chars;
      return true;
    },
    get(id) {
      const e = m.get(id);
      if (!e) return undefined;
      e.read = true;
      return e.media;
    },
    delete: remove,
  };
}

function describe(img: ToolMediaImage): string {
  const kb = Math.round((img.data.length * 3) / 4 / 1024);
  return `${img.label ?? "image"} (${img.mediaType}, ${kb} KB)`;
}

function decodeHead(b64: string, bytes: number): Uint8Array {
  let chars = Math.min(b64.length, Math.ceil(bytes / 3) * 4);
  chars -= chars % 4;
  try {
    const bin = atob(b64.slice(0, chars));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** Pixel size from a base64 image's header (PNG, GIF, WebP, JPEG), or null when it cannot be read. */
export function imageDimensions(b64: string, _mediaType?: string): { width: number; height: number } | null {
  // JPEG's SOF can sit behind a large EXIF/ICC block; 256 KB covers real files.
  const b = decodeHead(b64, 256 * 1024);
  if (b.length < 10) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { width: v.getUint16(6, true), height: v.getUint16(8, true) };
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === "VP8X") {
      return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    }
    if (chunk === "VP8 ") return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = v.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
      }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

function notShownNote(names: string, why: string): string {
  return `[Image not shown: ${names}. ${why}]`;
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
  if (!opts.acceptsImages || !opts.toolCallId) {
    return `${result.text}\n\n` + notShownNote(
      names,
      `The current model is not configured for image input (set ${IMAGE_INPUT_ENV}=on or ` +
        `${IMAGE_INPUT_MODELS_ENV}=<model-id regex> if it accepts images); rely on the text above.`,
    );
  }
  const oversized = images.flatMap((i) => {
    const d = imageDimensions(i.data, i.mediaType);
    return d && (d.width > IMAGE_MAX_DIMENSION || d.height > IMAGE_MAX_DIMENSION)
      ? [`${i.label ?? "image"} is ${d.width}x${d.height}`]
      : [];
  });
  if (oversized.length > 0) {
    const label = images[0].label ?? "IMAGE";
    return `${result.text}\n\n` + notShownNote(
      names,
      `${oversized.join(", ")} — over ${IMAGE_MAX_DIMENSION}px per side. Resize it first (e.g. ` +
        `\`convert ${label} -resize 1568x1568\\> small.png\`) and Read the smaller copy.`,
    );
  }
  if (!opts.stash.put(opts.toolCallId, images)) {
    return `${result.text}\n\n` + notShownNote(
      names,
      "This step already carries as many image bytes as one request can take; Read the file again in a later step to look at it.",
    );
  }
  return `${result.text}\n\n${MEDIA_SHOWN_MARKER} ${names}.${SHOWN_NOTE_TAIL}`;
}

/** Rewrites a result's "attached" note into a truthful "not shown" one (the image itself was dropped). */
export function markImageNotShown(text: string, why: string): string {
  const at = text.lastIndexOf(MEDIA_SHOWN_MARKER);
  if (at < 0) return text;
  const rest = text.slice(at + MEDIA_SHOWN_MARKER.length);
  const tailAt = rest.indexOf(SHOWN_NOTE_TAIL);
  const names = (tailAt >= 0 ? rest.slice(0, tailAt) : rest.replace(/\]\s*$/, "")).trim().replace(/\.$/, "");
  const after = tailAt >= 0 ? rest.slice(tailAt + SHOWN_NOTE_TAIL.length) : "";
  return `${text.slice(0, at)}${notShownNote(names, why)}${after}`;
}

const GONE_REASON = "It is no longer held for this turn — Read the file (or re-run the tool) to look at it again.";

/**
 * toModelOutput for an authored tool: a call with stashed images goes to the
 * model as text + image-data; anything else maps exactly like the SDK's own
 * default (string -> text, otherwise json, undefined -> null), except that a
 * result claiming an attached image whose entry is gone says "not shown".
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
    if (typeof output === "string") return { type: "text", value: markImageNotShown(output, GONE_REASON) };
    return { type: "json", value: output ?? null };
  };
}

const isImagePart = (p: any) =>
  !!p && (p.type === "image-data" || p.type === "image-url" ||
    (p.type === "file-data" && /^image\//i.test(String(p.mediaType ?? ""))));

/**
 * The per-request image cap (runner.ts prepareStep). Images accumulate over a
 * turn and every step re-sends them all, but providers cap them (Bedrock
 * Converse: 20 per request; Anthropic: 100, and a stricter size rule past 20;
 * ~32 MB per request). Keeps image content only in the newest tool results
 * holding `max` images in total; every older image result becomes its text,
 * with the "attached" note rewritten to "not shown". Messages it does not
 * change keep their identity, the input is never mutated, and when nothing
 * needs to change the same array comes back.
 */
export function limitRequestImages(messages: any[], max: number): any[] {
  let kept = 0;
  let out: any[] | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "tool" || !Array.isArray(m.content)) continue;
    let content: any[] | undefined;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const part = m.content[j];
      const value = part?.type === "tool-result" && part.output?.type === "content" && Array.isArray(part.output.value)
        ? part.output.value
        : undefined;
      if (!value) continue;
      const count = value.filter(isImagePart).length;
      if (count === 0) continue;
      if (kept + count <= max) {
        kept += count;
        continue;
      }
      kept = max; // everything older is dropped too
      const text = value.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n");
      const next: any[] = content ??= m.content.slice();
      next[j] = {
        ...part,
        output: {
          type: "text",
          value: markImageNotShown(
            text,
            `Only the ${max} most recent images of this turn are kept in a request — ` +
              "Read the file (or re-run the tool) to look at it again.",
          ),
        },
      };
    }
    if (content) {
      out ??= messages.slice();
      out[i] = { ...m, content };
    }
  }
  return out ?? messages;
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
