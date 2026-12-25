// From the repo root: deno test --no-check --allow-all --node-modules-dir=none plugins/devx/functions/tools/playwright_screenshot.test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { browserScreenshotTool, screenshotResult } from "./playwright.ts";

const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const helperOutput = (screenshot: string) => ({
  ok: true,
  url: "http://localhost:3000/",
  title: "Home",
  screenshot,
  text: "Welcome",
  styles: [{ selector: "h1", tag: "h1", fontSize: "32px", fontFamily: "Inter", color: "red", backgroundColor: "white", padding: "0", margin: "0", display: "block", width: 100, height: 40 }],
});

async function inWorkspace(fn: (ws: string) => Promise<void>) {
  const ws = await Deno.makeTempDir({ prefix: "pw_shot_" });
  try {
    await fn(ws);
  } finally {
    await Deno.remove(ws, { recursive: true });
  }
}

Deno.test("screenshotResult: saves the PNG in the scratch dir, keeps the text, and returns the image", async () => {
  await inWorkspace(async (ws) => {
    const r = await screenshotResult(helperOutput(PNG_1X1_B64), ws, 1700000000000);
    assertStringIncludes(r.text, "Screenshot captured: http://localhost:3000/ (Home)");
    assertStringIncludes(r.text, "Welcome");
    assertStringIncludes(r.text, "h1 (h1): font=32px");
    const rel = ".devx-tmp/screenshots/screenshot-1700000000000.png";
    assertStringIncludes(r.text, rel);
    const saved = await Deno.readFile(`${ws}/${rel}`);
    assertEquals(saved.length, 70);
    assert(r.image);
    assertEquals(r.image!.mediaType, "image/png");
    assertEquals(r.image!.data, PNG_1X1_B64);
    assertEquals(r.image!.label, rel);
  });
});

Deno.test("screenshotResult: an oversized screenshot is saved but not attached, with the reason in the text", async () => {
  await inWorkspace(async (ws) => {
    // A PNG header claiming 1280x9000 (a long full-page capture).
    const b = new Uint8Array(33);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(b.buffer).setUint32(16, 1280);
    new DataView(b.buffer).setUint32(20, 9000);
    const b64 = btoa(String.fromCharCode(...b));
    const r = await screenshotResult(helperOutput(b64), ws, 1);
    assertEquals(r.image, undefined);
    assertStringIncludes(r.text, "too large to view");
    assertStringIncludes(r.text, "full_page");
  });
});

Deno.test("screenshotResult: a helper result without a screenshot still returns the text", async () => {
  await inWorkspace(async (ws) => {
    const r = await screenshotResult({ ...helperOutput(""), screenshot: undefined }, ws, 1);
    assertEquals(r.image, undefined);
    assertStringIncludes(r.text, "Welcome");
  });
});

Deno.test("BrowserScreenshot has a rich entry for the agents loop and says it returns an image", () => {
  // deno-lint-ignore no-explicit-any
  assertEquals(typeof (browserScreenshotTool as any).executeRich, "function");
  assertStringIncludes(browserScreenshotTool.description, "image");
});
