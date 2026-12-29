import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
  _resetDekCache,
  _setDekForTests,
  decryptWithDek,
  encryptWithDek,
} from "../dek.ts";
import { checkPhysioNetAccess, isDatasetRequest } from "./physionet.ts";

const request = { userId: "user-1", slug: "demowave", version: "1.0" };
const origin = "https://physionet.org";

async function fixture() {
  _setDekForTests(crypto.getRandomValues(new Uint8Array(32)));
  const link = {
    accountId: "account",
    clientId: "client",
    clientSecret: "secret",
  };
  const account = {
    userId: request.userId,
    accessToken: await encryptWithDek("access"),
    refreshToken: await encryptWithDek("refresh"),
    idToken: await encryptWithDek("id"),
  };
  const links = [link];
  const writes: string[][] = [];
  const client = {
    query(sql: string, args: string[] = []) {
      if (sql.includes("FOR UPDATE")) {
        assertEquals(args, [request.userId, origin]);
        return Promise.resolve({ rows: links });
      }
      if (sql.includes("SELECT")) {
        assertEquals(args, ["physionet", link.accountId]);
        return Promise.resolve({ rows: [account] });
      }
      if (sql.includes("INSERT")) writes.push(args);
      return Promise.resolve({ rows: [] });
    },
  };
  return { client, links, writes };
}

Deno.test("a service can ask for a dataset decision, never supply a destination", () => {
  assertEquals(isDatasetRequest(request), true);
  for (const slug of ["", null, "https://example.org", "a&version=b", 1]) {
    assertEquals(isDatasetRequest({ ...request, slug }), false);
  }
});

Deno.test("PhysioNet denies a missing dataset and distinguishes outages from denial", async () => {
  const { client, links } = await fixture();
  try {
    for (const allowed of [true, false]) {
      const result = await checkPhysioNetAccess(
        client,
        request,
        origin,
        (url, opts) => {
          assertEquals(
            String(url),
            origin + "/oauth/dataset-access/?slug=demowave&version=1.0",
          );
          assertEquals(opts?.redirect, "error");
          assertEquals(
            new Headers(opts?.headers).get("Authorization"),
            "Bearer access",
          );
          return Promise.resolve(
            Response.json({ has_access: allowed, private: "discard" }),
          );
        },
      );
      assertEquals(result, allowed);
    }
    const run = (response: Response) =>
      checkPhysioNetAccess(
        client,
        request,
        origin,
        () => Promise.resolve(response),
      );
    assertEquals(await run(new Response(null, { status: 404 })), false);
    await assertRejects(() => run(new Response(null, { status: 503 })));
    await assertRejects(() => run(Response.json({ has_access: "false" })));
    links.push(links[0]);
    await assertRejects(
      () => run(Response.json({ has_access: true })),
      Error,
      "ambiguous",
    );
    links.length = 0;
    await assertRejects(
      () => run(Response.json({ has_access: true })),
      Error,
      "Missing",
    );
  } finally {
    _resetDekCache();
  }
});

Deno.test("401 rotates encrypted tokens once and preserves the upstream ID token", async () => {
  const { client, writes } = await fixture();
  let calls = 0;
  try {
    const result = await checkPhysioNetAccess(
      client,
      request,
      origin,
      (url, opts) => {
        calls++;
        if (calls === 1) {
          return Promise.resolve(new Response(null, { status: 401 }));
        }
        if (calls === 2) {
          assertEquals(String(url), origin + "/oauth/token/");
          assertEquals(opts?.redirect, "error");
          assertEquals(
            (opts?.body as URLSearchParams).get("refresh_token"),
            "refresh",
          );
          return Promise.resolve(
            Response.json({ access_token: "a2", refresh_token: "r2" }),
          );
        }
        assertEquals(
          new Headers(opts?.headers).get("Authorization"),
          "Bearer a2",
        );
        return Promise.resolve(Response.json({ has_access: true }));
      },
    );
    assertEquals(result, true);
    assertEquals(calls, 3);
    assertEquals(writes.length, 1);
    assertEquals(await decryptWithDek(writes[0][4]), "a2");
    assertEquals(await decryptWithDek(writes[0][5]), "r2");
    assertEquals(await decryptWithDek(writes[0][8]), "id");
  } finally {
    _resetDekCache();
  }
});
