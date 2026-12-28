import { assert } from "jsr:@std/assert";

const sqlText = await Deno.readTextFile(new URL("./V15__auto_review.sql", import.meta.url));

// A session or approval written before this migration must read as what it
// was: a session that waits for a human, and an approval a human decided.
Deno.test("V15 adds approval_mode defaulting to 'ask' and decided_by defaulting to 'human', additively", () => {
  assert(/ADD COLUMN IF NOT EXISTS approval_mode[^;]*NOT NULL DEFAULT 'ask'/.test(sqlText));
  assert(/ADD COLUMN IF NOT EXISTS decided_by[^;]*NOT NULL DEFAULT 'human'/.test(sqlText));
  assert(/ADD COLUMN IF NOT EXISTS review JSONB/.test(sqlText));
  for (const forbidden of [/\bDROP\b/i, /\bDELETE\b/i, /\bUPDATE\b/i]) {
    assert(!forbidden.test(sqlText), `V15 must be additive only: ${forbidden}`);
  }
});
