import { assertEquals } from "jsr:@std/assert";
import { approvalPrompt, approvalSubject } from "./approval-prompt.ts";

Deno.test("approvalPrompt names the input's `what` when present", () => {
  const action = { toolName: "awaitApproval", input: { what: "the Last sign-in implementation plan" } };
  assertEquals(approvalPrompt(action), "Approve **the Last sign-in implementation plan**?");
  assertEquals(approvalPrompt(action, "slack"), "Approve *the Last sign-in implementation plan*?");
  assertEquals(approvalPrompt(action, "plain"), "Approve the Last sign-in implementation plan?");
});

Deno.test("approvalPrompt falls back to the tool name without a usable `what`", () => {
  assertEquals(approvalPrompt({ toolName: "delete_file", input: {} }), "Approve `delete_file`?");
  assertEquals(approvalPrompt({ toolName: "delete_file", input: { what: "   " } }), "Approve `delete_file`?");
  assertEquals(approvalPrompt({ toolName: "delete_file", input: { what: 42 } }), "Approve `delete_file`?");
  assertEquals(approvalPrompt({ toolName: "delete_file", input: "raw" }, "plain"), "Approve delete_file?");
  assertEquals(approvalPrompt(undefined), "Approve `action`?");
});

Deno.test("approvalSubject flattens whitespace, caps length, and the prompt strips emphasis markers", () => {
  assertEquals(approvalSubject({ what: " the\n  plan " }), "the plan");
  const long = approvalSubject({ what: "x".repeat(500) })!;
  assertEquals(long.length, 200);
  assertEquals(long.endsWith("..."), true);
  assertEquals(approvalPrompt({ toolName: "t", input: { what: "**bold** plan" } }), "Approve **bold plan**?");
});
