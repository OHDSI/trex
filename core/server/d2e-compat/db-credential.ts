// Database credentials as d2e clients send them, used by both the admin
// /trex/db/ routes and the legacy trex.db migration.

import { type CredentialInput } from "../lib/database-credential.ts";
import { decryptD2eCredentialPassword, isD2eEncryptedCredential } from "./credential-crypto.ts";

/** A credential whose password could not be recovered, so nothing can be stored for it. */
export class CredentialDecryptError extends Error {}

// d2e clients (portal/demo) post the source password RSA-encrypted (with a salt).
// Recover it, so that it is stored under the trex-native DEK scheme and
// boot-attach/dbm-sync see a uniform credential.
export async function readD2eCredential(cred: any): Promise<CredentialInput> {
  let password: string | null = cred.password ?? null;
  if (isD2eEncryptedCredential(cred)) {
    try {
      password = await decryptD2eCredentialPassword(cred.password, cred.salt, cred.serviceScope);
    } catch (e) {
      throw new CredentialDecryptError(
        `Cannot decrypt the ${cred.userScope ?? "database"} credential: ${(e as Error).message}`,
      );
    }
  }
  return {
    username: cred.username,
    password,
    userScope: cred.userScope ?? null,
    serviceScope: cred.serviceScope ?? null,
  };
}
