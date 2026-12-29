import { readAccountTokens, upsertAccount } from "./providers.ts";

interface Client {
  query(
    sql: string,
    args?: string[],
  ): Promise<{ rows: Record<string, string>[] }>;
}

export interface ResourceRequest {
  userId: string;
  providerId: string;
  query: string;
}

export function isResourceRequest(value: unknown): value is ResourceRequest {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3 &&
    [v.userId, v.providerId].every((s) =>
      typeof s === "string" && s.length <= 255 && /^[A-Za-z0-9._-]+$/.test(s)
    ) && typeof v.query === "string" && v.query.length <= 16384;
}

interface Resource {
  issuer: string;
  endpoint: string;
  tokenEndpoint: string;
}

export function resourceConfig(
  raw: string | undefined,
  provider: string,
): Resource | undefined {
  if (!raw) return;
  try {
    const resources = JSON.parse(raw);
    if (!Object.hasOwn(resources, provider)) return;
    const { issuer, endpoint, tokenEndpoint } = resources[provider];
    for (const value of [issuer, endpoint, tokenEndpoint]) {
      if (typeof value !== "string") return;
      const url = new URL(value);
      if (
        url.username || url.password || url.hash || url.search ||
        (url.protocol !== "https:" &&
          url.origin !== "http://host.docker.internal:8000")
      ) return;
    }
    return { issuer, endpoint, tokenEndpoint };
  } catch {
    return;
  }
}

// Only deployment configuration selects the destination. The caller may
// supply query parameters for pagination, never a path or authorization.
export async function fetchResource(
  client: Client,
  request: ResourceRequest,
  config: Resource,
  send: typeof fetch = fetch,
) {
  const { issuer, endpoint, tokenEndpoint } = config;
  const url = new URL(endpoint);
  url.search = request.query;
  const signal = AbortSignal.timeout(8000);
  const check = async (token: string) => {
    const response = await send(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) return null;
      if (response.status === 404) return { status: 404, data: null };
      throw new Error("Provider unavailable");
    }
    return { status: 200, data: await response.json() };
  };

  // Serialize refreshes against each other and new sign-ins. Never discard a
  // rotated refresh token because the subsequent resource request failed.
  let accessToken: string;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'");
    const { rows } = await client.query(
      `SELECT a."accountId", p."clientId", p."clientSecret"
       FROM trexdb.account a JOIN trexdb.sso_provider p ON p.id = a."providerId"
       WHERE a."userId" = $1 AND p.id = $3 AND p.enabled AND p.issuer = $2
       ORDER BY a."updatedAt" DESC NULLS LAST LIMIT 2 FOR UPDATE OF a`,
      [request.userId, issuer, request.providerId],
    );
    if (rows.length !== 1) {
      throw new Error("Missing or ambiguous Provider identity");
    }
    const { accountId, clientId, clientSecret } = rows[0];
    const tokens = await readAccountTokens(
      client,
      request.providerId,
      accountId,
    );
    if (!tokens || tokens.userId !== request.userId) {
      throw new Error("Identity mismatch");
    }
    if (
      tokens.accessToken &&
      (!tokens.accessTokenExpiresAt ||
        tokens.accessTokenExpiresAt.getTime() > Date.now())
    ) {
      const decision = await check(tokens.accessToken);
      if (decision !== null) {
        await client.query("COMMIT");
        return decision;
      }
    }
    if (!tokens.refreshToken) throw new Error("Provider sign-in required");
    const response = await send(tokenEndpoint, {
      method: "POST",
      redirect: "error",
      signal,
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Provider refresh failed");
    }
    const data = await response.json();
    if (typeof data?.access_token !== "string" || !data.access_token) {
      throw new Error("Invalid refresh response");
    }
    accessToken = data.access_token;
    await upsertAccount(client, {
      providerId: request.providerId,
      accountId,
      userId: request.userId,
      accessToken,
      refreshToken: data.refresh_token || tokens.refreshToken,
      idToken: tokens.idToken ?? undefined,
      scope: data.scope ?? tokens.scope ?? undefined,
      accessTokenExpiresAt: Number.isFinite(data.expires_in)
        ? new Date(Date.now() + data.expires_in * 1000)
        : undefined,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  const decision = await check(accessToken);
  if (decision === null) {
    throw new Error("Provider rejected refreshed credentials");
  }
  return decision;
}
