import { readAccountTokens, upsertAccount } from "./providers.ts";

interface Client {
  query(
    sql: string,
    args?: string[],
  ): Promise<{ rows: Record<string, string>[] }>;
}

export interface DatasetRequest {
  userId: string;
  slug: string;
  version: string;
}

export function isDatasetRequest(value: unknown): value is DatasetRequest {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return [v.userId, v.slug, v.version].every((s) =>
    typeof s === "string" && s.length <= 255 && /^[A-Za-z0-9._-]+$/.test(s)
  );
}

// Only the configured PhysioNet server ever receives upstream credentials.
// The caller supplies dataset identifiers, never URLs, tokens or provider IDs.
export async function checkPhysioNetAccess(
  client: Client,
  request: DatasetRequest,
  issuer: string,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const origin = new URL(issuer);
  if (
    origin.origin !== issuer ||
    (origin.protocol !== "https:" &&
      issuer !== "http://host.docker.internal:8000")
  ) {
    throw new Error("Invalid PhysioNet origin");
  }
  const url = new URL("/oauth/dataset-access/", issuer);
  url.searchParams.set("slug", request.slug);
  url.searchParams.set("version", request.version);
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
      if (response.status === 404) return false;
      throw new Error("PhysioNet unavailable");
    }
    const data = await response.json();
    if (typeof data?.has_access !== "boolean") {
      throw new Error("Invalid PhysioNet decision");
    }
    return data.has_access;
  };

  // Serialize refreshes against each other and new sign-ins. Never discard a
  // rotated refresh token because the subsequent dataset request failed.
  let accessToken: string;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'");
    const { rows } = await client.query(
      `SELECT a."accountId", p."clientId", p."clientSecret"
       FROM trexdb.account a JOIN trexdb.sso_provider p ON p.id = a."providerId"
       WHERE a."userId" = $1 AND p.id = 'physionet' AND p.enabled AND p.issuer = $2
       ORDER BY a."updatedAt" DESC NULLS LAST LIMIT 2 FOR UPDATE OF a`,
      [request.userId, issuer],
    );
    if (rows.length !== 1) {
      throw new Error("Missing or ambiguous PhysioNet identity");
    }
    const { accountId, clientId, clientSecret } = rows[0];
    const tokens = await readAccountTokens(client, "physionet", accountId);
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
    if (!tokens.refreshToken) throw new Error("PhysioNet sign-in required");
    const response = await send(issuer + "/oauth/token/", {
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
      throw new Error("PhysioNet refresh failed");
    }
    const data = await response.json();
    if (typeof data?.access_token !== "string" || !data.access_token) {
      throw new Error("Invalid refresh response");
    }
    accessToken = data.access_token;
    await upsertAccount(client, {
      providerId: "physionet",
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
    throw new Error("PhysioNet rejected refreshed credentials");
  }
  return decision;
}
