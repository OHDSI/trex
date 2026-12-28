-- V3 granted `authenticated` CRUD on trexdb tables, present and future, leaving
-- rows to RLS. That only holds for tables that have RLS, which the OIDC
-- provider's tables and the migration history do not. Only server code uses
-- those, as the owner or service_role.
DO $$
DECLARE
  obj RECORD;
BEGIN
  FOR obj IN
    SELECT c.oid::regclass AS name
      FROM pg_class c
     WHERE c.relnamespace = 'trexdb'::regnamespace
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND NOT c.relrowsecurity
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE %s FROM anon, authenticated', obj.name);
  END LOOP;

  -- Default privileges belong to the role that set them, which need not be the
  -- role migrating now. Altering another role's requires membership in it.
  FOR obj IN
    SELECT DISTINCT pg_get_userbyid(d.defaclrole) AS owner,
           pg_has_role(current_user, d.defaclrole, 'MEMBER') AS can_alter
      FROM pg_default_acl d, aclexplode(d.defaclacl) a
     WHERE d.defaclnamespace = 'trexdb'::regnamespace
       AND d.defaclobjtype IN ('r', 'S')
       AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
  LOOP
    IF obj.can_alter THEN
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA trexdb REVOKE ALL ON TABLES FROM anon, authenticated', obj.owner);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA trexdb REVOKE ALL ON SEQUENCES FROM anon, authenticated', obj.owner);
    ELSE
      RAISE WARNING 'trexdb default privileges set by role % still grant to anon or authenticated; revoke them as that role', obj.owner;
    END IF;
  END LOOP;
END;
$$;

-- No table left to these roles draws its keys from a sequence.
REVOKE ALL ON ALL SEQUENCES IN SCHEMA trexdb FROM anon, authenticated;

-- Sessions, refresh tokens and API keys are written by the server only. Admins
-- reach them as service_role.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON trexdb.session, trexdb.refresh_token, trexdb.api_key FROM authenticated;
