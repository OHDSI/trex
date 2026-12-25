// From the repo root: deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/tools/image_view.test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { decodeBase64 } from "jsr:@std/encoding/base64";
import { imageForModel, isImagePath, MAX_IMAGE_BYTES, MAX_IMAGE_DIMENSION, sniffImage } from "./image_view.ts";

const PNG_1X1 = decodeBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
);

function pngHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return b;
}

function jpegHeader(width: number, height: number): Uint8Array {
  // SOI, an APP0 segment to skip, then SOF0 carrying the size.
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00,
  ]);
}

function gifHeader(width: number, height: number): Uint8Array {
  return new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, width & 0xff, width >> 8, height & 0xff, height >> 8]);
}

function webpVp8xHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
  const w = width - 1, h = height - 1;
  b.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 24);
  b.set([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 27);
  return b;
}

Deno.test("isImagePath: png/jpg/jpeg/gif/webp, case-insensitive; svg is text", () => {
  for (const p of ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp"]) assert(isImagePath(p), p);
  for (const p of ["a.svg", "a.txt", "png", "a.png.txt"]) assert(!isImagePath(p), p);
});

Deno.test("sniffImage: detects type and size from the header bytes", () => {
  assertEquals(sniffImage(PNG_1X1), { mediaType: "image/png", width: 1, height: 1 });
  assertEquals(sniffImage(pngHeader(800, 600)), { mediaType: "image/png", width: 800, height: 600 });
  assertEquals(sniffImage(jpegHeader(1024, 768)), { mediaType: "image/jpeg", width: 1024, height: 768 });
  assertEquals(sniffImage(gifHeader(320, 200)), { mediaType: "image/gif", width: 320, height: 200 });
  assertEquals(sniffImage(webpVp8xHeader(1920, 1080)), { mediaType: "image/webp", width: 1920, height: 1080 });
  assertEquals(sniffImage(new TextEncoder().encode("hello world, not an image")), null);
});

Deno.test("imageForModel: a small image becomes a labelled media entry with base64 data", () => {
  const r = imageForModel(PNG_1X1, "attachments/0-mock.png");
  assert(r.ok);
  if (!r.ok) return;
  assertEquals(r.image.type, "image");
  assertEquals(r.image.mediaType, "image/png");
  assertEquals(r.image.label, "attachments/0-mock.png");
  assertEquals(decodeBase64(r.image.data), PNG_1X1);
  assertStringIncludes(r.summary, "1x1");
});

Deno.test("imageForModel: oversized bytes are rejected with a clear, actionable message", () => {
  const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
  big.set(pngHeader(1000, 1000));
  const r = imageForModel(big, "huge.png");
  assert(!r.ok);
  if (r.ok) return;
  assertStringIncludes(r.message, "huge.png");
  assertStringIncludes(r.message, "too large");
  assertStringIncludes(r.message, "resize");
});

Deno.test("imageForModel: oversized dimensions are rejected", () => {
  const r = imageForModel(pngHeader(MAX_IMAGE_DIMENSION + 1, 100), "tall.png");
  assert(!r.ok);
  if (r.ok) return;
  assertStringIncludes(r.message, `${MAX_IMAGE_DIMENSION + 1}x100`);
});

Deno.test("imageForModel: bytes that are not a supported image are rejected", () => {
  const r = imageForModel(new TextEncoder().encode("not an image"), "fake.png");
  assert(!r.ok);
});

// --- truncated files ---------------------------------------------------------
// The header alone can be valid while the file stops early (an interrupted
// download or copy). A provider rejects such an image and fails the request,
// so it is refused here with a message instead.

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const IEND = new Uint8Array([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
// SOI, APP0, SOF0, SOS + a little entropy data, EOI.
function jpegFile(width: number, height: number, withEoi = true): Uint8Array {
  const body = concat(jpegHeader(width, height), new Uint8Array([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0x00, 0x56]));
  return withEoi ? concat(body, new Uint8Array([0xff, 0xd9])) : body;
}
function webpFile(width: number, height: number, declaredExtra = 0): Uint8Array {
  const b = webpVp8xHeader(width, height);
  new DataView(b.buffer).setUint32(4, b.length - 8 + declaredExtra, true);
  return b;
}

Deno.test("imageForModel: a truncated PNG (valid IHDR, no IEND) is refused", () => {
  const truncated = PNG_1X1.slice(0, 40);
  assert(sniffImage(truncated), "the header alone still sniffs");
  const r = imageForModel(truncated, "cut.png");
  assert(!r.ok);
  if (r.ok) return;
  assertStringIncludes(r.message, "cut.png");
  assertStringIncludes(r.message, "truncated");
  assert(imageForModel(concat(pngHeader(10, 10), IEND), "whole.png").ok);
});

Deno.test("imageForModel: a JPEG without its EOI marker is refused; with it, accepted", () => {
  const r = imageForModel(jpegFile(100, 80, false), "cut.jpg");
  assert(!r.ok);
  if (!r.ok) assertStringIncludes(r.message, "truncated");
  assert(imageForModel(jpegFile(100, 80), "ok.jpg").ok);
  // Trailing zero padding after EOI is fine.
  assert(imageForModel(concat(jpegFile(100, 80), new Uint8Array(16)), "padded.jpg").ok);
});

Deno.test("imageForModel: a GIF must end with its 0x3B trailer", () => {
  const head = concat(gifHeader(10, 10), new Uint8Array([0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff]));
  assert(!imageForModel(concat(head, new Uint8Array([0x00, 0x2c])), "cut.gif").ok);
  assert(imageForModel(concat(head, new Uint8Array([0x00, 0x3b])), "ok.gif").ok);
});

Deno.test("imageForModel: a WebP shorter than its RIFF size is refused", () => {
  assert(!imageForModel(webpFile(10, 10, 100), "cut.webp").ok);
  assert(imageForModel(webpFile(10, 10), "ok.webp").ok);
});

Deno.test("MAX_IMAGE_DIMENSION is 2000px per side (Anthropic's many-images limit)", () => {
  assertEquals(MAX_IMAGE_DIMENSION, 2000);
  assert(!imageForModel(concat(pngHeader(2001, 100), IEND), "wide.png").ok);
  assert(imageForModel(concat(pngHeader(2000, 2000), IEND), "max.png").ok);
});
