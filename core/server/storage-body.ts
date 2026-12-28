// Object uploads: an empty body is an empty object, not a missing JSON payload.
const UPLOAD_PATH =
  /^\/storage-api\/(?:object\/(?!(?:list|list-v2|copy|move|sign|info|upload)\/)[^/]+\/.|upload\/resumable(?:\/|$)|s3(?:\/|$))/;
const SIGNED_UPLOAD_PATH = "/storage-api/object/upload/sign/";

/**
 * Reads the request body as it was sent, still compressed or chunk-signed if
 * its headers say so. Returns null when it is larger than `limit`.
 */
export async function readStorageBody(req: any, limit: number): Promise<Uint8Array | null> {
  // The stream of a request without a body may never end.
  if (req.method === "GET" || req.method === "HEAD") return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // An oversized body is still read to its end, so that the client gets the response.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) chunks.length = 0;
    else chunks.push(chunk);
  }
  if (size > limit) return null;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/** The JSON to send for a request that left out a body its endpoint needs, if any. */
export function defaultStorageBody(method: string, path: string, contentType: string | null): string | undefined {
  if (method === "GET" || method === "HEAD") return undefined;
  const pathname = path.split("?")[0];
  // The Supabase CLI lists objects with an empty POST.
  if (pathname.startsWith("/storage-api/object/list/")) return JSON.stringify({ prefix: "", limit: 100, offset: 0 });
  const isUpload = (method === "POST" || method === "PUT") && UPLOAD_PATH.test(pathname) ||
    method === "PUT" && pathname.startsWith(SIGNED_UPLOAD_PATH);
  return contentType?.includes("application/json") && !isUpload ? "{}" : undefined;
}
