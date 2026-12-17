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
// - Where the password goes. While signing in, every request the page makes is
//   inspected, and one carrying the password is let through ONLY if it is the
//   expected sign-in call (POST https://localhost:41100/trex/auth/v1/token, what
//   the sign-in page's login.js sends). Anything else carrying it — another
//   host, another path, another method, or the password in a URL — is aborted
//   before it leaves the browser and the run fails. Verifying the server is not
//   enough on its own: the page's script decides where the form posts.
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
  const password = page.locator('input[name="password"]');
  const mustSignIn = await password.waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
  if (mustSignIn) {
    const username = readSecret("D2E_UI_TEST_USERNAME_FILE", "/run/secrets/d2e-ui-test/username");
    const password = readSecret("D2E_UI_TEST_PASSWORD_FILE", "/run/secrets/d2e-ui-test/password");
    // Installed BEFORE the password is typed, so nothing can carry it out first.
    const leaks = [];
    const sentTo = [];
    const guard = async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const body = req.postData() ?? "";
      const carries = body.includes(password) || decodeURIComponent(req.url()).includes(password);
      if (!carries) return route.continue();
      const allowed = u.origin === SIGN_IN_ORIGIN && u.pathname === SIGN_IN_PATH &&
        req.method() === "POST" && !decodeURIComponent(u.search).includes(password);
      if (allowed) { sentTo.push(`${req.method()} ${u.origin}${u.pathname}`); return route.continue(); }
      leaks.push(`${req.method()} ${u.origin}${u.pathname}`); // never the value itself
      return route.abort("blockedbyclient");
    };
    await page.context().route("**/*", guard);
    await page.locator('input[name="identifier"]').fill(username);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('button[type="submit"]').first().click();
    // Either we leave the sign-in page, or it shows why it refused us.
    const left = await page
      .waitForURL((u) => !u.pathname.startsWith("/d2e-login"), { timeout: 30000 })
      .then(() => true, () => false);
    await page.context().unroute("**/*", guard);
    if (leaks.length) {
      throw new Error(`blocked the password from being sent to an unexpected destination: ${leaks.join(", ")}`);
    }
    if (!left) {
      const why = (await page.locator('[role="alert"], .error, #error').first().textContent().catch(() => "")) || "no message";
      throw new Error(`sign-in did not complete: ${why.trim()}`);
    }
    if (sentTo.length === 0) {
      throw new Error(`signed in without the password reaching ${SIGN_IN_PATH}: unexpected flow, refusing to trust it`);
    }
    // "load", not "networkidle": the portal keeps background requests open, so
    // the network never goes idle once signed in.
    await page.waitForLoadState("load");
  }
  return { browser, page };
}
