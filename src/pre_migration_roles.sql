-- Roles that must exist before the core schema migrations run. main.rs runs each
-- statement in its own transaction and tolerates failures; statements are
-- separated by blank lines, so none may contain one.

-- Only ever a GRANT target in V1, so NOLOGIN suffices.
CREATE ROLE postgres NOLOGIN;

CREATE ROLE anon NOLOGIN NOINHERIT;

CREATE ROLE authenticated NOLOGIN NOINHERIT;

-- V1 sets the password with an unconditional ALTER ROLE right after its own
-- guard, so the password stays defined in exactly one place.
CREATE ROLE authenticator NOINHERIT LOGIN;

-- Only a superuser, or on 16+ a role that has BYPASSRLS itself, may hand out
-- BYPASSRLS. Without it service_role depends on the row level security policies.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RETURN;
  END IF;
  BEGIN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  EXCEPTION WHEN insufficient_privilege THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT;
  END;
END $$;

-- V1 creates supabase_admin with REPLICATION and then a schema owned by it. A
-- non-superuser may do neither unless the role exists and it can SET ROLE to it.
-- V5 drops the role again, so this must stop once V5 is applied.
DO $$
DECLARE
  dropped boolean := false;
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  IF to_regclass('trexdb.refinery_schema_history') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM trexdb.refinery_schema_history WHERE version >= 5)'
      INTO dropped;
  END IF;
  IF dropped THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin NOLOGIN;
  END IF;
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE 'GRANT supabase_admin TO CURRENT_USER WITH SET TRUE, INHERIT TRUE';
  ELSE
    GRANT supabase_admin TO CURRENT_USER;
  END IF;
END $$;

-- The server switches to these roles on its own connections (realtime channel
-- checks). A superuser always can; any other role needs the membership.
DO $$
DECLARE
  is_16 boolean := current_setting('server_version_num')::int >= 160000;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT pg_has_role(current_user, target, CASE WHEN is_16 THEN 'SET' ELSE 'MEMBER' END) THEN
      EXECUTE format('GRANT %I TO CURRENT_USER', target)
        || CASE WHEN is_16 THEN ' WITH SET TRUE, INHERIT FALSE' ELSE '' END;
    END IF;
  END LOOP;
END $$;
