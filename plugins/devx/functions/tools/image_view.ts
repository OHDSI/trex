// @ts-nocheck - Deno edge function
// Shared image handling for the tools that show the coder an image (Read on
// an image file, BrowserScreenshot). Produces the media entry of core's
// ToolMediaResult ({type:"tool-media", text, media}; core/server/agents/
// eve-shim/types.ts). Core decides whether the model actually gets it (image
// input capability) and keeps the base64 out of stored/streamed results.
//
// No image library here: types and sizes come from the header bytes, and an
// image over the limits is refused with a message saying how to shrink it.
// The limits are the strictest common provider ones: Anthropic/Bedrock take
// 3.75 MB raw (5 MB base64), and Anthropic allows at most 2000px per side
// once a request carries more than 20 images (8000px below that), so 2000px
// keeps a long screenshot loop from ever hitting that rule. A file whose
// header is fine but whose end is missing (an interrupted download/copy) is
// refused too: the provider would reject it and fail the whole request.
import { Buffer } from "node:buffer";

export const MAX_IMAGE_BYTES = Math.floor(3.75 * 1024 * 1024);
export const MAX_IMAGE_DIMENSION = 2000;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(String(path));
}

export interface SniffedImage {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width: number;
  height: number;
}

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    // Fill bytes / standalone markers carry no length.
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

/** Type and pixel size from an image's header, or null when it is not a supported image. */
export function sniffImage(b: Uint8Array): SniffedImage | null {
  if (!b || b.length < 10) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { mediaType: "image/png", width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    const s = jpegSize(b);
    return s ? { mediaType: "image/jpeg", ...s } : null;
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return { mediaType: "image/gif", width: v.getUint16(6, true), height: v.getUint16(8, true) };
  }
  if (
    b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === "VP8X") {
      return {
        mediaType: "image/webp",
        width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)),
        height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)),
      };
    }
    if (chunk === "VP8 ") {
      return { mediaType: "image/webp", width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
    }
    if (chunk === "VP8L") {
      const bits = v.getUint32(21, true);
      return { mediaType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

// Bytes that may trail an image's end marker (zero padding some tools add).
function trimTrailingZeros(b: Uint8Array): number {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0x00) end--;
  return end;
}

// Offset just past the JPEG segment headers, i.e. where the main scan's
// entropy-coded data starts (after the first SOS reached by walking segment
// lengths, so a thumbnail's own SOS inside an APP1 block is skipped), or -1.
function jpegScanStart(b: Uint8Array): number {
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return -1;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return -1;
    if (marker === 0xda) return i + 2 + len;
    i += 2 + len;
  }
  return -1;
}

/**
 * Whether the bytes reach the format's end marker: PNG's IEND chunk, JPEG's
 * EOI after the scan data, GIF's 0x3B trailer, WebP's full RIFF size. Some
 * writers append data after the end (zero padding, a motion-photo video), so
 * the marker only has to be present, not last.
 */
export function imageIsComplete(b: Uint8Array, mediaType: SniffedImage["mediaType"]): boolean {
  if (mediaType === "image/png") {
    // IEND's type + its fixed CRC, anywhere after the IHDR.
    for (let i = b.length - 8; i >= 33; i--) {
      if (b[i] === 0x49 && b[i + 1] === 0x45 && b[i + 2] === 0x4e && b[i + 3] === 0x44 &&
          b[i + 4] === 0xae && b[i + 5] === 0x42 && b[i + 6] === 0x60 && b[i + 7] === 0x82) return true;
    }
    return false;
  }
  if (mediaType === "image/jpeg") {
    const start = jpegScanStart(b);
    if (start < 0) return false;
    // In entropy-coded data 0xFF is always followed by 0x00 or RSTn, so
    // FF D9 there is the EOI.
    for (let i = start; i + 1 < b.length; i++) if (b[i] === 0xff && b[i + 1] === 0xd9) return true;
    return false;
  }
  if (mediaType === "image/gif") {
    const end = trimTrailingZeros(b);
    return end > 13 && b[end - 1] === 0x3b;
  }
  if (mediaType === "image/webp") {
    const size = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4, true);
    return b.length >= size + 8;
  }
  return false;
}

const SHRINK_HINT =
  "resize it first, e.g. `convert IN -resize 1568x1568\\> .devx-tmp/small.png` (ImageMagick) or " +
  "`python3 -c \"from PIL import Image; i=Image.open('IN'); i.thumbnail((1568,1568)); i.save('.devx-tmp/small.png')\"`, " +
  "then Read the smaller copy";

function kb(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

export type ImageForModel =
  | { ok: true; image: { type: "image"; data: string; mediaType: string; label: string }; summary: string }
  | { ok: false; message: string };

/** Validates image bytes against the provider limits and encodes them for the model. */
export function imageForModel(bytes: Uint8Array, label: string): ImageForModel {
  const sniffed = sniffImage(bytes);
  if (!sniffed) {
    return { ok: false, message: `${label} is not a PNG, JPEG, GIF or WebP image (or its header is damaged).` };
  }
  const { mediaType, width, height } = sniffed;
  const dims = `${width}x${height}`;
  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      message: `${label} (${mediaType}, ${dims}, ${kb(bytes.length)}) is too large to view: the limit is ` +
        `${kb(MAX_IMAGE_BYTES)}. ${SHRINK_HINT.replaceAll("IN", label)}.`,
    };
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return {
      ok: false,
      message: `${label} (${mediaType}, ${dims}) is too large to view: at most ${MAX_IMAGE_DIMENSION}px per side. ` +
        `${SHRINK_HINT.replaceAll("IN", label)}.`,
    };
  }
  if (!imageIsComplete(bytes, mediaType)) {
    return {
      ok: false,
      message: `${label} (${mediaType}, ${dims}, ${kb(bytes.length)}) looks truncated: the file ends before ` +
        `its end marker, so it cannot be shown. Re-download or re-save it (or ask for the file again), then Read it.`,
    };
  }
  return {
    ok: true,
    image: { type: "image", data: Buffer.from(bytes).toString("base64"), mediaType, label },
    summary: `${label} (${mediaType}, ${dims}, ${kb(bytes.length)})`,
  };
}

/** A ToolMediaResult (core eve-shim/types.ts) carrying one image. */
export function mediaResult(text: string, image: { type: "image"; data: string; mediaType: string; label?: string }) {
  return { type: "tool-media", text, media: [image] };
}
