// Open the served d2e UI in Chromium, signed in, without weakening TLS.
//
//   import { openSignedIn } from "/usr/src/plugins-dx/devx/skills/testing-d2e-ui/signed-in.mjs";
//   const { browser, page } = await openSignedIn("https://localhost:41100/d2e/portal/");
//   ... drive the page, screenshot ...
//   await browser.close();
//
// What it handles, so a test does not re-derive it:
// - Routing. https://localhost:41100 is the user-facing origin, but inside this
//   container nothing listens there: the gateway is alp-caddy:443. Chromium is
//   told to resolve localhost:41100 to it, so SNI, Host and every redirect stay
//   on the real origin.
// - TLS, strictly. Chromium on Linux ignores the system trust store and there
//   is no certutil here, so the gateway is first verified in Node against the
//   local CA bundle (chain AND hostname), and Chromium is then pinned to that
//   verified key with --ignore-certificate-errors-spki-list. It accepts that one
//   key and nothing else; never use ignoreHTTPSErrors, which would send the test
//   credential to anything answering on that port.
// - Where the password goes. While signing in, every request hop the page makes
//   is inspected (CDP Fetch, so redirects too), and one carrying the password is
//   let through ONLY as the expected sign-in call (POST
//   https://localhost:41100/trex/auth/v1/token, what login.js sends). That call
//   is also held at the response stage: any 3xx is refused before Chromium
//   follows it, since a 307/308 would re-send the body. Anything else carrying
//   the password — another host, path or method, or the password in a URL — is
//   failed before it leaves the browser and the run fails. Errors name the
//   destination with the password redacted, and never the query string.
// - The login. Username and password come from the files the stack provisions
//   (D2E_UI_TEST_USERNAME_FILE / D2E_UI_TEST_PASSWORD_FILE, mounted read-only
//   at /run/secrets/d2e-ui-test). Never ask for a credential in chat, never
//   print these values.
import tls from "node:tls";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";

// Playwright is installed globally in the image, not under /usr/src.
const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright");

const ORIGIN_HOST = "localhost", ORIGIN_PORT = 41100;
// The one place the password may be sent.
const SIGN_IN_ORIGIN = `https://${ORIGIN_HOST}:${ORIGIN_PORT}`;
const SIGN_IN_PATH = "/trex/auth/v1/token";
const GATEWAY_HOST = process.env.D2E_GATEWAY_HOST ?? "alp-caddy", GATEWAY_PORT = 443;

function caBundle() {
  for (const f of [process.env.D2E_LOCAL_CA_BUNDLE, "/etc/ssl/certs/ca-certificates.crt"]) {
    if (f && fs.existsSync(f)) return fs.readFileSync(f);
  }
  throw new Error("no CA bundle found (D2E_LOCAL_CA_BUNDLE or the system store)");
}

/** Verify the gateway strictly and return the SHA-256 of its public key (base64). */
export function verifiedGatewayKey() {
  return new Promise((resolve, reject) => {
    const s = tls.connect(
      { host: GATEWAY_HOST, port: GATEWAY_PORT, servername: ORIGIN_HOST, ca: caBundle(), rejectUnauthorized: true },
      () => {
        const der = s.getPeerX509Certificate().publicKey.export({ type: "spki", format: "der" });
        s.end();
        resolve(crypto.createHash("sha256").update(der).digest("base64"));
      },
    );
    s.on("error", (e) => reject(new Error(`gateway TLS verification failed: ${e.message}`)));
  });
}

function readSecret(envName, fallback) {
  const file = process.env[envName] ?? fallback;
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`test credential not available at ${file} (${envName}); the devx stack provisions it`);
  }
}

/**
 * Hold `secret` to one destination for as long as the guard is active.
 * Returns { done() } which disables it and throws if anything was refused or the
 * secret never reached the allowed call. Exported so the guard itself can be
 * tested; openSignedIn uses it for the password.
 */
export async function guardSecret(page, secret, { origin = SIGN_IN_ORIGIN, path = SIGN_IN_PATH } = {}) {
  const password = secret;
  const SIGN_IN_ORIGIN_ = origin, SIGN_IN_PATH_ = path;
  // Installed BEFORE the password is typed, so nothing can carry it out first.
  // Chrome's own interception (CDP Fetch), not page.route: Playwright routes
  // only a request's FIRST url, so a 307/308 from an allowed endpoint would be
  // followed — body and password included — without another check. Here every
  // hop is paused at the request stage, and the sign-in call is also paused at
  // the response stage, where any redirect is failed before it is followed.
  const redact = (str) => str.split(password).join("[redacted]");
  const where = (url, method) => {
    const u = new URL(url);
    return redact(`${method} ${u.origin}${u.pathname}`); // query never reported
  };
  const leaks = [];
  const sentTo = [];
  const signInIds = new Set();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*", requestStage: "Request" },
      { urlPattern: `*${SIGN_IN_PATH_}*`, requestStage: "Response" },
    ],
  });
  cdp.on("Fetch.requestPaused", async (e) => {
    const { requestId, request } = e;
    const atResponse = e.responseStatusCode !== undefined || e.responseErrorReason !== undefined;
    try {
      if (atResponse) {
        const status = e.responseStatusCode ?? 0;
        if (signInIds.has(e.networkId ?? requestId) && status >= 300 && status < 400) {
          leaks.push(`${where(request.url, request.method)} answered ${status} (redirect refused)`);
          return await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        }
        return await cdp.send("Fetch.continueRequest", { requestId });
      }
      let body = request.postData ?? "";
      for (const entry of request.postDataEntries ?? []) {
        if (entry.bytes) body += Buffer.from(entry.bytes, "base64").toString("utf8");
      }
      let decodedUrl = request.url;
      try { decodedUrl = decodeURIComponent(request.url); } catch { /* keep raw */ }
      const carries = body.includes(password) || decodedUrl.includes(password) || request.url.includes(password);
      if (!carries) return await cdp.send("Fetch.continueRequest", { requestId });
      const u = new URL(request.url);
      const allowed = u.origin === SIGN_IN_ORIGIN_ && u.pathname === SIGN_IN_PATH_ &&
        request.method === "POST" && !decodedUrl.includes(password) && !request.url.includes(password);
      if (allowed) {
        signInIds.add(e.networkId ?? requestId);
        sentTo.push(where(request.url, request.method));
        return await cdp.send("Fetch.continueRequest", { requestId });
      }
      leaks.push(where(request.url, request.method));
      return await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    } catch {
      // The request may already be gone (navigation, closed page); nothing to release.
    }
  });
  return {
    async done({ requireSent = true } = {}) {
      await cdp.send("Fetch.disable").catch(() => {});
      await cdp.detach().catch(() => {});
      if (leaks.length) throw new Error(`blocked the password from leaving for an unexpected destination: ${leaks.join(", ")}`);
      if (requireSent && sentTo.length === 0) throw new Error(`the password never reached ${path}: unexpected flow, refusing to trust it`);
    },
  };
}

/** Launch Chromium pinned to the verified gateway key. */
export async function launch() {
  const key = await verifiedGatewayKey();
  return chromium.launch({
    args: [
      "--no-sandbox",
      `--ignore-certificate-errors-spki-list=${key}`,
      `--host-resolver-rules=MAP ${ORIGIN_HOST}:${ORIGIN_PORT} ${GATEWAY_HOST}:${GATEWAY_PORT}`,
    ],
  });
}

/** Open `url` signed in as the provisioned test user. */
export async function openSignedIn(url) {
  const browser = await launch();
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  // The portal redirects to the sign-in page client-side, AFTER the first load
  // settles — checking the URL right away reads the portal and skips the login.
  // Wait for the form instead; an already signed-in session never shows it.
  const passwordField = page.locator('input[name="password"]');
  const mustSignIn = await passwordField.waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
  if (mustSignIn) {
    const username = readSecret("D2E_UI_TEST_USERNAME_FILE", "/run/secrets/d2e-ui-test/username");
    const password = readSecret("D2E_UI_TEST_PASSWORD_FILE", "/run/secrets/d2e-ui-test/password");
    const guard = await guardSecret(page, password);
    await page.locator('input[name="identifier"]').fill(username);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('button[type="submit"]').first().click();
    // Either we leave the sign-in page, or it shows why it refused us.
    const left = await page
      .waitForURL((u) => !u.pathname.startsWith("/d2e-login"), { timeout: 30000 })
      .then(() => true, () => false);
    // Once: throws on anything refused, and — if we did get signed in — when the
    // password never went through the one allowed call (an unexpected flow).
    await guard.done({ requireSent: left });
    if (!left) {
      const why = (await page.locator('[role="alert"], .error, #error').first().textContent().catch(() => "")) || "no message";
      throw new Error(`sign-in did not complete: ${why.trim()}`);
    }
    // "load", not "networkidle": the portal keeps background requests open, so
    // the network never goes idle once signed in.
    await page.waitForLoadState("load");
  }
  return { browser, page };
}
