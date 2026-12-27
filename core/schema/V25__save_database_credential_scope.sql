-- V9 made (databaseId, username, userScope) the key of database_credential, but
-- save_database_credential still named the old two-column key and failed with
-- 42P10. Two more things change with the key:
--   * the unique index treats NULL scopes as distinct, so ON CONFLICT never finds
--     a row without a scope. Match with IS NOT DISTINCT FROM under a lock instead.
--   * the function was STRICT, which turned a save without a scope into a no-op.
-- A new password also clears password_encrypted, which readers prefer; the core
-- server encrypts the plaintext after the save.
CREATE OR REPLACE FUNCTION trexdb.save_database_credential(
  p_database_id TEXT,
  p_username TEXT,
  p_password TEXT,
  p_user_scope TEXT DEFAULT NULL,
  p_service_scope TEXT DEFAULT NULL
) RETURNS trexdb.database_credential AS $$
DECLARE
  saved trexdb.database_credential;
BEGIN
  IF p_database_id IS NULL OR p_username IS NULL OR p_password IS NULL THEN
    RAISE EXCEPTION 'database id, username and password are required'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;

  PERFORM 1 FROM trexdb.database WHERE id = p_database_id FOR UPDATE;

  UPDATE trexdb.database_credential SET
    password = p_password,
    password_encrypted = NULL,
    "serviceScope" = p_service_scope,
    "updatedAt" = NOW()
  WHERE id = (
    SELECT c.id FROM trexdb.database_credential c
     WHERE c."databaseId" = p_database_id
       AND c.username = p_username
       AND c."userScope" IS NOT DISTINCT FROM p_user_scope
     ORDER BY c."updatedAt" DESC NULLS LAST, c.id
     LIMIT 1
  )
  RETURNING * INTO saved;

  IF NOT FOUND THEN
    INSERT INTO trexdb.database_credential
      ("databaseId", username, password, "userScope", "serviceScope")
    VALUES (p_database_id, p_username, p_password, p_user_scope, p_service_scope)
    RETURNING * INTO saved;
  END IF;

  RETURN saved;
END;
$$ LANGUAGE plpgsql VOLATILE CALLED ON NULL INPUT SECURITY DEFINER SET search_path = trexdb;
