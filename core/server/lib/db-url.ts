// The password core/schema/V1 gives the role.
const BUILT_IN_PASSWORD = "authenticator_pass";

// Set at boot by resolveAuthenticatorPassword when TREX_AUTHENTICATOR_PASSWORD is unset.
let resolvedPassword: string | undefined;

/**
 * The password the role gets in place of V1's, which is public: an unset or
 * empty TREX_AUTHENTICATOR_PASSWORD falls back to the one trex derived at boot.
 * Undefined when there is neither, and the role keeps V1's password.
 */
export function authenticatorPassword(): string | undefined {
  return Deno.env.get("TREX_AUTHENTICATOR_PASSWORD") || resolvedPassword;
}

/** Record the password trex derived for itself; undefined clears it. */
export function setResolvedAuthenticatorPassword(password: string | undefined): void {
  resolvedPassword = password || undefined;
}

/**
 * Rewrite a Postgres connection URL's credentials to the unprivileged
 * `authenticator` role. Mirrors the PostgREST derivation in
 * `deploy/shared/containers.ts` so GraphQL and REST connect identically.
 *
 * Only the first `//<userinfo>@` segment is rewritten, leaving host, port,
 * database name and query parameters untouched.
 *
 * Fails closed: if the URL has no `//user[:pass]@` segment we throw rather than
 * return it unchanged, because silently connecting with the original (possibly
 * owner) credentials would bypass RLS — the whole point of this helper.
 */
export function toAuthenticatorUrl(
  databaseUrl: string,
  password: string = authenticatorPassword() ?? BUILT_IN_PASSWORD,
): string {
  const credentialSegment = /\/\/[^@]+@/;
  if (!credentialSegment.test(databaseUrl)) {
    throw new Error(
      "toAuthenticatorUrl: connection URL has no '//user[:pass]@' segment; " +
        "refusing to connect as a non-authenticator role. Set GRAPHQL_DATABASE_URL explicitly.",
    );
  }
  return databaseUrl.replace(credentialSegment, () => `//authenticator:${encodeURIComponent(password)}@`);
}

/**
 * Put the configured password into a URL that names `authenticator` with V1's
 * password or none, e.g. PGRST_DB_URI in a compose file, which cannot read a
 * derived secret. Any other URL is returned unchanged.
 */
export function withAuthenticatorPassword(
  url: string,
  password: string | undefined = authenticatorPassword(),
): string {
  const defaultCredentials = new RegExp(`^(postgres(?:ql)?:)//authenticator(?::(?:${BUILT_IN_PASSWORD})?)?@`);
  if (!password || !defaultCredentials.test(url)) return url;
  return toAuthenticatorUrl(url, password);
}
