-- Private channels are authorized by the policies on realtime.messages, so without
-- a policy they deny. Not FORCEd: the owner (server pool, SECURITY DEFINER helpers)
-- must keep bypassing RLS.
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

-- RLS is not inherited. A database that already had a partitioned messages table
-- keeps it (V1 uses IF NOT EXISTS), so cover the partitions as well.
DO $$
DECLARE child regclass;
BEGIN
  FOR child IN
    WITH RECURSIVE tree AS (
      SELECT inhrelid FROM pg_inherits WHERE inhparent = 'realtime.messages'::regclass
      UNION
      SELECT i.inhrelid FROM pg_inherits i JOIN tree t ON i.inhparent = t.inhrelid
    )
    SELECT inhrelid::regclass FROM tree
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', child);
  END LOOP;
END $$;

-- Probe both extensions, so policies can treat broadcast and presence differently.
CREATE OR REPLACE FUNCTION realtime._authz_probe(p_topic text) RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = realtime, pg_temp
AS $$
  INSERT INTO realtime.messages (topic, extension, event, private)
  VALUES (p_topic, 'broadcast', 'authz-probe', true),
         (p_topic, 'presence', 'authz-probe', true);
$$;
REVOKE ALL ON FUNCTION realtime._authz_probe(text) FROM PUBLIC;
