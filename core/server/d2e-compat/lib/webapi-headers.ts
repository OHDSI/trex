import { requestActor } from "./actor.ts";

const sessions = new WeakMap<object, string>();

export function bindWebApiSession(request: object, jwt: string): void {
  sessions.set(request, jwt);
}

const stripped = new Set([
  "host", "content-length", "transfer-encoding", "accept-encoding",
  "authorization", "proxy-authorization", "cookie", "x-api-key", "apikey",
  "x-user-id", "x-user-role", "bearer",
]);

// WebAPI gives X-API-KEY precedence over a session. Select exactly one
// credential here so an IdP user cannot accidentally run as an API client.
export function webApiHeaders(request: {
  headers: Record<string, string | string[] | undefined>;
}): Headers | null {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    const key = name.toLowerCase();
    if (!value || stripped.has(key) || key.startsWith("x-trex-vouched-")) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const session = sessions.get(request);
  if (requestActor(request)) {
    if (!session) return null;
    headers.set("Authorization", `Bearer ${session}`);
  } else {
    if (session || request.headers.authorization !== undefined) return null;
    const key = request.headers["x-api-key"];
    if (typeof key === "string") headers.set("X-API-KEY", key);
  }
  return headers;
}
