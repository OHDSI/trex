-- The functions run statements in the engine with the server's access to files,
-- the network and the cluster, so only roles that were granted EXECUTE may call
-- them.
REVOKE EXECUTE ON FUNCTION pg_trex_query(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_trex_distributed_query(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION pg_trex_status() FROM PUBLIC;
