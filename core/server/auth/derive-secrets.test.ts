// Runs scripts/derive-secrets.ts (the trex-init sidecar) against a temp dir and
// checks the derived.env it writes for the compose stacks.
import { assert, assertEquals } from "jsr:@std/assert@1";

const SCRIPT = new URL("../../../scripts/derive-secrets.ts", import.meta.url).pathname;

async function runDeriveSecrets(dir: string, extraEnv: Record<string, string> = {}): Promise<Record<string, string>> {
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-check", "--allow-env", "--allow-read", "--allow-write", SCRIPT, dir],
    env: { TREX_ROOT_KEY: "", TREX_DERIVE_AUTHENTICATOR_PASSWORD: "", ...extraEnv },
    stdout: "null",
    stderr: "piped",
  }).output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));
  const env: Record<string, string> = {};
  for (const line of (await Deno.readTextFile(`${dir}/derived.env`)).split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

Deno.test("derive-secrets adds a stable TREX_AUTHENTICATOR_PASSWORD to an existing secrets directory when asked", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const older = await runDeriveSecrets(dir);
    assertEquals(older.TREX_AUTHENTICATOR_PASSWORD, undefined);

    const optIn = { TREX_DERIVE_AUTHENTICATOR_PASSWORD: "true" };
    const { TREX_AUTHENTICATOR_PASSWORD: pw, ...rest } = await runDeriveSecrets(dir, optIn);
    assertEquals(rest, older);
    assert(/^[0-9a-f]{64}$/.test(pw ?? ""), `unexpected TREX_AUTHENTICATOR_PASSWORD: ${pw}`);
    for (const [k, v] of Object.entries(rest)) assert(v !== pw, `authenticator password equals ${k}`);
    assertEquals((await runDeriveSecrets(dir, optIn)).TREX_AUTHENTICATOR_PASSWORD, pw);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("derive-secrets emits a stable TREX_PGWIRE_PASSWORD for the pgwire service", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const first = await runDeriveSecrets(dir);
    const pw = first.TREX_PGWIRE_PASSWORD;
    // pgwire refuses to start without a password; SWARM_CONFIG carries none, so
    // this env var is the password. Hex keeps it safe in URLs and env files.
    assert(/^[0-9a-f]{64}$/.test(pw ?? ""), `unexpected TREX_PGWIRE_PASSWORD: ${pw}`);
    // Re-running trex-init (every `compose up`) must reuse root.env and so keep
    // the same password, or clients would break on each restart.
    const second = await runDeriveSecrets(dir);
    assertEquals(second.TREX_PGWIRE_PASSWORD, pw);
    // A distinct subkey, not a reuse of another secret.
    for (const [k, v] of Object.entries(first)) {
      if (k !== "TREX_PGWIRE_PASSWORD") assert(v !== pw, `pgwire password equals ${k}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
