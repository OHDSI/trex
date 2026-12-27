// One configured IdP and WebAPI per deployment. Keep the exact OIDC identity
// separate from the case-folded login used to serialize WebAPI role writes.
export interface VerifiedActor {
  readonly issuer: string;
  readonly subject: string;
  readonly sessionId?: string;
}

// Only call after signature, issuer, audience and session checks in auth.ts.
export function actorFromVerifiedClaims(claims: Record<string, unknown>): VerifiedActor | null {
  const { iss, sub, sid } = claims;
  if (typeof iss !== "string" || !iss.trim() || typeof sub !== "string" || !sub.trim()) return null;
  if (sid !== undefined && (typeof sid !== "string" || !sid.trim())) return null;
  return Object.freeze({ issuer: iss, subject: sub, sessionId: sid });
}

// Kept off enumerable Express request properties and independent of headers.
const actors = new WeakMap<object, VerifiedActor>();
export function bindActor(request: object, actor: VerifiedActor): void {
  actors.set(request, actor);
}
export function requestActor(request: object): VerifiedActor | undefined {
  return actors.get(request);
}
