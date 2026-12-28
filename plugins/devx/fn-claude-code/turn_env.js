// The environment for one query(). Turns of different users overlap in this
// process, so per-user tokens never go through process.env. The SDK replaces
// the child's environment with this object, hence the spread.
export function turnEnv({ oauthToken, figmaToken } = {}, base = process.env) {
  const env = { ...base };
  if (oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  delete env.FIGMA_TOKEN;
  if (figmaToken) env.FIGMA_TOKEN = figmaToken;
  return env;
}
