-- Only the host orchestrator accesses this schema.
CREATE TABLE triage.repos (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), repo text NOT NULL UNIQUE,
 github_id bigint NOT NULL UNIQUE, owner_id uuid NOT NULL, version int NOT NULL DEFAULT 1,
 config jsonb NOT NULL, credentials text NOT NULL, runner_hash text, runner_seen timestamptz,
 cursor_at timestamptz NOT NULL DEFAULT now(), poll_at timestamptz NOT NULL DEFAULT now(),
 paused boolean NOT NULL DEFAULT false
);
CREATE TABLE triage.deliveries (
 repo_id uuid REFERENCES triage.repos, delivery text, received timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(repo_id,delivery)
);
CREATE TABLE triage.jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), repo_id uuid NOT NULL REFERENCES triage.repos,
 number int NOT NULL CHECK(number>0), revision int NOT NULL DEFAULT 1, version int NOT NULL,
 state text NOT NULL DEFAULT 'received', reason text NOT NULL DEFAULT '', digest text,
 assessment jsonb, human_kind text, replay boolean NOT NULL DEFAULT false, base_sha text,
 approved_by uuid, approved_until timestamptz, attempts int NOT NULL DEFAULT 0,
 next_at timestamptz DEFAULT now(), lease uuid, expires timestamptz, session_id uuid,
 head_sha text, pr int, checks jsonb, repaired boolean DEFAULT false,
 intent text, evidence jsonb, updated timestamptz NOT NULL DEFAULT now(), UNIQUE(repo_id, number)
);
CREATE INDEX triage_due ON triage.jobs(next_at) WHERE next_at IS NOT NULL;
CREATE TABLE triage.audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, repo_id uuid NOT NULL REFERENCES triage.repos,
 job_id uuid REFERENCES triage.jobs, actor text NOT NULL, event text NOT NULL,
 details jsonb, created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX triage_history ON triage.audit(repo_id,created);
CREATE TABLE triage.tests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL REFERENCES triage.jobs,
 lease uuid NOT NULL, payload jsonb NOT NULL, claimed timestamptz, result jsonb,
 created timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE triage.control (singleton boolean PRIMARY KEY CHECK(singleton), paused boolean NOT NULL);
INSERT INTO triage.control VALUES(true,false);
REVOKE ALL ON SCHEMA triage FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA triage FROM PUBLIC;
