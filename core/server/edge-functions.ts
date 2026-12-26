// Helpers for the /functions/v1 invoker in index.ts, kept apart from it so they
// can be tested without booting the server.
import { Buffer } from "node:buffer";

// Server variables every function receives when they are set. This is an allow
// list because the server environment mostly holds the server's own settings,
// and deployments add more under names that are not known here. Match exact
// names: SUPABASE_STORAGE_JWT_SECRET, for one, belongs to the storage service.
const SHARED_ENV_NAMES = [
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_DB_URL",
  "NODE_ENV",
  "PATH",
  "HOME",
  "TMPDIR",
  "TZ",
  "LANG",
  "LC_ALL",
];

/**
 * Environment of a function worker: the shared server variables, any others the
 * operator names in TREX_FUNCTIONS_ENV (comma-separated), then the generated
 * Supabase variables and stored secrets that those do not already set.
 */
export function functionEnv(
  serverEnv: Record<string, string>,
  supabaseEnv: [string, string][],
  secrets: [string, string][],
): [string, string][] {
  const extraNames = (serverEnv.TREX_FUNCTIONS_ENV ?? "").split(",").map((name) => name.trim());
  const shared = new Map<string, string>();
  for (const name of [...SHARED_ENV_NAMES, ...extraNames]) {
    if (serverEnv[name] !== undefined) shared.set(name, serverEnv[name]);
  }
  const envVars: [string, string][] = [...shared];
  for (const [key, value] of [...supabaseEnv, ...secrets]) {
    if (!shared.get(key)) envVars.push([key, value]);
  }
  return envVars;
}

/** The request body exactly as it was sent, or undefined when there is none. */
export async function readFunctionBody(req: any): Promise<Blob | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  }
  return chunks.length > 0 ? new Blob(chunks as BlobPart[]) : undefined;
}

export async function sendFunctionResponse(workerResponse: globalThis.Response, res: any): Promise<void> {
  res.status(workerResponse.status);
  workerResponse.headers.forEach((value: string, key: string) => {
    // Describes the worker's connection, not this one.
    if (key.toLowerCase() === "transfer-encoding") return;
    res.setHeader(key, value);
  });

  // Support streaming (SSE)
  const contentType = workerResponse.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const reader = workerResponse.body?.getReader();
    if (reader) {
      const pump = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) { res.end(); return; }
          res.write(value);
        }
      };
      pump().catch(() => res.end());
    } else {
      res.end();
    }
  } else {
    // Bytes, not text(): the body may be binary, or still compressed as its
    // content-encoding header says.
    res.send(Buffer.from(await workerResponse.arrayBuffer()));
  }
}
