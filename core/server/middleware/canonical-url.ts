import type { NextFunction, Request, Response } from "express";

const UNRESERVED = /%(?:2[DdEe]|3\d|4[1-9A-Fa-f]|5[0-9AaFf]|6[1-9A-Fa-f]|7[0-9AaEe])/g;

/**
 * One spelling per path: percent-encoded unreserved characters are decoded
 * (RFC 3986 6.2.2.2), then dot segments and backslashes are resolved the way
 * `new URL` does. Encoded separators (%2F, %5C) are data and stay encoded.
 * The query string is passed through untouched.
 */
export function canonicalUrl(url: string): string {
  // Absolute-form request target (RFC 9112 3.2.2) → origin-form.
  if (/^https?:\/\//i.test(url)) {
    const slash = url.search(/(?<=^https?:\/\/[^/?#]*)[/?#]/i);
    const rest = slash < 0 ? "" : url.slice(slash);
    url = rest.startsWith("/") ? rest : `/${rest}`;
  }
  if (!url.startsWith("/")) return url; // "*" (OPTIONS)
  const end = url.search(/[?#]/);
  const rawPath = end < 0 ? url : url.slice(0, end);
  const query = end < 0 ? "" : url.slice(end).replace(/#.*$/, "");
  const decoded = rawPath.replace(UNRESERVED, decodeURIComponent);
  return new URL(`http://localhost${decoded}`).pathname + query;
}

// The characters net/http and nginx accept in a Host header. Anything else
// ("/", "?", "#", "@") would change the URL the proxies build from it.
const VALID_HOST = /^[A-Za-z0-9!$%&'()*+,\-.:;=[\]_~]*$/;

/**
 * Must be the first middleware. Routes and gates match `req.path`, while the
 * worker proxies build a new URL from protocol + host + originalUrl; both have
 * to describe the same resource.
 */
export function canonicalRequest(req: Request, res: Response, next: NextFunction) {
  if (!VALID_HOST.test(req.headers.host ?? "")) {
    res.status(400).json({ error: "Invalid Host header" });
    return;
  }
  const proto = String(req.headers["x-forwarded-proto"] ?? "");
  if (proto && !/^[a-z][a-z0-9+.-]*$/i.test(proto.split(",")[0].trim())) {
    delete req.headers["x-forwarded-proto"];
  }
  let url: string;
  try {
    url = canonicalUrl(req.url);
  } catch {
    res.status(400).json({ error: "Invalid request path" });
    return;
  }
  if (url !== req.url) {
    req.url = url;
    (req as { originalUrl: string }).originalUrl = url;
  }
  next();
}

/**
 * Whether a studio request may reach the sidecar's API. Next.js decodes and
 * tidies paths itself, so this compares the most-decoded form; anything that
 * cannot be decoded counts as an API path.
 */
export function isStudioApiPath(path: string): boolean {
  let p = path;
  try {
    for (let i = 0; i < 5; i++) {
      const next = decodeURIComponent(p);
      if (next === p) break;
      p = next;
    }
    p = new URL(`http://localhost${p.replace(/[\\/]+/g, "/").replace(/[?#]/g, "_")}`).pathname;
  } catch {
    return true;
  }
  return /^\/plugins\/trex\/studio\/api(\/|$)/i.test(p);
}

/** Admin users and the service role; everyone else is turned away. */
export function requireAdmin(description: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    // deno-lint-ignore no-explicit-any
    const role = (req as any).pgSettings?.["app.user_role"];
    if (role === "admin") return next();
    res.status(role ? 403 : 401).json({
      error: role ? "forbidden" : "not_authenticated",
      error_description: description,
    });
  };
}
