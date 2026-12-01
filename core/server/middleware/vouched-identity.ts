// A trusted front end vouching for the user behind a service-key request.
//
// OHDSI WebAPI can host trex behind its own login: the browser only ever talks
// to WebAPI, and WebAPI's trexsql plugin forwards to this node with the
// service_role key. Without more, every such call is "service_role, admin, no
// user" — sessions have no owner and a WebAPI user who is not an admin is one
// here. So the front end also says who it authenticated, and the request
// continues as that user.
//
// The headers mean something ONLY next to a valid service_role key (see
// vouch-exchange.ts, the one caller). Whoever holds that key is already admin,
// so honouring them can narrow what a request may do and attribute it, never
// widen it. On any other request they are not read at all.
import { createHash } from "node:crypto";
import { PLACEHOLDER_EMAIL_DOMAIN } from "../auth/engine-address.ts";

export interface Vouched {
  login: string;
  role: "admin" | "user";
  issuer: string;
}

export interface VouchStore {
  findUserIdByEmail(email: string): Promise<string | null>;
  createUser(
    input: { email: string; name: string; userMetadata: Record<string, unknown> },
  ): Promise<string>;
}

type Headers = Record<string, string | string[] | undefined>;

function first(headers: Headers, name: string): string {
  const v = headers[name];
  return ((Array.isArray(v) ? v[0] : v) ?? "").trim();
}

/** null when the headers are absent or malformed. */
export function readVouched(headers: Headers): Vouched | null {
  // Percent-encoded by the front end: header values are not reliably anything
  // but ASCII in transit, and two logins must never arrive looking alike.
  let login: string;
  try {
    login = decodeURIComponent(first(headers, "x-trex-vouched-login")).trim();
  } catch {
    return null;
  }
  const role = first(headers, "x-trex-vouched-role");
  const issuer = first(headers, "x-trex-vouched-issuer");
  if (!login || login.length > 256) return null;
  if (role !== "admin" && role !== "user") return null;
  // The issuer becomes part of an address, so it has to be a plain name.
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(issuer)) return null;
  return { login, role, issuer };
}

/**
 * The address a vouched login is stored under.
 *
 * A placeholder address on purpose: nobody proved they own a mailbox, and the
 * rest of trex already refuses to treat a placeholder as an identity an
 * upstream can claim (federation/resolve-user.ts) and flags it at creation
 * (engine-users.ts). The hash keeps two logins that slug alike apart.
 */
export function vouchedEmail(v: Vouched): string {
  const slug = v.login.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 40);
  const hash = createHash("sha256").update(v.login).digest("hex").slice(0, 8);
  return `vouched-${v.issuer}-${slug}-${hash}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}

// How long a resolved login is trusted without asking the store again. Short,
// so a user banned or deleted here stops being served within a minute rather
// than at the next restart; long enough that a chat turn's burst of requests
// costs one lookup.
const KNOWN_TTL_MS = 60_000;
// A ceiling, not a tuning knob: the map only ever holds logins a holder of the
// service key vouched for, but nothing else bounds it.
const KNOWN_MAX = 10_000;

const known = new Map<string, { id: string; at: number }>();
const inFlight = new Map<string, Promise<string>>();

export function _resetVouchCacheForTest(): void {
  known.clear();
  inFlight.clear();
}

async function defaultStore(): Promise<VouchStore> {
  const { pool } = await import("../db.ts");
  const { createEngineUser } = await import("../auth/engine-users.ts");
  return {
    async findUserIdByEmail(email) {
      const r = await pool.query(
        `SELECT id FROM trexdb."user"
          WHERE lower(email) = lower($1)
            AND "deletedAt" IS NULL AND banned IS NOT TRUE
          LIMIT 1`,
        [email],
      );
      return r.rows[0]?.id ?? null;
    },
    async createUser(input) {
      const created = await createEngineUser({ ...input, role: "user" });
      return created.id;
    },
  };
}

async function findOrCreate(v: Vouched, email: string, store: VouchStore): Promise<string> {
  const existing = await store.findUserIdByEmail(email);
  if (existing) return existing;
  try {
    // Always a plain user. The role is whatever the front end says on each
    // request, so a demotion there takes effect on the next call rather than
    // surviving in this row.
    return await store.createUser({
      email,
      name: v.login,
      userMetadata: { vouched: { issuer: v.issuer, login: v.login } },
    });
  } catch (err) {
    // Another node may have created it between the lookup and the insert.
    const raced = await store.findUserIdByEmail(email);
    if (raced) return raced;
    throw err;
  }
}

/** Find or create; safe under concurrent first calls; remembers login -> id briefly. */
export function resolveVouchedUserId(
  v: Vouched,
  store?: VouchStore,
  now: () => number = Date.now,
): Promise<string> {
  const email = vouchedEmail(v);
  const cached = known.get(email);
  if (cached && now() - cached.at < KNOWN_TTL_MS) return Promise.resolve(cached.id);
  const pending = inFlight.get(email);
  if (pending) return pending;
  const p = (async () => {
    try {
      const id = await findOrCreate(v, email, store ?? await defaultStore());
      if (known.size >= KNOWN_MAX) known.clear();
      known.set(email, { id, at: now() });
      return id;
    } catch (err) {
      known.delete(email);
      throw err;
    } finally {
      inFlight.delete(email);
    }
  })();
  inFlight.set(email, p);
  return p;
}
