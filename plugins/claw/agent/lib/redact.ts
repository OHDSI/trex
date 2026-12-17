// Best-effort masking of credentials a teammate pastes into the channel, applied
// before their words leave claw (as the coder reviewer's senderMessages, which
// core also stores in turn metadata). It catches the common shapes — a value
// after password/token/secret/key, bearer and basic auth, JWTs and well-known
// provider key prefixes — not every possible secret, so the skill still tells
// claw to refuse a pasted credential and ask for it to be rotated.

const MASK = "[redacted]";

const PATTERNS: Array<[RegExp, string]> = [
  // A JWT anywhere.
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, MASK],
  // Authorization header values.
  [/\b(bearer|basic)\s+[\w~+/.=-]{8,}/gi, `$1 ${MASK}`],
  // Provider key shapes: OpenAI/Anthropic-style, GitHub, Slack, AWS access keys.
  [/\b(sk|pk|rk)-[\w-]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bxox[abprs]-[\w-]{10,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  // URL credentials: scheme://user:pass@host
  [/(\b[a-z][\w+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${MASK}@`],
  // "<word> is|:|= <value>" for credential-like words, with or without quotes.
  [
    /\b(pass(?:word|wd|phrase)?|pwd|pw|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|client[_ -]?secret|credentials?)(\s*(?:is|was|:|=|->)\s*)("[^"]*"|'[^']*'|`[^`]*`|\S+)/gi,
    `$1$2${MASK}`,
  ],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
