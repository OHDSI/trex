// Open the served d2e UI in Chromium, signed in, without weakening TLS and
// without letting the test password go anywhere but the sign-in call.
//
//   import { openSignedIn } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
//   const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
//   ... drive the page, screenshot ...
//   await browser.close();
//
// What it guarantees, so a test does not have to re-derive it:
//
// - Routing. https://localhost:41100 is the user-facing origin, but inside this
//   container nothing listens there: the gateway is alp-caddy:443. Chromium
//   resolves the origin to it, so SNI, Host and every redirect stay on the real
//   origin.
//
// - TLS, strictly, with an exclusive pin. The gateway is verified in Node
//   against the local CA bundle (chain AND hostname) and its key recorded.
//   Chromium ignores the system trust store and there is no certutil here, so
//   it is launched with an exception for that one key. An exception is not an
//   exclusive pin — Chromium would still accept some other certificate it
//   already trusts — so before the password is typed, and again right before it
//   is submitted, the certificate Chromium actually holds for the origin must
//   carry the verified key, or nothing is sent.
//
// - Where the password goes (guardSecret). While signing in, every request hop
//   is paused through Chrome's own interception (CDP Fetch; page.route sees only
//   a request's first URL, so it would miss redirects). A request carrying the
//   password in ANY form — body, URL or header, raw or encoded — goes through
//   only as POST https://localhost:41100/trex/auth/v1/token with the password in
//   the body alone. That call is also held at the response stage: a 3xx is
//   refused before Chromium can follow it (a 307/308 would re-send the body),
//   and the guard stays armed until every such call has its final response.
//   Anything else is failed before it leaves the browser and the run fails.
//
// - The password never appears in an error, log or return value. Messages name
//   a destination with every encoded form of the password scrubbed, withhold
//   any path that carries it, never include a query string, and scrub the
//   sign-in page's own alert text before quoting it.
//
// - The login itself comes from the files the stack provisions, never from chat:
//   /run/secrets/d2e-ui-test/{username,password} (root-only). The
//   D2E_UI_TEST_*_FILE variables point there on trex but do not reach an agent's
//   shell, so the fixed paths are the fallback.
import tls from "node:tls";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";

// Playwright is installed globally in the image, not under /usr/src.
const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");

const ORIGIN_HOST = "localhost", ORIGIN_PORT = 41100;
const GATEWAY_HOST = process.env.D2E_GATEWAY_HOST ?? "alp-caddy", GATEWAY_PORT = 443;
// The one place the password may be sent.
export const SIGN_IN_ORIGIN = `https://${ORIGIN_HOST}:${ORIGIN_PORT}`;
export const SIGN_IN_PATH = "/trex/auth/v1/token";

// ---------------------------------------------------------------------------
// Secrets: every form they can take, so checks and redaction cover them all.

function secretForms(secret) {
  const forms = new Set([secret, encodeURIComponent(secret), encodeURI(secret), escape(secret)]);
  for (const f of [...forms]) {
    forms.add(f.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    forms.add(f.replace(/%20/gi, "+"));
  }
  forms.add(Buffer.from(secret, "utf8").toString("base64"));
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

export function containsSecret(text, secret) {
  const t = String(text);
  return secretForms(secret).some((f) => t.includes(f));
}

export function redactSecret(text, secret) {
  let out = String(text);
  for (const f of secretForms(secret)) out = out.split(f).join("[redacted]");
  return out;
}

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

/** Launch Chromium with an exception for the verified gateway key only. */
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
 * A page whose certificate can be checked later. Network.getCertificate only
 * returns what a session observed during a navigation, so the session is
 * attached BEFORE the page loads anything.
 */
export async function newWatchedPage(browser) {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  page.d2eCertSession = cdp;
  return page;
}

/**
 * Make the pin exclusive: the certificate Chromium actually holds for the
 * origin must carry the verified key. Throws (sending nothing) otherwise. The
 * page must come from newWatchedPage().
 */
export async function assertBrowserHoldsVerifiedKey(page, expectedKey) {
  const cdp = page.d2eCertSession;
  if (!cdp) throw new Error("page was not opened with newWatchedPage(); cannot check the certificate");
  const { tableNames } = await cdp.send("Network.getCertificate", { origin: SIGN_IN_ORIGIN });
  if (!tableNames?.length) throw new Error(`Chromium holds no certificate for ${SIGN_IN_ORIGIN}; refusing to send a credential`);
  const leaf = new crypto.X509Certificate(Buffer.from(tableNames[0], "base64"));
  if (spkiHash(leaf.publicKey) !== expectedKey) {
    throw new Error(`Chromium's certificate for ${SIGN_IN_ORIGIN} does not carry the verified key; refusing to send a credential`);
  }
}

// ---------------------------------------------------------------------------
// Where the secret may go

/**
 * Hold `secret` to one destination while the guard is armed. Install it BEFORE
 * the secret is typed. `done()` keeps it armed until every allowed call has its
 * final response, then disarms it and throws if anything was refused, a call
 * never got a final response, or (with requireSent) the secret never reached
 * the allowed call.
 */
export async function guardSecret(page, secret, { origin = SIGN_IN_ORIGIN, path = SIGN_IN_PATH } = {}) {
  const leaks = [];
  const allowedIds = new Set();
  const answered = new Set();

  // A destination as it may be reported: no query, no path that carries the
  // secret, every encoded form scrubbed.
  const where = (url, method) => {
    const u = new URL(url);
    const shownPath = containsSecret(u.pathname, secret) ? "/<path withheld>" : u.pathname;
    return redactSecret(`${method} ${u.origin}${shownPath}`, secret);
  };

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*", requestStage: "Request" },
      { urlPattern: "*", requestStage: "Response" },
    ],
  });

  cdp.on("Fetch.requestPaused", async (e) => {
    const { requestId, request } = e;
    const id = e.networkId ?? requestId;
    const atResponse = e.responseStatusCode !== undefined || e.responseErrorReason !== undefined;
    try {
      if (atResponse) {
        const status = e.responseStatusCode ?? 0;
        if (allowedIds.has(id)) {
          if (status >= 300 && status < 400) {
            leaks.push(`${where(request.url, request.method)} answered ${status} (redirect refused)`);
            return await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          }
          answered.add(id);
        }
        return await cdp.send("Fetch.continueRequest", { requestId });
      }

      let body = request.postData ?? "";
      for (const entry of request.postDataEntries ?? []) {
        if (entry.bytes) body += Buffer.from(entry.bytes, "base64").toString("utf8");
      }
      const headerText = Object.entries(request.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n");
      const inUrl = containsSecret(request.url, secret);
      const inHeaders = containsSecret(headerText, secret);
      const inBody = containsSecret(body, secret);
      if (!inUrl && !inHeaders && !inBody) return await cdp.send("Fetch.continueRequest", { requestId });

      const u = new URL(request.url);
      // Only in the body, only to the one call: never in a URL or a header.
      const allowed = u.origin === origin && u.pathname === path && request.method === "POST" && !inUrl && !inHeaders;
      if (allowed) {
        allowedIds.add(id);
        return await cdp.send("Fetch.continueRequest", { requestId });
      }
      leaks.push(where(request.url, request.method));
      return await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    } catch {
      // The request may already be gone (navigation, closed page); nothing to release.
    }
  });

  return {
    async done({ requireSent = true, settleMs = 15000 } = {}) {
      // Stay armed until every allowed call has its final (non-redirect)
      // response: disarming earlier would let a late 307/308 be followed.
      const until = Date.now() + settleMs;
      while (!leaks.length && [...allowedIds].some((x) => !answered.has(x)) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const unanswered = [...allowedIds].filter((x) => !answered.has(x)).length;
      await cdp.send("Fetch.disable").catch(() => {});
      await cdp.detach().catch(() => {});
      if (leaks.length) {
        throw new Error(`blocked the password from leaving for an unexpected destination: ${leaks.join(", ")}`);
      }
      if (unanswered) {
        throw new Error(`the sign-in call got no final response within ${settleMs} ms; not trusting the flow`);
      }
      if (requireSent && allowedIds.size === 0) {
        throw new Error(`the password never reached ${path}: unexpected flow, refusing to trust it`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Sign in

/** Open `url` signed in as the provisioned test user. */
export async function openSignedIn(url) {
  const browser = await launch();
  const page = await newWatchedPage(browser);
  await page.goto(url, { waitUntil: "networkidle" });
  // The portal redirects to the sign-in page client-side, AFTER the first load
  // settles — checking the URL right away reads the portal and skips the login.
  // Wait for the form instead; an already signed-in session never shows it.
  const passwordField = page.locator('input[name="password"]');
  const mustSignIn = await passwordField.waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
  if (mustSignIn) {
    const username = readSecret("D2E_UI_TEST_USERNAME_FILE", "/run/secrets/d2e-ui-test/username");
    const password = readSecret("D2E_UI_TEST_PASSWORD_FILE", "/run/secrets/d2e-ui-test/password");
    await assertBrowserHoldsVerifiedKey(page, browser.d2eVerifiedKey);
    const guard = await guardSecret(page, password);
    await page.locator('input[name="identifier"]').fill(username);
    await passwordField.fill(password);
    // Re-checked at the last moment before anything is sent.
    await assertBrowserHoldsVerifiedKey(page, browser.d2eVerifiedKey);
    await page.locator('button[type="submit"]').first().click();
    // Either we leave the sign-in page, or it shows why it refused us.
    const left = await page
      .waitForURL((u) => !u.pathname.startsWith("/d2e-login"), { timeout: 30000 })
      .then(() => true, () => false);
    // Once: waits for the call's final response, then throws on anything
    // refused, and — if we did get signed in — when the password never went
    // through the one allowed call.
    await guard.done({ requireSent: left });
    if (!left) {
      // The page's own text could echo the input; never pass it through raw.
      const why = (await page.locator('[role="alert"], .error, #error').first().textContent().catch(() => "")) || "no message";
      throw new Error(`sign-in did not complete: ${redactSecret(why.trim(), password).slice(0, 200)}`);
    }
    // "load", not "networkidle": the portal keeps background requests open, so
    // the network never goes idle once signed in.
    await page.waitForLoadState("load");
  }
  return { browser, page };
}
