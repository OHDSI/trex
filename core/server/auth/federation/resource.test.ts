import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
  _resetDekCache,
  _setDekForTests,
  decryptWithDek,
  encryptWithDek,
} from "../dek.ts";
import {
  fetchResource,
  isResourceRequest,
  resourceConfig,
} from "./resource.ts";

const request = {
  userId: "user-1",
  providerId: "physionet",
  query: "slug=demowave&version=1.0",
};
const origin = "https://physionet.org";

const config = {
  issuer: origin,
  endpoint: origin + "/oauth/dataset-access/",
  tokenEndpoint: origin + "/oauth/token/",
};
async function fixture(providerId = request.providerId, issuer = origin) {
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
        assertEquals(args, [request.userId, issuer, providerId]);
        return Promise.resolve({ rows: links });
      }
      if (sql.includes("SELECT")) {
        assertEquals(args, [providerId, link.accountId]);
        return Promise.resolve({ rows: [account] });
      }
      if (sql.includes("INSERT")) writes.push(args);
      return Promise.resolve({ rows: [] });
    },
  };
  return { client, links, writes };
}

Deno.test("a service can ask for a dataset decision, never supply a destination", () => {
  assertEquals(isResourceRequest(request), true);
  for (
    const providerId of ["", null, "https://example.org", "a&version=b", 1]
  ) {
    assertEquals(isResourceRequest({ ...request, providerId }), false);
  }
});

Deno.test("PhysioNet denies a missing dataset and distinguishes outages from denial", async () => {
  const { client, links } = await fixture();
  try {
    for (const allowed of [true, false]) {
      const result = await fetchResource(
        client,
        request,
        config,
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
            Response.json({ has_access: allowed }),
          );
        },
      );
      assertEquals(result, { status: 200, data: { has_access: allowed } });
    }
    const run = (response: Response) =>
      fetchResource(
        client,
        request,
        config,
        () => Promise.resolve(response),
      );
    assertEquals(await run(new Response(null, { status: 404 })), {
      status: 404,
      data: null,
    });
    await assertRejects(() => run(new Response(null, { status: 503 })));
    await assertRejects(() => run(new Response("invalid")));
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
    const result = await fetchResource(
      client,
      request,
      config,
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
    assertEquals(result, { status: 200, data: { has_access: true } });
    assertEquals(calls, 3);
    assertEquals(writes.length, 1);
    assertEquals(await decryptWithDek(writes[0][4]), "a2");
    assertEquals(await decryptWithDek(writes[0][5]), "r2");
    assertEquals(await decryptWithDek(writes[0][8]), "id");
  } finally {
    _resetDekCache();
  }
});

Deno.test("resources require explicit, secure per-provider configuration", () => {
  const raw = JSON.stringify({ example: config });
  assertEquals(resourceConfig(raw, "example"), config);
  for (const key of ["other", "constructor", "__proto__"]) {
    assertEquals(resourceConfig(raw, key), undefined);
  }
  for (
    const endpoint of [
      "http://example.org",
      "https://user@evil.invalid",
      "invalid",
    ]
  ) {
    assertEquals(
      resourceConfig(
        JSON.stringify({ example: { ...config, endpoint } }),
        "example",
      ),
      undefined,
    );
  }
  assertEquals(
    isResourceRequest({ ...request, url: "https://example.org" }),
    false,
  );
});

Deno.test("Graph continuation query stays on the configured endpoint", async () => {
  const issuer = "https://login.microsoftonline.com/tenant/v2.0";
  const endpoint = "https://graph.microsoft.com/v1.0/me/memberOf";
  const { client } = await fixture("entra", issuer);
  try {
    const query = "$skiptoken=a%2Bb%3D";
    const result = await fetchResource(client, {
      userId: request.userId,
      providerId: "entra",
      query,
    }, {
      issuer,
      endpoint,
      tokenEndpoint:
        "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
    }, (url) => {
      assertEquals(String(url), endpoint + "?" + query);
      return Promise.resolve(Response.json({ value: [] }));
    });
    assertEquals(result, { status: 200, data: { value: [] } });
  } finally {
    _resetDekCache();
  }
});
