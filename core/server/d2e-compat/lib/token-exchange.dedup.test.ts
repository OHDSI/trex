import { assertEquals } from "jsr:@std/assert";
import { getWebApiToken } from "./token-exchange.ts";

const alice = { issuer: "https://idp.example", subject: "user-a" };
const bob = { ...alice, subject: "user-b" };

/** Replaces fetch, counting openidDirect calls and holding them open on demand. */
function stubFetch(opts: { hold?: boolean } = {}) {
  // EVERY held call is released, not just the last. Releasing one would leave
  // the others pending forever without the fix, and the test would hang instead
  // of failing -- a hang in CI says far less than an assertion does.
  const pending: Array<() => void> = [];
  let holding = opts.hold;
  const state = {
    calls: 0,
    release() {
      holding = false;
      pending.splice(0).forEach((r) => r());
    },
  };
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = typeof url === "string" ? url : (url as Request).url ?? String(url);
    if (!u.includes("openidDirect")) return Promise.resolve(new Response("{}", { status: 200 }));
    state.calls++;
    const body = JSON.stringify({ jwt: "webapi-jwt" });
    const respond = () => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    if (!holding) return Promise.resolve(respond());
    return new Promise<Response>((resolve) => { pending.push(() => resolve(respond())); });
  }) as unknown as typeof fetch;
  return { state, restore: () => { globalThis.fetch = original; } };
}

// THE BUG. openidDirect rewrites webapi.SEC_USER_ROLE, so two at once for one
// user means the second deletes nothing and WebAPI answers 500 with
// ObjectOptimisticLockingFailureException. Atlas asks /vocabulary/{key}/info
// for every source at once -- 16 on develop -- so this was not a rare race.
Deno.test("concurrent callers with the same token share a single exchange", async () => {
  const f = stubFetch({ hold: true });
  try {
    const token = "token-a";
    const all = Promise.all(Array.from({ length: 16 }, () => getWebApiToken(alice, token)));
    await new Promise((r) => setTimeout(r, 20)); // let them all arrive
    f.state.release();
    const results = await all;

    assertEquals(f.state.calls, 1, "16 concurrent callers must cause exactly one exchange");
    assertEquals(results.map((r) => r.jwt), Array(16).fill("webapi-jwt"), "every caller gets the token");
  } finally {
    f.restore();
  }
});

// Different users must not be collapsed into one another's exchange.
Deno.test("different subjects exchange independently", async () => {
  const f = stubFetch();
  try {
    await Promise.all([getWebApiToken(alice, "token-a"), getWebApiToken(bob, "token-b")]);
    assertEquals(f.state.calls, 2);
  } finally {
    f.restore();
  }
});

// Sequential calls must still exchange: the map holds a promise only while it
// is unresolved, so a role change takes effect on the next call as before.
Deno.test("a later call exchanges again rather than reusing a finished one", async () => {
  const f = stubFetch();
  try {
    await getWebApiToken(alice, "token-a");
    await getWebApiToken(alice, "token-a");
    assertEquals(f.state.calls, 2);
  } finally {
    f.restore();
  }
});

// A failure must not be latched: the next caller has to be able to try again.
Deno.test("a failed exchange is not cached as a rejection", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = typeof url === "string" ? url : (url as Request).url ?? String(url);
    if (!u.includes("openidDirect")) return Promise.resolve(new Response("{}", { status: 200 }));
    calls++;
    return Promise.resolve(new Response("boom", { status: 500 }));
  }) as unknown as typeof fetch;
  try {
    assertEquals(await getWebApiToken(alice, "token-a"), { status: 502, jwt: null });
    assertEquals(await getWebApiToken(alice, "token-a"), { status: 502, jwt: null });
    assertEquals(calls, 2, "the second caller must retry, not inherit the first failure");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("same login serializes role writes but isolates tokens, sessions and issuers", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  globalThis.fetch = async (_, init) => {
    const token = new Headers(init?.headers).get("authorization")!;
    calls.push(token);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    return Response.json({ jwt: token.slice(7) + "-session" });
  };
  try {
    const results = await Promise.all([
      getWebApiToken(alice, "one"),
      getWebApiToken(alice, "changed-grants"),
      getWebApiToken({ ...alice, sessionId: "device2" }, "two"),
      getWebApiToken({ ...alice, issuer: "https://other.example" }, "three"),
      getWebApiToken({ ...alice, subject: "USER-A" }, "four"),
      getWebApiToken(alice, "changed-grants"),
    ]);
    assertEquals(peak, 1);
    assertEquals(calls.length, 5);
    assertEquals(results.map((r) => r.jwt), [
      "one-session", "changed-grants-session", "two-session",
      "three-session", "four-session", "changed-grants-session",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
