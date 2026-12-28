import { assert, assertEquals } from "jsr:@std/assert";
import { checksMenuGuard } from "./postChoice.ts";

function ledgerSql(decisions: Array<{ question: string; decision: string }> | Error) {
  return (_sql: string, _params?: unknown[]) =>
    decisions instanceof Error
      ? Promise.reject(decisions)
      : Promise.resolve({ rows: [{ decisions: decisions.map((x) => ({ at: "2026-12-22T00:00:00Z", ...x })) }] });
}

const CHECKS_MENU = [
  { label: "Code review", value: "code review" },
  { label: "Security review", value: "security review" },
  { label: "None — ship it", value: "none" },
];
const DESIGN_MENU = [
  { label: "Option A", value: "Option A: sidebar" },
  { label: "Option B", value: "Option B: toolbar" },
];

Deno.test("the checks menu is refused when the ledger says no PR", async () => {
  const r = await checksMenuGuard(ledgerSql([{ question: "Pull request", decision: "no PR" }]), "s1", CHECKS_MENU);
  assert(r);
  assertEquals(r!.posted, 0);
  assertEquals(r!.skipped, true);
});

Deno.test("the checks menu posts when nothing about PR/checks was settled", async () => {
  const r = await checksMenuGuard(ledgerSql([{ question: "follow-up window", decision: "365 days" }]), "s1", CHECKS_MENU);
  assertEquals(r, null);
});

Deno.test("other menus are never refused, even with a no-PR decision", async () => {
  const r = await checksMenuGuard(ledgerSql([{ question: "Pull request", decision: "no PR" }]), "s1", DESIGN_MENU);
  assertEquals(r, null);
});

Deno.test("a ledger read failure posts the menu rather than dropping the gate", async () => {
  const r = await checksMenuGuard(ledgerSql(new Error("db down")), "s1", CHECKS_MENU);
  assertEquals(r, null);
});

Deno.test("no sql/session (e.g. a non-authored context) posts as normal", async () => {
  assertEquals(await checksMenuGuard(undefined, "s1", CHECKS_MENU), null);
  assertEquals(await checksMenuGuard(ledgerSql([{ question: "PR", decision: "no" }]), undefined, CHECKS_MENU), null);
});
