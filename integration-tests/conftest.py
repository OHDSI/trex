import multiprocessing as mp
import pathlib
import pytest
import tempfile
import time
import os
import logging

import trexsql_capi

logger = logging.getLogger(__name__)

# Must use 'spawn' so each child gets a fresh process (no inherited static state).
try:
    mp.set_start_method("spawn")
except RuntimeError as e:
    logger.debug("ignoring %s: %s", type(e).__name__, e)

if os.environ.get("TREX_COVERAGE") == "1":
    _profraw_dir = pathlib.Path(__file__).parent / "coverage" / "profraw"
    _profraw_dir.mkdir(parents=True, exist_ok=True)
    # %p = pid, %m = binary id. Generates one .profraw per subprocess.
    os.environ["LLVM_PROFILE_FILE"] = str(_profraw_dir / "trex-%p-%m.profraw")

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
POOL_EXT_TREX = f"{REPO_ROOT}/plugins/pool/build/debug/extension/pool/pool.trex"
DB_EXT_TREX = f"{REPO_ROOT}/plugins/db/build/debug/extension/db/db.trex"
PGWIRE_EXT_TREX = f"{REPO_ROOT}/plugins/pgwire/build/debug/extension/pgwire/pgwire.trex"
ATLAS_EXT_TREX = f"{REPO_ROOT}/plugins/atlas/build/release/extension/circe/circe.trex"
AI_EXT_TREX = f"{REPO_ROOT}/plugins/ai/build/debug/extension/ai/ai.trex"
CHDB_EXT_TREX = f"{REPO_ROOT}/plugins/chdb/build/debug/extension/chdb/chdb.trex"
HANA_EXT_TREX = f"{REPO_ROOT}/plugins/hana/build/debug/extension/hana_scan/hana_scan.trex"
TPM_EXT_TREX = f"{REPO_ROOT}/plugins/tpm/build/debug/extension/tpm/tpm.trex"
ETL_EXT_TREX = f"{REPO_ROOT}/plugins/etl/build/debug/extension/etl/etl.trex"
MIGRATION_EXT_TREX = f"{REPO_ROOT}/plugins/migration/build/debug/extension/migration/migration.trex"
CQL2ELM_EXT_TREX = f"{REPO_ROOT}/plugins/cql2elm/build/release/extension/cql2elm/cql2elm.trex"
FHIR_EXT_TREX = f"{REPO_ROOT}/plugins/fhir/build/debug/extension/fhir/fhir.trex"
TREXAS_EXT_TREX = f"{REPO_ROOT}/plugins/runtime/build/debug/extension/trexas/trexas.trex"

# trexsql Python API requires .duckdb_extension suffix for LOAD.
POOL_EXT = f"{REPO_ROOT}/plugins/pool/build/debug/extension/pool/pool.duckdb_extension"
DB_EXT = f"{REPO_ROOT}/plugins/db/build/debug/extension/db/db.duckdb_extension"
PGWIRE_EXT = f"{REPO_ROOT}/plugins/pgwire/build/debug/extension/pgwire/pgwire.duckdb_extension"
ATLAS_EXT = f"{REPO_ROOT}/plugins/atlas/build/release/extension/circe/circe.duckdb_extension"
AI_EXT = f"{REPO_ROOT}/plugins/ai/build/debug/extension/ai/ai.duckdb_extension"
CHDB_EXT = f"{REPO_ROOT}/plugins/chdb/build/debug/extension/chdb/chdb.duckdb_extension"
HANA_EXT = f"{REPO_ROOT}/plugins/hana/build/debug/extension/hana_scan/hana_scan.duckdb_extension"
TPM_EXT = f"{REPO_ROOT}/plugins/tpm/build/debug/extension/tpm/tpm.duckdb_extension"
ETL_EXT = f"{REPO_ROOT}/plugins/etl/build/debug/extension/etl/etl.duckdb_extension"
MIGRATION_EXT = f"{REPO_ROOT}/plugins/migration/build/debug/extension/migration/migration.duckdb_extension"
CQL2ELM_EXT = f"{REPO_ROOT}/plugins/cql2elm/build/release/extension/cql2elm/cql2elm.duckdb_extension"
FHIR_EXT = f"{REPO_ROOT}/plugins/fhir/build/debug/extension/fhir/fhir.duckdb_extension"
TREXAS_EXT = f"{REPO_ROOT}/plugins/runtime/build/debug/extension/trexas/trexas.duckdb_extension"

for src, dst in [
    (POOL_EXT_TREX, POOL_EXT),
    (DB_EXT_TREX, DB_EXT),
    (PGWIRE_EXT_TREX, PGWIRE_EXT),
    (ATLAS_EXT_TREX, ATLAS_EXT),
    (CQL2ELM_EXT_TREX, CQL2ELM_EXT),
    (AI_EXT_TREX, AI_EXT),
    (CHDB_EXT_TREX, CHDB_EXT),
    (HANA_EXT_TREX, HANA_EXT),
    (TPM_EXT_TREX, TPM_EXT),
    (ETL_EXT_TREX, ETL_EXT),
    (MIGRATION_EXT_TREX, MIGRATION_EXT),
    (TREXAS_EXT_TREX, TREXAS_EXT),
    (FHIR_EXT_TREX, FHIR_EXT),
]:
    if os.path.exists(src) and not os.path.exists(dst):
        os.symlink(src, dst)

class _PortCounter:
    """Module-level counters bundled in a class to avoid `global` statements."""
    gossip = 19000
    flight = 19100
    pgwire = 19200
    trexas = 19300


def alloc_ports():
    """Allocate a unique gossip+flight+pgwire+trexas port tuple per call."""
    gp = _PortCounter.gossip
    fp = _PortCounter.flight
    pp = _PortCounter.pgwire
    tp = _PortCounter.trexas
    _PortCounter.gossip += 1
    _PortCounter.flight += 1
    _PortCounter.pgwire += 1
    _PortCounter.trexas += 1
    return gp, fp, pp, tp


# Each node runs in its own OS process because extensions use static globals.

def _node_worker(ext_paths, cmd_queue, result_queue, db_path=None):
    """Child process: create trexsql connection, load extensions, run commands."""
    # Use the real filesystem (not tmpfs /tmp) to avoid filling RAM-backed storage.
    _db_base = os.path.join(REPO_ROOT, "tmp", "fhir-test-dbs")
    os.makedirs(_db_base, exist_ok=True)
    db_dir = tempfile.mkdtemp(dir=_db_base)
    db_file = db_path or os.path.join(db_dir, "fhir.db")
    try:
        config = {
            "allow_unsigned_extensions": "true",
            "allow_extensions_metadata_mismatch": "true",
        }
        # TREXSQL_LIB runs the node on libtrexsql instead of the upstream duckdb
        # wheel, which lacks the storage extension API that ATTACH ... (TYPE x) needs.
        trexsql_lib = os.environ.get("TREXSQL_LIB")
        if trexsql_lib:
            # Otherwise libtrexsql downloads its default extension set on open.
            os.environ.setdefault("TREX_EXTENSIONS", "none")
            conn = trexsql_capi.Connection(trexsql_lib, db_file, config)
            run = conn.execute
        else:
            import duckdb
            conn = duckdb.connect(db_file, config=config)
            run = lambda sql: _fetchall(conn.execute(sql))
        for path in ext_paths:
            run(f"LOAD '{path}'")
        result_queue.put(("ready", os.path.join(db_dir, "fhir.db")))
    except Exception as e:
        result_queue.put(("init_error", str(e)))
        import shutil
        shutil.rmtree(db_dir, ignore_errors=True)
        return

    while True:
        cmd = cmd_queue.get()
        if cmd is None:
            break
        try:
            result_queue.put(("ok", run(cmd)))
        except Exception as e:
            result_queue.put(("error", str(e)))

    conn.close()
    import shutil
    shutil.rmtree(db_dir, ignore_errors=True)


def _fetchall(result):
    try:
        return result.fetchall()
    except Exception:
        return []


class Node:
    """A trexsql node running in a separate process with extensions loaded."""

    def __init__(self, ext_paths, gossip_port, flight_port, pgwire_port, trexas_port,
                 db_path=None):
        self.gossip_port = gossip_port
        self.flight_port = flight_port
        self.pgwire_port = pgwire_port
        self.trexas_port = trexas_port
        self._cmd_queue = mp.Queue()
        self._result_queue = mp.Queue()
        self._process = mp.Process(
            target=_node_worker,
            args=(ext_paths, self._cmd_queue, self._result_queue, db_path),
        )
        self._process.start()
        status, data = self._result_queue.get(timeout=15)
        if status != "ready":
            self._process.join(timeout=5)
            raise RuntimeError(f"Node init failed: {data}")
        self._db_file = data

    def execute(self, sql, timeout=90):
        """Execute SQL and return fetchall() result (list of tuples)."""
        self._cmd_queue.put(sql)
        status, data = self._result_queue.get(timeout=timeout)
        if status == "error":
            raise RuntimeError(data)
        return data

    def kill(self):
        """End the node's process without any shutdown."""
        self._process.kill()
        self._process.join(timeout=5)

    def close(self):
        try:
            self._cmd_queue.put(None)
            self._process.join(timeout=5)
        except Exception as e:
            logger.debug("ignoring %s: %s", type(e).__name__, e)
        if self._process.is_alive():
            self._process.kill()
            self._process.join(timeout=2)
        # Clean up temp database directory if the child didn't
        if self._db_file:
            import shutil
            db_dir = os.path.dirname(self._db_file)
            shutil.rmtree(db_dir, ignore_errors=True)


def wait_for(node, sql, check, timeout=10, interval=0.5):
    """Retry sql on node until check(result) returns True."""
    deadline = time.time() + timeout
    last_result = None
    last_err = None
    while time.time() < deadline:
        try:
            last_result = node.execute(sql)
            if check(last_result):
                return last_result
        except Exception as e:
            last_err = e
        time.sleep(interval)
    msg = f"Condition not met within {timeout}s for: {sql}"
    if last_result is not None:
        msg += f"\nLast result: {last_result}"
    if last_err is not None:
        msg += f"\nLast error: {last_err}"
    raise TimeoutError(msg)


@pytest.fixture
def node_factory():
    """Factory that creates trexsql nodes (each in a separate process)."""
    nodes = []

    def create_node(load_db=True, load_pgwire=False,
                     load_atlas=False, load_cql2elm=False, load_ai=False,
                     load_chdb=False, load_hana=False, load_tpm=False,
                     load_etl=False, load_migration=False, load_fhir=False,
                     load_trexas=False, load_flight=None, load_swarm=None,
                     db_path=None):
        # db_path: database to open and keep (or ":memory:") instead of a temporary file.
        # load_flight and load_swarm are accepted but ignored (both merged into db)
        ext_paths = [POOL_EXT]  # pool must always load first
        if load_db:
            ext_paths.append(DB_EXT)
        if load_pgwire:
            ext_paths.append(PGWIRE_EXT)
        if load_atlas:
            ext_paths.append(ATLAS_EXT)
        if load_cql2elm:
            ext_paths.append(CQL2ELM_EXT)
        if load_ai:
            ext_paths.append(AI_EXT)
        if load_chdb:
            ext_paths.append(CHDB_EXT)
        if load_hana:
            ext_paths.append(HANA_EXT)
        if load_tpm:
            ext_paths.append(TPM_EXT)
        if load_etl:
            ext_paths.append(ETL_EXT)
        if load_migration:
            ext_paths.append(MIGRATION_EXT)
        if load_fhir:
            ext_paths.append(FHIR_EXT)
        if load_trexas:
            ext_paths.append(TREXAS_EXT)
        gossip_port, flight_port, pgwire_port, trexas_port = alloc_ports()
        node = Node(ext_paths, gossip_port, flight_port, pgwire_port, trexas_port, db_path)
        nodes.append(node)
        return node

    yield create_node

    for node in nodes:
        try:
            node.close()
        except Exception as e:
            logger.debug("ignoring %s: %s", type(e).__name__, e)


def create_node_with_tables(node_factory_fn, tables_sql_list, node_name, cluster_id,
                            gossip_seeds=None, distributed_engine=False,
                            roles=None):
    """Create a node, start gossip + flight, and populate tables.

    Args:
        node_factory_fn: The create_node callable from node_factory fixture.
        tables_sql_list: List of SQL CREATE TABLE statements to execute.
        node_name: Logical name for this node in the cluster.
        cluster_id: Cluster identifier for gossip.
        gossip_seeds: Optional comma-separated seed addresses (host:port,...).
        distributed_engine: Whether to enable the DataFusion distributed engine.
        roles: List of distributed roles (e.g. ["scheduler", "executor"]).

    Returns:
        Node instance with tables created and gossip/flight started.
    """
    node = node_factory_fn()

    for sql in tables_sql_list:
        node.execute(sql)

    if gossip_seeds:
        node.execute(
            f"SELECT trex_db_start_seeds('127.0.0.1', {node.gossip_port}, "
            f"'{cluster_id}', '{gossip_seeds}')"
        )
    else:
        node.execute(
            f"SELECT trex_db_start('127.0.0.1', {node.gossip_port}, '{cluster_id}')"
        )

    node.execute(
        f"SELECT trex_db_flight_start('0.0.0.0', {node.flight_port})"
    )

    return node


def setup_two_node_cluster(node_factory_fn, tables_a, tables_b,
                           cluster_id="test-cluster",
                           distributed_engine=False):
    """Set up a two-node cluster with different tables on each node.

    Args:
        node_factory_fn: The create_node callable from node_factory fixture.
        tables_a: List of SQL CREATE TABLE statements for node A.
        tables_b: List of SQL CREATE TABLE statements for node B.
        cluster_id: Cluster identifier.
        distributed_engine: Whether to enable distributed engine.

    Returns:
        Tuple of (node_a, node_b).
    """
    node_a = create_node_with_tables(
        node_factory_fn, tables_a, "node-a", cluster_id,
        distributed_engine=distributed_engine,
        roles=["scheduler", "executor"],
    )
    node_b = create_node_with_tables(
        node_factory_fn, tables_b, "node-b", cluster_id,
        gossip_seeds=f"127.0.0.1:{node_a.gossip_port}",
        distributed_engine=distributed_engine,
        roles=["executor"],
    )
    return node_a, node_b


def setup_three_node_cluster(node_factory_fn, tables_a, tables_b, tables_c,
                             cluster_id="test-cluster",
                             distributed_engine=False):
    """Set up a three-node cluster with different tables on each node.

    Returns:
        Tuple of (node_a, node_b, node_c).
    """
    node_a = create_node_with_tables(
        node_factory_fn, tables_a, "node-a", cluster_id,
        distributed_engine=distributed_engine,
        roles=["scheduler", "executor"],
    )
    seed = f"127.0.0.1:{node_a.gossip_port}"
    node_b = create_node_with_tables(
        node_factory_fn, tables_b, "node-b", cluster_id,
        gossip_seeds=seed,
        distributed_engine=distributed_engine,
        roles=["executor"],
    )
    node_c = create_node_with_tables(
        node_factory_fn, tables_c, "node-c", cluster_id,
        gossip_seeds=seed,
        distributed_engine=distributed_engine,
        roles=["executor"],
    )
    return node_a, node_b, node_c
