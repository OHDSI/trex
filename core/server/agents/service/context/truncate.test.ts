import { assert, assertEquals } from "jsr:@std/assert";
import { TRUNCATION_HEADER_OVERHEAD, truncateMiddle } from "./truncate.ts";

Deno.test("truncateMiddle passes short text through unchanged", () => {
  assertEquals(truncateMiddle("hello", 100), "hello");
});

Deno.test("truncateMiddle does not truncate at exact boundary", () => {
  const text = "x".repeat(100);
  assertEquals(truncateMiddle(text, 100), text);
});

Deno.test("truncateMiddle keeps first and last half verbatim", () => {
  const text = "A".repeat(50) + "B".repeat(900) + "C".repeat(50);
  const out = truncateMiddle(text, 100);
  assert(out.includes("A".repeat(50)), "head not retained");
  assert(out.includes("C".repeat(50)), "tail not retained");
  assert(!out.includes("B".repeat(900)), "middle not dropped");
});

Deno.test("truncateMiddle header reports original length and total line count", () => {
  const text = ("line\n").repeat(1000);
  const out = truncateMiddle(text, 100);
  assert(
    out.startsWith("Warning: truncated output (original length: 5000 chars, total lines: 1000)\n\n"),
    out.slice(0, 120),
  );
});

Deno.test("truncateMiddle counts a final unterminated line", () => {
  const text = "a\nb\n" + "c".repeat(500);
  const out = truncateMiddle(text, 100);
  assert(out.includes("total lines: 3)"), out.slice(0, 120));
});

Deno.test("truncateMiddle marks the cut inline with the dropped char count", () => {
  const text = "A".repeat(50) + "B".repeat(900) + "C".repeat(50);
  const out = truncateMiddle(text, 100);
  assert(out.includes("A".repeat(50) + "\n\n…900 chars truncated…\n\n" + "C".repeat(50)), out);
});

Deno.test("truncateMiddle bounds retained content, not returned string", () => {
  const text = "x".repeat(10_000);
  const out = truncateMiddle(text, 100);
  const retained = out.replace(/^Warning:[\s\S]*?\n\n/, "").replace(/\n\n…\d+ chars truncated…\n\n/, "");
  assertEquals(retained.length, 100);
});

Deno.test("truncateMiddle overhead stays within TRUNCATION_HEADER_OVERHEAD for large inputs", () => {
  const text = "y\n".repeat(5_000_000); // 10M chars, 5M lines
  const out = truncateMiddle(text, 100);
  assert(out.length - 100 <= TRUNCATION_HEADER_OVERHEAD, `overhead ${out.length - 100}`);
});
