-- All grants are opt-in. Only the Trex host has a release execution path.
CREATE TABLE claw.release_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  app_id text,
  installation_id text,
  encrypted_key text,
  revision integer NOT NULL DEFAULT 0
);
INSERT INTO claw.release_settings DEFAULT VALUES;

CREATE TABLE claw.release_projects (
  project text PRIMARY KEY CHECK (project IN ('trex','sibyl','pythia')),
  enabled boolean NOT NULL DEFAULT false,
  require_green_ci boolean NOT NULL DEFAULT true
);
INSERT INTO claw.release_projects (project) VALUES ('trex'),('sibyl'),('pythia');

CREATE TABLE claw.release_permissions (
  project text REFERENCES claw.release_projects,
  discord_user_id text CHECK (discord_user_id ~ '^[0-9]{17,20}$'),
  prerelease boolean NOT NULL,
  stable boolean NOT NULL,
  granted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project,discord_user_id),
  CHECK (prerelease OR stable)
);

CREATE TABLE claw.releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interaction_id text UNIQUE NOT NULL,
  project text NOT NULL REFERENCES claw.release_projects,
  tag text NOT NULL,
  sha text NOT NULL,
  requester text NOT NULL,
  guild_id text NOT NULL,
  channel_id text NOT NULL,
  parent_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  confirmed_at timestamptz,
  confirmed_by text CHECK (confirmed_by = requester),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','expired','cancelled','queued','publishing','running','failed','published')),
  run_url text,
  release_url text,
  detail text,
  poll_after timestamptz NOT NULL DEFAULT now(),
  notified boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX release_one_active ON claw.releases(project)
  WHERE status IN ('queued','publishing','running');
CREATE UNIQUE INDEX release_once ON claw.releases(project,tag)
  WHERE status IN ('queued','publishing','running','published');
CREATE INDEX release_poll ON claw.releases(poll_after) WHERE NOT notified;

CREATE TABLE claw.release_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL,
  event text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION claw.audit_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO claw.release_audit(actor,event,data)
  VALUES ('discord:' || NEW.requester, NEW.status,
    jsonb_build_object('id',NEW.id,'project',NEW.project,'tag',NEW.tag,
      'sha',NEW.sha,'channel',NEW.channel_id,'detail',NEW.detail));
  RETURN NEW;
END $$;
CREATE TRIGGER release_transition AFTER INSERT OR UPDATE OF status ON claw.releases
  FOR EACH ROW EXECUTE FUNCTION claw.audit_release();

CREATE FUNCTION claw.reject_audit_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Release audit history is append-only';
END $$;
CREATE TRIGGER immutable_release_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON claw.release_audit
  FOR EACH STATEMENT EXECUTE FUNCTION claw.reject_audit_rewrite();
REVOKE ALL ON claw.release_settings, claw.release_permissions, claw.release_projects,
  claw.releases, claw.release_audit FROM PUBLIC;
