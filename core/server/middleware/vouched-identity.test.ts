import { assert, assertEquals, assertMatch, assertNotEquals, assertRejects } from "jsr:@std/assert";
import { isEngineAddressable, isPlaceholderAddress } from "../auth/engine-address.ts";
import {
  _resetVouchCacheForTest,
  readVouched,
  resolveVouchedUserId,
  type Vouched,
  vouchedEmail,
  type VouchStore,
} from "./vouched-identity.ts";

const jane: Vouched = { login: "jane", role: "user", issuer: "webapi" };

function headers(over: Record<string, string | string[] | undefined> = {}) {
  return {
    "x-trex-vouched-login": "jane",
    "x-trex-vouched-role": "user",
    "x-trex-vouched-issuer": "webapi",
    ...over,
  };
}

Deno.test("readVouched returns the triple", () => {
  assertEquals(readVouched(headers()), jane);
});

Deno.test("readVouched trims values", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-login": "  jane " })), jane);
});

Deno.test("readVouched takes the first value of a repeated header", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-role": ["user", "admin"] })), jane);
});

Deno.test("readVouched is null without a login", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-login": undefined })), null);
  assertEquals(readVouched(headers({ "x-trex-vouched-login": "   " })), null);
});

Deno.test("readVouched decodes a percent-encoded login", () => {
  assertEquals(
    readVouched(headers({ "x-trex-vouched-login": "m%C3%BCller%20a" }))?.login,
    "müller a",
  );
});

Deno.test("readVouched is null for a login that does not decode", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-login": "%E0%A4%A" })), null);
});

Deno.test("readVouched is null for an unknown role", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-role": "root" })), null);
  assertEquals(readVouched(headers({ "x-trex-vouched-role": undefined })), null);
});

Deno.test("readVouched is null without an issuer", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-issuer": undefined })), null);
});

Deno.test("readVouched is null for an issuer that is not a plain name", () => {
  assertEquals(readVouched(headers({ "x-trex-vouched-issuer": "web api@x" })), null);
});

Deno.test("vouchedEmail is a placeholder address the engine accepts", () => {
  const email = vouchedEmail({ login: "Jane Doe", role: "user", issuer: "webapi" });
  assertMatch(email, /^vouched-webapi-jane_doe-[0-9a-f]{8}@d2e\.local$/);
  assert(isEngineAddressable(email));
  assert(isPlaceholderAddress(email));
});

Deno.test("vouchedEmail keeps logins that slug alike apart", () => {
  assertNotEquals(
    vouchedEmail({ login: "Jane Doe", role: "user", issuer: "webapi" }),
    vouchedEmail({ login: "jane_doe", role: "user", issuer: "webapi" }),
  );
});

Deno.test("vouchedEmail does not depend on the role", () => {
  assertEquals(vouchedEmail(jane), vouchedEmail({ ...jane, role: "admin" }));
});

Deno.test("vouchedEmail survives a login made only of odd characters", () => {
  const email = vouchedEmail({ login: "@@..", role: "user", issuer: "webapi" });
  assert(isEngineAddressable(email), email);
});

function fakeStore(existing: Record<string, string> = {}) {
  const rows = new Map(Object.entries(existing));
  const created: Array<{ email: string; name: string; userMetadata: Record<string, unknown> }> = [];
  const store: VouchStore = {
    findUserIdByEmail: (email) => Promise.resolve(rows.get(email) ?? null),
    createUser: async (input) => {
      await new Promise((r) => setTimeout(r, 5));
      created.push(input);
      const id = `id-${created.length}`;
      rows.set(input.email, id);
      return id;
    },
  };
  return { store, created, rows };
}

Deno.test("a new login is created once, as a plain user", async () => {
  _resetVouchCacheForTest();
  const { store, created } = fakeStore();
  const id = await resolveVouchedUserId({ ...jane, role: "admin" }, store);
  assertEquals(id, "id-1");
  assertEquals(created.length, 1);
  assertEquals(created[0].email, vouchedEmail(jane));
  assertEquals(created[0].name, "jane");
  assertEquals(created[0].userMetadata, { vouched: { issuer: "webapi", login: "jane" } });
});

Deno.test("an existing login is found, not created", async () => {
  _resetVouchCacheForTest();
  const { store, created } = fakeStore({ [vouchedEmail(jane)]: "id-existing" });
  assertEquals(await resolveVouchedUserId(jane, store), "id-existing");
  assertEquals(created.length, 0);
});

Deno.test("two first requests for one login create one user", async () => {
  _resetVouchCacheForTest();
  const { store, created } = fakeStore();
  const [a, b] = await Promise.all([
    resolveVouchedUserId(jane, store),
    resolveVouchedUserId(jane, store),
  ]);
  assertEquals(a, b);
  assertEquals(created.length, 1);
});

Deno.test("a later request does not ask the store again", async () => {
  _resetVouchCacheForTest();
  const { store } = fakeStore();
  let lookups = 0;
  const counting: VouchStore = {
    ...store,
    findUserIdByEmail: (e) => {
      lookups++;
      return store.findUserIdByEmail(e);
    },
  };
  await resolveVouchedUserId(jane, counting);
  await resolveVouchedUserId(jane, counting);
  assertEquals(lookups, 1);
});

Deno.test("a remembered login is asked about again after a minute", async () => {
  // So a user banned or deleted in trex stops being served without a restart.
  _resetVouchCacheForTest();
  const { store } = fakeStore();
  let lookups = 0;
  const counting: VouchStore = {
    ...store,
    findUserIdByEmail: (e) => {
      lookups++;
      return store.findUserIdByEmail(e);
    },
  };
  let now = 1_000_000;
  await resolveVouchedUserId(jane, counting, () => now);
  now += 59_000;
  await resolveVouchedUserId(jane, counting, () => now);
  assertEquals(lookups, 1);
  now += 2_000;
  await resolveVouchedUserId(jane, counting, () => now);
  assertEquals(lookups, 2);
});

Deno.test("losing a create race to another process resolves to the winner's row", async () => {
  _resetVouchCacheForTest();
  const { rows } = fakeStore();
  const store: VouchStore = {
    findUserIdByEmail: (email) => Promise.resolve(rows.get(email) ?? null),
    createUser: (input) => {
      rows.set(input.email, "id-winner");
      return Promise.reject(new Error("duplicate key value violates unique constraint"));
    },
  };
  assertEquals(await resolveVouchedUserId(jane, store), "id-winner");
});

Deno.test("a create failure with no row to fall back on is reported and not cached", async () => {
  _resetVouchCacheForTest();
  let fail = true;
  const { store } = fakeStore();
  const flaky: VouchStore = {
    ...store,
    createUser: (input) => fail ? Promise.reject(new Error("db down")) : store.createUser(input),
  };
  await assertRejects(() => resolveVouchedUserId(jane, flaky), Error, "db down");
  fail = false;
  assertEquals(await resolveVouchedUserId(jane, flaky), "id-1");
});
