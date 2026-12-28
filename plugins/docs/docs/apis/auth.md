---
sidebar_position: 2
---

# Authentication API

trexsql ships a GoTrue-compatible auth router (custom Express implementation backed
by Better Auth) plus machine-to-machine API keys for MCP / CLI access. JWT access
tokens (1h) and opaque refresh tokens are issued from `trexdb.refresh_token`;
passwords are hashed and stored in `trexdb.account.password` (the credential row).
`trexdb.user.password_hash` is a legacy read-only fallback, cleared on every
password write.

## Base Path

All auth endpoints are mounted at `${BASE_PATH}/auth/v1`. With the default
`BASE_PATH=/trex` that is:

```
/trex/auth/v1/*
```

:::note Off by default
The native auth router is only mounted when `TREX_IDP_ENABLED` is `true` / `1` /
`yes` / `on` (the bundled `docker-compose.yml` and `docker-compose.dev.yml` set it).
Otherwise every request under `${BASE_PATH}/auth/v1` answers `403` with
`{"error":"idp_disabled"}` — except the federation `/authorize` and `/callback`
routes, which are mounted ahead of that block.
:::

`TREX_NATIVE_PASSWORD_LOGIN_ENABLED` (default on; `false` or `0` turns it off)
controls email/password sign-in independently: when off, `/signup` answers `403`,
`grant_type=password` answers `400 unsupported_grant_type`, and `/settings`
reports `external.email: false`. Use it for deployments that only federate.

Auth endpoints are rate limited per client IP: `/signup`, `/token` and the
federation routes share a bucket of `TREX_AUTH_RATE_LIMIT_MAX` requests per 15
minutes (default `600`); the rest use the API bucket (`TREX_API_RATE_LIMIT_MAX`).

## Email & Password

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/signup` | none | Register with `{ email, password, data? }`. Honors the `auth.selfRegistration` setting (default `false`); returns 403 when disabled. Passwords must be at least 8 characters (422 otherwise). The first registered user (or any user matching `ADMIN_EMAIL`, case-insensitive) becomes admin. Returns a token response. |
| POST | `/token?grant_type=password` | none | Exchange `{ email, password }` for `access_token` + `refresh_token`. Errors use GoTrue's `400 invalid_grant` (`user_banned` for banned users). |
| POST | `/token?grant_type=refresh_token` | none | Rotate `{ refresh_token }`. The old token is revoked atomically. Refresh tokens have an absolute lifetime of `REFRESH_TOKEN_TTL_DAYS` (default 30) counted from issue. |
| POST | `/logout` | Bearer | Revoke all refresh tokens tied to the access token's session, end the linked Better Auth session (and the OIDC refresh tokens issued off it), and clear the `sb-access-token` cookie. Always answers 204. |
| POST | `/recover` | none | Stub. Always returns `{}` (avoids email enumeration). Recovery email delivery is not built-in. |
| POST | `/change-password` | Bearer | Verify `currentPassword`, set `newPassword`, revoke all outstanding refresh tokens, engine sessions and OIDC tokens for the user. |
| POST | `/password-changed` | Bearer | Clear the `mustChangePassword` flag for the calling user. |

## User & Session Management

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/user` | Bearer | Return the current user as a GoTrue user object. |
| PUT | `/user` | Bearer | Update `email`, `password`, or `data` (shallow-merged into `user_metadata`; `data.name` / `data.image` also update the user row). Password changes revoke all refresh tokens, engine sessions and OIDC tokens. |
| GET | `/sessions` | Bearer | List active sessions for the current user (one row per `session_id`, returned as `token`). |
| POST | `/revoke-session` | Bearer | Revoke a session. Body `{ session_id }`. |
| GET | `/accounts` | Bearer | List linked accounts (`id`, `providerId`, `accountId`, `createdAt`). |

## Settings & Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/settings` | none | Returns `{ external, disable_signup, mailer_autoconfirm: true, phone_autoconfirm: false, sms_provider: "" }`. `external.email` reflects `TREX_NATIVE_PASSWORD_LOGIN_ENABLED`; when federation is enabled, every enabled `trexdb.sso_provider` id with an issuer is added as `external.<id>: true`. `disable_signup` is the inverse of `auth.selfRegistration`. |
| GET | `/health` | none | Returns `{ version: "trex-gotrue-1.0.0", name: "GoTrue", description }`. |

Outside `/auth/v1`, `GET ${BASE_PATH}/api/settings/public` (no auth) returns the
whitelisted settings `auth.selfRegistration` and `auth.anonKey`.

## Admin

"Bearer (admin)" means a Bearer token that is either a trex admin's access token
(`app_metadata.trex_role === "admin"`) or the service-role key; anything else is
`401 not_authenticated` / `403 forbidden`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/admin/create-user` | Bearer (admin) | Create a user without registration restrictions. Body: `{ email, password, data: { name?, role? } }`. `/admin/users` is a GoTrue-compatible alias for the same handler. |
| GET | `/admin/users/:id` | Bearer (admin) | Return a user as a GoTrue user object. |
| PUT | `/admin/users/:id` | Bearer (admin) | Set `password` and/or `banned` (boolean). Setting a password or banning revokes the user's refresh tokens, engine sessions and OIDC tokens. |
| DELETE | `/admin/users/:id` | Bearer (admin) | Delete a user. Returns `{}`. |
| POST | `/sync-cookie` | Bearer | Set an `httpOnly` `sb-access-token` cookie (plus the Better Auth session cookie) from the supplied user access token, for same-origin iframes such as Studio. Answers 204, or 401 when the user is banned or deleted or the session the token was issued for has ended (logout, revocation, password change). |

## Application Roles

Mounted at `${BASE_PATH}/admin/roles` (always, independent of `TREX_IDP_ENABLED`).
Auth: Bearer (admin), as above. Roles land in `trexdb.role` / `trexdb.user_role`
and are exposed to plugin routing as the request's application roles.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/assign` | Body `{ userId, role }`. Creates the role if needed and assigns it. 204, or 400 on an invalid body. |
| POST | `/remove` | Body `{ userId, role }`. Removes the assignment. 204, or 400 on an invalid body. |

## Federated Sign-In

Off unless `TREX_FEDERATION_ENABLED` is `true` or `1`. When on, trex acts as an
OIDC relying party for the providers registered in `trexdb.sso_provider` (via the
[federation admin API](#federation-administration)), using `@better-auth/sso`.
`TREX_FEDERATION_REDIRECT_URI` must be set — it is the single callback URL
registered at every provider.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/authorize?provider=<id>&redirect_to=<path>` | Start a sign-in at an enabled provider that has an issuer; 302 to the upstream. Unknown provider → `400 invalid_request`. |
| GET | `/callback` | Upstream callback. On success issues exactly the session the password grant issues (`sb-access-token` plus the Better Auth cookie) and redirects to `redirect_to`. |

## Federation Administration

Routes for administering OIDC federation (registering an upstream provider,
pre-linking identities before a user's first sign-in). Mounted at
`${BASE_PATH}/admin/federation` (always mounted). Auth: Bearer (admin) — the
service-role key or a trex admin's access token, the same check
`POST /admin/roles/assign` uses.

| Method | Path | Description |
|--------|------|-------------|
| PUT | `/providers/:id` | Create or replace a provider's config (`displayName`, `clientId`, `clientSecret`, `issuer` required; `discoveryUrl`, `authorizationEndpoint`, `scopes` (default `openid profile email`), `groupsSource` (`claim` \| `graph` \| `none`, default `none`), `groupsClaim`, `autoProvision`, `enabled`). `:id` must match `^[a-z][a-z0-9_]*$`. 204 on success, 400 on an invalid body. |
| PATCH | `/providers/:id` | Enable or disable a provider. Body `{ enabled: boolean }`. 204 on success, 404 if the provider is unknown, 400 on an invalid body. |
| PUT | `/links` | Pre-link an upstream identity (`providerId`, `accountId`, `email`, `name?`, `banned?`, `userId?`) to a trex user ahead of its first sign-in — matches by email, or provisions a password-less user if none exists. With `userId` (1–128 of `A-Z a-z 0-9 _ -`; anything else is a 400), the identity is bound to exactly that trex user id: an existing user with that id is linked, otherwise one is created with that id, and a user holding the email under a different id is a 409 rather than a link — so a migrated user keeps its old id as its token `sub`. 200 with `{ userId, outcome }` (`linked` \| `created` \| `already_linked`), 404 if the provider is unknown, 409 with `{ userId }` if the account is already linked to a *different* user, or the user is already linked to a different account at that provider; 422 `unaddressable_email` if the email is not one trex can sign in with. |

`sso_provider.authorization_endpoint` is the URL a browser can actually reach
for the authorize redirect — set it when the provider's OIDC discovery
document advertises an endpoint that isn't reachable from outside the
deployment (e.g. an internal-only issuer host). A blank value means "use the
discovery document's".

When a federated sign-in is refused (unknown account, disabled user, etc.) and
`TREX_OIDC_LOGIN_URL` is set, trex redirects the browser back to that login
page with `error` (one of trex's fixed refusal codes) and `return_to` query
params instead of returning a bare JSON error. With no login URL configured the
refusal is still a JSON `403`, as it has always been; only the refusals meaning
"this callback did not start in this browser" answer `401` with a body whatever
the configuration says, because the login page is the one place a victim would
be inclined to re-enter credentials.

### Things a `PUT /providers/:id` does that are not obvious

- **It rewrites `oidcConfig`, and that aborts sign-ins already in flight.**
  `@better-auth/sso` fingerprints the provider's authentication configuration
  when a flow starts and re-checks it at the callback, so a flow started against
  the old configuration will not complete against the new one. That is the
  wanted outcome — an administrator who has just rotated a client secret does
  not want the flows still using the old one to finish — but it is a real effect
  on concurrent users.
- **It rewrites `domain`, derived from the issuer's host (port included,
  lower-cased), and `domain` feeds the same fingerprint.** So the FIRST edit of a
  provider that predates the fingerprint changes it once and aborts in-flight
  sign-ins even when the edit changed nothing a person can see. Subsequent edits
  that leave the issuer alone do not.
- **A hand-set `domain` does not survive an edit.** The plugin documents a
  multi-value form (`company.test,subsidiary.test`); this route derives the
  column from the issuer and overwrites it on every PUT, including one that
  changes nothing else, and no route can put it back — trex seals the plugin's
  own provider-mutation endpoints. SQL is the only way to set it and SQL is the
  only way to restore it. Inert today: `domain` is consulted only behind a
  `domainVerified` field trex's model does not carry.
- **Three columns are NOT written and cannot be reached through this API at
  all:** `email_domain_allowlist`, `allow_elevated_auto_link` and `link_policy`.
  `ProviderUpsert` has no field for any of them, they are deliberately left
  alone by the upsert (a test pins that), and SQL is the only way to set them.
  `claim_map` is in the same position and is read back off the row when
  `oidcConfig` is rebuilt, so an edit cannot reset it.
- **The MCP `sso-save` tool is not an alternative to this route.** It calls
  `trexdb.save_sso_provider`, which writes five columns and `issuer` is not one
  of them, so it can update an existing provider's name, client id, secret and
  enabled flag but can never produce a provider anyone can sign in through. It
  says so when the row it just wrote has no issuer.

## OIDC Provider

Off unless `TREX_OIDC_PROVIDER_ENABLED` is `true` or `1`. When on, trex is an
OpenID Connect provider for its own relying parties (WebAPI, the d2e portal),
served by `@better-auth/oauth-provider` under `${BASE_PATH}/oidc`.

| Path | Description |
|------|-------------|
| `/.well-known/openid-configuration` | Discovery. Every other URL below is advertised here; fetch it rather than hard-coding them. |
| `/.well-known/jwks.json` | The RS256 key set. |
| `/oauth2/authorize` | Authorization code flow, PKCE required. |
| `/oauth2/token` | `authorization_code`, `refresh_token`, `client_credentials`. |
| `/oauth2/userinfo` | |
| `/oauth2/end-session` | RP-initiated logout. |

Anything under `${BASE_PATH}/oidc` that is not `/oauth2/...` or
`/.well-known/...` answers 404, including Better Auth's own sign-in and session
routes: `${BASE_PATH}/auth/v1` owns those. Clients are registered from the
environment (`TREX_OIDC_CLIENT_ID`, `TREX_OIDC_CLIENT_SECRET`,
`TREX_OIDC_CLIENT_REDIRECT_URIS`, `TREX_OIDC_CLIENT_POST_LOGOUT_URIS`,
`TREX_OIDC_CLIENT_ROLES`, `TREX_OIDC_CLIENT_SCOPES`, `TREX_OIDC_CLIENT_NAME`) at
boot, plus confidential `client_credentials`-only machine clients from
`TREX_OIDC_SERVICE_CLIENTS` (a JSON array of `{ name, id, secret }`); there is no
HTTP surface for creating one.

Two things worth knowing before they surprise you:

- **`TREX_OIDC_ISSUER` is checked at boot, and a bad value stops the node
  coming up.** It must be `https:` (or a loopback host) and carry no query or
  fragment; Better Auth would otherwise silently rewrite it, and every token
  would go out with an `iss` no relying party expects. The failure is loud on
  purpose — a node that serves unusable tokens looks healthy. `/trex/api/ready`
  stays down and the reason is on stderr.
- **The whole engine answers at the issuer path**, not just the protocol
  endpoints, because the discovery document builds every endpoint URL from it.
  One consequence: an `https:` issuer gives Better Auth's session cookie the
  `__Secure-` prefix and the `secure` attribute, so a deployment that terminates
  TLS elsewhere and speaks plain http to trex will not see that cookie come
  back.

Relying parties must set their expected audience to the issuer (the access
token's `aud` is the RFC 8707 resource identifier, not the client id) alongside
the client id, which is what the id_token carries. In d2e that is
`D2E_IDP_AUDIENCES`, and it is what `D2E_IDP=trex` now defaults to, so a
deployment that sets nothing accepts both tokens. **Setting it replaces that pair
rather than adding to it**, so setting it to the client id alone — the value that
was correct before the provider moved — rejects every access token and answers
401 on every portal call. Boot logs a warning naming that symptom when the
configured list cannot match an access token.

The same identifier is sent as the token request's `resource` (`D2E_IDP_RESOURCE`,
defaulting to the issuer). Without it the provider mints an opaque access token
rather than a JWT, and nothing downstream can read or verify it. Overriding it
moves the default audience with it, so the two cannot be configured apart.

`TREX_OIDC_CLIENT_SCOPES` gains `openid` and `offline_access` when it omits
them. Both are requested on every sign-in, and `/authorize` refuses any scope the
client row does not list — so a list without them fails every login rather than
merely losing silent renewal.

## Tokens

- Access tokens are JWTs signed with an HS256 key derived from `TREX_ROOT_KEY` via HKDF
  (label `trex.jwt.hs256.v1`), valid for 3600 seconds. Claims: `sub`, `role:
  "authenticated"`, `aud: "authenticated"`, `iss` (`<origin of BETTER_AUTH_URL>${BASE_PATH}/auth/v1`),
  `iat`, `exp`, `email`, `app_metadata` (`provider`, `providers`, `trex_role` carrying
  the user role), `user_metadata` and `session_id`.
- Sign-in, signup, refresh and federated callbacks also set an `httpOnly`,
  `SameSite=Lax` `sb-access-token` cookie (`secure` over https or with
  `TREX_FORCE_SECURE_COOKIES=1`). The server's auth middleware accepts it in place
  of a Bearer header.
- Refresh tokens are random opaque strings hashed into `trexdb.refresh_token`. Rotating
  a refresh token marks the old row `revoked = true`; tokens older than
  `REFRESH_TOKEN_TTL_DAYS` (default 30) are rejected. A password change or `/logout`
  revokes every refresh token tied to the session (or user).
- The project keys are Supabase-style: legacy `anon` / `service_role` JWTs (HS256,
  same signing key) and the new-format `sb_publishable_…` / `sb_secret_…` keys, which
  resolve to the `anon` and `service_role` roles. Admins can read all four from
  `GET ${BASE_PATH}/api/settings/auth-keys` (keys `auth.anonKey`,
  `auth.serviceRoleKey`, `auth.publishableKey`, `auth.secretKey`).
- A request carrying the service-role key may act as a named user by adding the
  `x-trex-vouched-login`, `x-trex-vouched-role` and `x-trex-vouched-issuer` headers;
  trex resolves the user and continues the request with a short-lived token for
  them. The headers are stripped from requests without the service-role key.

## API Keys (machine-to-machine)

API keys are used by MCP clients and the Trex / Supabase CLI. Bearer prefix
`trex_<48-hex>` denotes an MCP-style key; `sbp_<40-hex>` denotes a CLI personal access
token. Both formats are stored hashed in `trexdb.api_key`.

These endpoints require an admin user's Bearer access token
(`app_metadata.trex_role` must be `admin`); otherwise they answer 401.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `${BASE_PATH}/api/api-keys` | Bearer (admin) | Create a new `trex_` key. Body `{ name, expiresAt? }`. The plaintext key is only returned here. |
| GET | `${BASE_PATH}/api/api-keys` | Bearer (admin) | List the caller's keys (`id`, `name`, `key_prefix`, `lastUsedAt`, `expiresAt`, `revokedAt`, `createdAt`). |
| DELETE | `${BASE_PATH}/api/api-keys/:id` | Bearer (admin) | Revoke a key. |
| POST | `${BASE_PATH}/api/cli-token` | Bearer (admin) | Create an `sbp_` Supabase CLI token. Body `{ name? }` (default `supabase-cli`). Returns `{ access_token }`. |

## CLI Login Flow

The web UI can hand a CLI a sealed access token via an ephemeral ECDH+AES-GCM
exchange. See [CLI / Management API](functions#cli-login-flow) for details.

## First User

Migrations seed a local-development admin, `admin@trex.local` / `password`
(`core/schema/V2__seed_default_admin.sql`) — change or delete it on any shared
deployment. Otherwise, the first user to sign up — or one whose email matches
`ADMIN_EMAIL` — is promoted to `admin`; self-registration is off by default
(`auth.selfRegistration = false`), so enable it in the admin UI for that sign-up and
turn it off again afterwards. Create further users through
`POST /auth/v1/admin/create-user` or the MCP `user-create` tool.

## User Model

Beyond the standard GoTrue fields, `trexdb.user` carries:

| Field | Type | Description |
|-------|------|-------------|
| `role` | string | `admin` or `user` (default `user`). Surfaces as `app_metadata.trex_role` in JWTs. |
| `deletedAt` | timestamp | Soft-delete marker. Deleted users are filtered from all auth queries. |
| `mustChangePassword` | bool | Force a password change before privileged actions. Cleared by `/password-changed`. |
| `password_hash` | string \| null | Legacy scrypt hash (format `saltHex:hashHex`), read-only. `trexdb.account.password` is the canonical credential; this column is a fallback read when that one is `NULL`, and is cleared to `NULL` on every password write. |
