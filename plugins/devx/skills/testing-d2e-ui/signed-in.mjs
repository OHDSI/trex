// Open the served d2e UI in Chromium, signed in — without the test password
// ever entering the browser.
//
//   import { openSignedIn } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
//   const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
//   ... drive the page, screenshot ...
//   await browser.close();
//
// Why the password stays out of the browser: a browser runs the page's own
// script, and that script — not the test — decides where a typed password is
// sent, through which redirects, and what it echoes back. Guarding that from
// outside is an arms race. So Node does the credential exchange itself and the
// browser only ever receives the resulting session cookie:
//
// 1. Node opens ONE TLS connection to the gateway and checks, on that same
//    connection, the chain against the local CA, the `localhost` hostname, and
//    the key against the gateway key verified at launch. Only then does it send
//    POST https://localhost:41100/trex/auth/v1/token?grant_type=password with
//    the password in the JSON body. Redirects are never followed: anything but
//    200 is a failure.
// 2. With the access token from that response, Node calls the same endpoint the
//    sign-in page uses next (POST /trex/auth/v1/sync-cookie), on a connection
//    checked the same way, and takes the session cookie it sets.
// 3. The browser gets that cookie for https://localhost:41100 only and
//    continues the sign-in flow the page was in (D2ELoginProviders.continueUrl,
//    the page's own logic). Nothing is typed into the page.
//
// The password and the access token never appear in an error, log or return
// value: failures report the step and an HTTP status, never a response body.
//
// Browser TLS: Chromium ignores the system trust store and there is no certutil
// here, so it is launched with an exception for the one verified gateway key,
// and the certificate it actually holds for the origin is checked against that
// key before the session cookie is handed to it.
//
// The login comes from the files the stack provisions, never from chat:
// /run/secrets/d2e-ui-test/{username,password} (root-only). The
// D2E_UI_TEST_*_FILE variables point there on trex but do not reach an agent's
// shell, so the fixed paths are the fallback.
import https from "node:https";
import tls from "node:tls";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// Playwright is installed globally in the image, not under /usr/src.
// Agent shells get only an env allowlist, so PLAYWRIGHT_BROWSERS_PATH may be missing
// even though the trex image ships the browsers. Playwright reads it at load time.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync("/usr/lib/playwright-browsers")) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = "/usr/lib/playwright-browsers";
}
const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");

const ORIGIN_HOST = "localhost", ORIGIN_PORT = 41100;
const GATEWAY_HOST = process.env.D2E_GATEWAY_HOST ?? "alp-caddy", GATEWAY_PORT = 443;
export const ORIGIN = `https://${ORIGIN_HOST}:${ORIGIN_PORT}`;
const AUTH_BASE = "/trex/auth/v1";

function readSecret(envName, fallback) {
  const file = process.env[envName] ?? fallback;
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`test credential not available at ${file} (${envName}); the devx stack provisions it`);
  }
}

// ---------------------------------------------------------------------------
// TLS

function caBundle() {
  for (const f of [process.env.D2E_LOCAL_CA_BUNDLE, "/etc/ssl/certs/ca-certificates.crt"]) {
    if (f && fs.existsSync(f)) return fs.readFileSync(f);
  }
  throw new Error("no CA bundle found (D2E_LOCAL_CA_BUNDLE or the system store)");
}

function spkiHash(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("base64");
}

/** Verify the gateway strictly (chain + hostname) and return its key's SHA-256 (base64). */
export function verifiedGatewayKey() {
  return new Promise((resolve, reject) => {
    const s = tls.connect(
      { host: GATEWAY_HOST, port: GATEWAY_PORT, servername: ORIGIN_HOST, ca: caBundle(), rejectUnauthorized: true },
      () => {
        const key = spkiHash(s.getPeerX509Certificate().publicKey);
        s.end();
        resolve(key);
      },
    );
    s.on("error", (e) => reject(new Error(`gateway TLS verification failed: ${e.message}`)));
  });
}

/**
 * POST to the gateway from Node over a connection that is checked — chain, the
 * `localhost` hostname, and the pinned key — in the same handshake that carries
 * the request. No redirect is followed; the body is never included in an error.
 */
function gatewayPost(path, { pinnedKey, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: GATEWAY_HOST,
        port: GATEWAY_PORT,
        servername: ORIGIN_HOST,
        method: "POST",
        path,
        headers: { host: `${ORIGIN_HOST}:${ORIGIN_PORT}`, ...headers },
        ca: caBundle(),
        rejectUnauthorized: true,
        agent: false, // a fresh connection, never one from a pool
        checkServerIdentity: (host, cert) => {
          const err = tls.checkServerIdentity(ORIGIN_HOST, cert);
          if (err) return err;
          const key = spkiHash(new crypto.X509Certificate(cert.raw).publicKey);
          if (key !== pinnedKey) return new Error("gateway key does not match the verified key");
          return undefined;
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", (e) => reject(new Error(`request to ${path.split("?")[0]} failed: ${e.message}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Launch Chromium with a certificate exception for the verified gateway key only. */
export async function launch() {
  const key = await verifiedGatewayKey();
  const browser = await chromium.launch({
    args: [
      "--no-sandbox",
      `--ignore-certificate-errors-spki-list=${key}`,
      `--host-resolver-rules=MAP ${ORIGIN_HOST}:${ORIGIN_PORT} ${GATEWAY_HOST}:${GATEWAY_PORT}`,
    ],
  });
  browser.d2eVerifiedKey = key;
  return browser;
}

/**
 * A page whose certificate can be checked. Network.getCertificate only returns
 * what a session observed during a navigation, so it is attached before the
 * page loads anything.
 */
export async function newWatchedPage(browser) {
  // An explicit context (not browser.newPage()), so helpers can open a second
  // page in the same signed-in session (see quietPage).
  const page = await (await browser.newContext()).newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  page.d2eCertSession = cdp;
  return page;
}

/** The certificate Chromium holds for the origin must carry the verified key. */
export async function assertBrowserHoldsVerifiedKey(page, expectedKey) {
  const cdp = page.d2eCertSession;
  if (!cdp) throw new Error("page was not opened with newWatchedPage(); cannot check its certificate");
  const { tableNames } = await cdp.send("Network.getCertificate", { origin: ORIGIN });
  if (!tableNames?.length) throw new Error(`Chromium holds no certificate for ${ORIGIN}`);
  const leaf = new crypto.X509Certificate(Buffer.from(tableNames[0], "base64"));
  if (spkiHash(leaf.publicKey) !== expectedKey) {
    throw new Error(`Chromium's certificate for ${ORIGIN} does not carry the verified key`);
  }
}

// ---------------------------------------------------------------------------
// Sign in

/** Turn a Set-Cookie header into a Playwright cookie bound to the origin. */
function toBrowserCookie(setCookie) {
  const [pair, ...attrs] = setCookie.split(";").map((p) => p.trim());
  const eq = pair.indexOf("=");
  const cookie = { name: pair.slice(0, eq), value: pair.slice(eq + 1), domain: ORIGIN_HOST, path: "/", secure: true, httpOnly: false, sameSite: "Lax" };
  for (const a of attrs) {
    const [k, ...v] = a.split("=");
    const key = k.toLowerCase(), val = v.join("=");
    if (key === "path") cookie.path = val || "/";
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "secure") cookie.secure = true;
    else if (key === "samesite") cookie.sameSite = ({ strict: "Strict", lax: "Lax", none: "None" })[val.toLowerCase()] ?? "Lax";
    else if (key === "max-age") cookie.expires = Math.floor(Date.now() / 1000) + Number(val);
    else if (key === "expires" && cookie.expires === undefined) cookie.expires = Math.floor(Date.parse(val) / 1000);
  }
  return cookie;
}

/**
 * Exchange the provisioned test login for a session, in Node. Returns only the
 * session cookies; the password and the access token stay in this function.
 */
async function sessionCookies(pinnedKey) {
  const username = readSecret("D2E_UI_TEST_USERNAME_FILE", "/run/secrets/d2e-ui-test/username");
  const password = readSecret("D2E_UI_TEST_PASSWORD_FILE", "/run/secrets/d2e-ui-test/password");
  const email = username.includes("@") ? username : `${username}@d2e.local`;

  const token = await gatewayPost(`${AUTH_BASE}/token?grant_type=password`, {
    pinnedKey,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (token.status !== 200) throw new Error(`sign-in refused: POST ${AUTH_BASE}/token answered ${token.status}`);
  let accessToken;
  try { accessToken = JSON.parse(token.body).access_token; } catch { /* reported below */ }
  if (typeof accessToken !== "string" || !accessToken) throw new Error("sign-in answered 200 without an access token");

  const sync = await gatewayPost(`${AUTH_BASE}/sync-cookie`, {
    pinnedKey,
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (sync.status < 200 || sync.status >= 300) throw new Error(`session start refused: POST ${AUTH_BASE}/sync-cookie answered ${sync.status}`);
  const setCookies = [].concat(sync.headers["set-cookie"] ?? []);
  if (!setCookies.length) throw new Error("session start set no cookie");
  return setCookies.map(toBrowserCookie);
}

/** Open `url` signed in as the provisioned test user. */
export async function openSignedIn(url, { serve } = {}) {
  const browser = await launch();
  try {
    const page = await newWatchedPage(browser);
    if (serve) await serveLocalBuilds(page.context(), serve);
    await signIn(browser, page, url);
    return { browser, page };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

/**
 * Serve your own build of an app to THIS browser context only, instead of the
 * shared served resources — nothing on disk or in the running stack changes, so
 * other users of the stack are unaffected. `serve` maps a URL path prefix on the
 * origin to a local build directory, e.g.
 *   { "/resources/concept-sets/": "<worktree>/plugins/ui/resources/concept-sets" }
 *   { "/d2e/portal/": "<worktree>/plugins/ui/resources/portal" }   // CRA portal
 * A file present in the build is served from it (no-store); a page navigation
 * under the prefix with no such file gets the build's index.html (SPA routes);
 * anything else goes to the stack as usual. Install it before the first
 * navigation (openSignedIn's `serve` option does).
 */
export async function serveLocalBuilds(context, serve) {
  for (const [prefix, dir] of Object.entries(serve)) {
    if (!/^\/[\w./-]*\/$/.test(prefix) || prefix.includes("..")) {
      throw new Error(`serve: "${prefix}" must be a path prefix like /resources/<app>/`);
    }
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`serve: build directory not found: ${dir}`);
    const root = fs.realpathSync(dir);
    const index = path.join(root, "index.html");
    await context.route(
      (u) => u.origin === ORIGIN && u.pathname.startsWith(prefix),
      async (route) => {
        const rel = decodeURIComponent(new URL(route.request().url()).pathname.slice(prefix.length));
        const file = path.resolve(root, rel);
        const inside = file === root || file.startsWith(root + path.sep);
        if (inside && fs.existsSync(file) && fs.statSync(file).isFile()) {
          return route.fulfill({ path: file, headers: { "cache-control": "no-store" } });
        }
        if (route.request().resourceType() === "document" && fs.existsSync(index)) {
          return route.fulfill({ path: index, headers: { "cache-control": "no-store" } });
        }
        return route.continue();
      },
    );
  }
}

/**
 * Navigate `page` (from newWatchedPage on a launch()ed browser) to `url` and, if
 * it lands on the sign-in page, start the session from Node. Exported so a test
 * can watch every browser request across the whole flow.
 */
export async function signIn(browser, page, url) {
  await page.goto(url, { waitUntil: "networkidle" });
  // The portal redirects to the sign-in page client-side, after the first load
  // settles; an already signed-in session never gets there.
  const onSignIn = await page
    .waitForURL((u) => u.pathname.startsWith("/d2e-login"), { timeout: 15000 })
    .then(() => true, () => false);
  if (onSignIn) {
    await assertBrowserHoldsVerifiedKey(page, browser.d2eVerifiedKey);
    // Where the sign-in page itself would continue: its own logic, no secret.
    const continueTo = await page.evaluate(() =>
      globalThis.D2ELoginProviders?.continueUrl?.(location.search) ?? null
    );
    if (!continueTo) throw new Error("the sign-in page did not expose where to continue (D2ELoginProviders.continueUrl)");
    const target = new URL(continueTo, ORIGIN);
    if (target.origin !== ORIGIN) throw new Error(`refusing to continue sign-in to another origin (${target.origin})`);

    const cookies = await sessionCookies(browser.d2eVerifiedKey);
    await page.context().addCookies(cookies);
    await page.goto(target.href, { waitUntil: "load" });
    if (new URL(page.url()).pathname.startsWith("/d2e-login")) {
      throw new Error("still on the sign-in page after the session was started");
    }
    // The portal finishes sign-in on its own /login and /login-callback pages
    // and then navigates by itself; let that settle so the caller's first
    // evaluate isn't cut off by it.
    await page
      .waitForURL((u) => !/\/login(-callback)?\/?$/.test(u.pathname), { timeout: 15000 })
      .catch(() => {});
    await page.waitForLoadState("load").catch(() => {});
  } else if ((await page.context().cookies(ORIGIN)).length === 0) {
    // A fresh browser has no session, so it must have been sent to sign in; not
    // seeing that within the wait means a slow redirect, not a signed-in page.
    throw new Error(`not redirected to the sign-in page within 15s and no session exists (now at ${new URL(page.url()).pathname})`);
  }
}

// ---------------------------------------------------------------------------
// Calling authenticated d2e routes as the signed-in portal

/**
 * The portal attaches `Authorization: Bearer …` to its API calls in JavaScript;
 * the session cookie alone gets 401. Take that header from one of the portal's
 * own requests to the origin. The token stays in memory — never print or
 * return it.
 */
export async function portalAuthorization(page, { timeout = 20000 } = {}) {
  if (page.d2ePortalAuth) return page.d2ePortalAuth;
  const auth = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off("request", onRequest);
      reject(new Error("the portal made no authenticated request to capture a session from"));
    }, timeout);
    const onRequest = (r) => {
      const a = r.headers()["authorization"];
      if (a && /^bearer /i.test(a) && new URL(r.url()).origin === ORIGIN) {
        clearTimeout(timer);
        page.off("request", onRequest);
        resolve(a);
      }
    };
    page.on("request", onRequest);
    page.goto(`${ORIGIN}/d2e/portal/`, { waitUntil: "load" }).catch(() => {});
  });
  page.d2ePortalAuth = auth;
  return auth;
}

/**
 * Call a same-origin d2e route as the signed-in portal would. `path` must be a
 * path on the origin (e.g. "/d2e/system-portal/dataset/list"). Returns
 * { status, body, servedFrom }; the token is attached inside the page and never
 * returned.
 *
 * `init.serveFrom` (dev stacks only): the absolute path of YOUR copy of the
 * plugin's root, e.g. "<worktree>/plugins/functions". trex then runs this one
 * request on that copy instead of the deployed code — nobody else is affected
 * — and says so in `servedFrom`. If `servedFrom` is not your path, your edit
 * did not run: report that, don't count the result. trex refuses (400/403)
 * rather than silently serving the deployed code when it can't honour it.
 */
export async function fetchAsPortal(page, path, init = {}) {
  const bad = () => new Error("fetchAsPortal takes a same-origin path such as /d2e/...");
  if (typeof path !== "string" || !path.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(path) || path.startsWith("//")) throw bad();
  const url = new URL(path, ORIGIN);
  if (url.origin !== ORIGIN) throw bad();
  if (new URL(page.url()).origin !== ORIGIN) throw new Error("fetchAsPortal: the page has left the portal origin");
  const { serveFrom, ...fetchInit } = init;
  if (serveFrom !== undefined && (typeof serveFrom !== "string" || !serveFrom.startsWith("/") || /[\u0000-\u001f\u007f]/.test(serveFrom))) {
    throw new Error("fetchAsPortal: serveFrom must be an absolute path to your copy of the plugin root");
  }
  const auth = await portalAuthorization(page);
  // Call from a quiet same-origin page: the portal page navigates by itself
  // after sign-in (login -> callback -> its default route), and a navigation
  // destroys an in-flight evaluate. A static file on the origin never does.
  const quiet = await quietPage(page);
  return quiet.evaluate(async ([u, i, a, origin, from]) => {
    if (location.origin !== origin) throw new Error("page is not on the portal origin");
    const headers = { ...(i.headers ?? {}), authorization: a, ...(from ? { "x-devx-serve-from": from } : {}) };
    const r = await fetch(u, { ...i, redirect: "error", headers });
    return { status: r.status, body: await r.text(), servedFrom: r.headers.get("x-devx-served-from") };
  }, [url.href, fetchInit, auth, ORIGIN, serveFrom ?? null]);
}

// A second page in the same signed-in context, parked on a static file of the
// origin (no scripts, so it never navigates). Cached per page; closed with it.
async function quietPage(page) {
  if (page.d2eQuietPage && !page.d2eQuietPage.isClosed()) return page.d2eQuietPage;
  const quiet = await page.context().newPage();
  const res = await quiet.goto(`${ORIGIN}/d2e/portal/robots.txt`, { waitUntil: "load" });
  if (!res || !res.ok() || new URL(quiet.url()).origin !== ORIGIN) {
    await quiet.close();
    throw new Error("fetchAsPortal: could not open a page on the portal origin");
  }
  page.once("close", () => quiet.close().catch(() => {}));
  page.d2eQuietPage = quiet;
  return quiet;
}
