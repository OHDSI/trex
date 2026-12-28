import { test } from "node:test";
import assert from "node:assert/strict";
import { turnEnv } from "./turn_env.js";

const base = { PATH: "/usr/bin", HOME: "/home/node", CLAUDE_CODE_OAUTH_TOKEN: "deployment", FIGMA_TOKEN: "leftover" };

test("a turn's tokens are set on its own environment, not on the shared one", () => {
  const before = { ...base };
  const a = turnEnv({ oauthToken: "oauth-a", figmaToken: "figma-a" }, base);
  const b = turnEnv({ oauthToken: "oauth-b", figmaToken: "figma-b" }, base);
  assert.equal(a.FIGMA_TOKEN, "figma-a");
  assert.equal(a.CLAUDE_CODE_OAUTH_TOKEN, "oauth-a");
  assert.equal(b.FIGMA_TOKEN, "figma-b");
  assert.equal(b.CLAUDE_CODE_OAUTH_TOKEN, "oauth-b");
  assert.deepEqual(base, before);
});

test("a turn without a Figma token has none", () => {
  assert.ok(!("FIGMA_TOKEN" in turnEnv({ oauthToken: "oauth-a" }, base)));
});

test("everything else is inherited, including a deployment-wide OAuth token", () => {
  const env = turnEnv({}, base);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/node");
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "deployment");
});
