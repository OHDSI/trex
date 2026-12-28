import { wrapPlans } from "graphile-utils";
import { sideEffect } from "postgraphile/grafast";
import { encryptPlaintextCredentials, type Queryable } from "../lib/database-credential.ts";

/**
 * save_database_credential() cannot reach the encryption key, so it stores the
 * password as given. Encrypt it as soon as the mutation has committed; if that
 * fails, the next boot picks the row up.
 */
export function credentialEncryptionPlugin(db: Queryable) {
  return wrapPlans({
    Mutation: {
      saveDatabaseCredential(plan, _$source, fieldArgs) {
        const $result = plan();
        sideEffect(fieldArgs.getRaw(["input", "pDatabaseId"]), async (databaseId: any) => {
          try {
            await encryptPlaintextCredentials(db, databaseId);
          } catch (e) {
            console.error("Failed to encrypt a saved database credential:", e);
          }
        });
        return $result;
      },
    },
  });
}
