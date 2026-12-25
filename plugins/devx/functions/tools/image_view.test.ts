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
