"""End-to-end tests for ETL pipelines against a throwaway PostgreSQL.

Covers row matching and unchanged TOAST values under different replica
identities, and stopping, changing the source and starting again in every mode.
Needs docker; the source container is published on a random loopback port.
"""

import os
import shutil
import subprocess
import time
import uuid

import psycopg2
import pytest

from conftest import wait_for

pytestmark = pytest.mark.skipif(shutil.which("docker") is None, reason="needs docker")

BIG = "x" * 5000
STARTED = ("snapshotting", "streaming")


def _docker(*args, check=True):
    return subprocess.run(
        ["docker", *args], check=check, capture_output=True, text=True
    ).stdout.strip()


class Source:
    def __init__(self, port):
        self.port = port

    def run(self, sql, dbname="postgres"):
        conn = psycopg2.connect(
            host="127.0.0.1", port=self.port, user="postgres",
            password="testpw", dbname=dbname, connect_timeout=5,
        )
        conn.autocommit = True
        try:
            with conn.cursor() as cur:
                cur.execute(sql)
                return cur.fetchall() if cur.description else []
        finally:
            conn.close()

    def conn_str(self, publication, extra=""):
        return (
            f"host=127.0.0.1 port={self.port} dbname=postgres user=postgres "
            f"password=testpw publication={publication} {extra}"
        ).strip()

    def slots(self):
        return {r[0] for r in self.run("SELECT slot_name FROM pg_replication_slots")}


@pytest.fixture(scope="module")
def server(tmp_path_factory):
    name = f"etl-replication-{uuid.uuid4().hex[:8]}"
    _docker(
        "run", "-d", "--rm", "--name", name, "-p", "127.0.0.1::5432",
        "-e", "POSTGRES_PASSWORD=testpw", "postgres:16",
        "-c", "wal_level=logical", "-c", "max_replication_slots=30",
        "-c", "max_wal_senders=30",
    )
    try:
        source = Source(int(_docker("port", name, "5432/tcp").rsplit(":", 1)[1]))
        deadline = time.time() + 60
        while True:
            try:
                source.run("SELECT 1")
                break
            except psycopg2.Error:
                if time.time() > deadline:
                    raise
                time.sleep(0.5)
        # The pipeline only connects over verified TLS.
        _docker("exec", "-u", "postgres", name, "bash", "-c", """
            set -e; cd /var/lib/postgresql/data
            openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -subj /CN=TestCA
            openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj /CN=source
            openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
                -out server.crt -extfile <(echo subjectAltName=IP:127.0.0.1)
            chmod 600 server.key""")
        source.run("ALTER SYSTEM SET ssl = on")
        source.run("SELECT pg_reload_conf()")
        ca_file = tmp_path_factory.mktemp("etl") / "ca.pem"
        ca_file.write_text(_docker("exec", name, "cat", "/var/lib/postgresql/data/ca.crt"))
        os.environ["TREX_ETL_PG_CA_FILE"] = str(ca_file)
        yield source
    finally:
        os.environ.pop("TREX_ETL_PG_CA_FILE", None)
        _docker("rm", "-f", name, check=False)


@pytest.fixture
def source(server):
    """The server without tables, publications or unused slots of other tests."""
    deadline = time.time() + 20
    while server.slots() and time.time() < deadline:
        server.run(
            "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE NOT active"
        )
        time.sleep(0.2)
    for (pub,) in server.run("SELECT pubname FROM pg_publication"):
        server.run(f'DROP PUBLICATION "{pub}"')
    server.run("DROP SCHEMA public CASCADE")
    server.run("CREATE SCHEMA public")
    return server


@pytest.fixture
def open_node(node_factory, tmp_path):
    def create(db_path=None):
        return node_factory(
            load_etl=True, load_db=False, db_path=db_path or str(tmp_path / "target.db")
        )
    return create


def start(node, source, name, publication, mode="copy_and_cdc", extra="", batch=1000):
    node.execute(
        f"SELECT trex_etl_start('{name}', '{source.conn_str(publication, extra)}', "
        f"'{mode}', {batch}, 200, 500, 2)"
    )


def stop(node, name):
    node.execute(f"SELECT trex_etl_stop('{name}')")


def status(node, name):
    rows = node.execute(
        f"SELECT state, rows_replicated, error FROM trex_etl_status() WHERE name = '{name}'"
    )
    return (rows[0][0], int(rows[0][1]), rows[0][2])


def wait_error(node, name, text):
    wait_for(
        node,
        f"SELECT error FROM trex_etl_status() WHERE name = '{name}'",
        lambda rows: rows and text in (rows[0][0] or ""),
        timeout=30,
    )
    return status(node, name)


def wait_same(node, source, table, columns="*", timeout=30):
    """Wait until source and target hold the same rows."""
    order = "ORDER BY 1"
    expected = source.run(f"SELECT {columns} FROM {table} {order}")
    got = None
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            got = node.execute(f"SELECT {columns} FROM public.{table} {order}")
        except RuntimeError as e:
            got = str(e)
        if got == expected:
            return
        time.sleep(0.3)
    raise AssertionError(f"{table}: target {got!r}\nsource {expected!r}\n"
                         f"{node.execute('SELECT * FROM trex_etl_status()')}")


def wait_ready(node, name, tables):
    """Wait until the initial copy of all tables is handed over to streaming."""
    wait_for(
        node,
        f"SELECT count(*) FROM _etl_table_states WHERE pipeline_name = '{name}' "
        "AND phase IN ('sync_done', 'ready')",
        lambda rows: rows[0][0] == tables,
        timeout=30,
    )


def simple_table(source, table="r", publication="p", rows=3):
    source.run(
        f"CREATE TABLE {table}(id int PRIMARY KEY, v text);"
        f"INSERT INTO {table} SELECT i, 'v' || i FROM generate_series(1, {rows}) i;"
        f"CREATE PUBLICATION {publication} FOR TABLE {table}"
    )


# --- applying changes ---


@pytest.mark.parametrize("identity", ["DEFAULT", "FULL", "USING INDEX t_code"])
def test_updates_and_deletes_keep_all_columns(source, open_node, identity):
    source.run(f"""
        CREATE TABLE t(id int PRIMARY KEY, code text NOT NULL, big text, js jsonb,
                       raw bytea, tags text[], n int, opt int);
        CREATE UNIQUE INDEX t_code ON t(code);
        ALTER TABLE t REPLICA IDENTITY {identity};
        ALTER TABLE t ALTER big SET STORAGE EXTERNAL, ALTER js SET STORAGE EXTERNAL,
                      ALTER raw SET STORAGE EXTERNAL, ALTER tags SET STORAGE EXTERNAL;
        INSERT INTO t SELECT i, 'c' || i, '{BIG}', jsonb_build_object('k', '{BIG}'),
            convert_to('{BIG}', 'UTF8'), ARRAY['{BIG}'], 1, NULL FROM generate_series(1, 3) i;
        INSERT INTO t VALUES (4, 'c4', 'short', '{{}}', '', '{{}}', 1, NULL),
                             (5, 'c5', NULL, NULL, NULL, NULL, 1, 7);
        CREATE PUBLICATION p FOR TABLE t""")
    node = open_node()
    start(node, source, "a", "p")
    columns = ("id, code, big, length(cast(js as varchar)) > 5000, "
               "octet_length(raw), length(cast(tags as varchar)) > 5000, n, opt")
    wait_same(node, source, "t", columns)
    wait_ready(node, "a", 1)
    copied = status(node, "a")[1]
    assert copied == 5

    source.run("UPDATE t SET n = n + 1")
    wait_same(node, source, "t", columns)
    # Large columns that do change, including to empty and to NULL.
    source.run("UPDATE t SET big = '' WHERE id = 1")
    source.run("UPDATE t SET big = NULL, opt = 3 WHERE id = 2")
    source.run("UPDATE t SET big = big || 'y' WHERE id = 3")
    # A new key while the large columns stay unchanged.
    source.run("UPDATE t SET id = 30, code = 'c30' WHERE id = 3")
    source.run("UPDATE t SET opt = NULL WHERE id = 5")
    wait_same(node, source, "t", columns)
    source.run("DELETE FROM t WHERE id IN (2, 4, 5)")
    wait_same(node, source, "t", columns)

    state, rows, error = status(node, "a")
    assert (state, error) == ("streaming", "")
    assert rows == copied + 5 + 5 + 3


def test_rows_replicated_counts_only_changed_rows(source, open_node):
    simple_table(source)
    node = open_node()
    start(node, source, "a", "p", "cdc_only")
    wait_ready(node, "a", 1)
    # The target is empty in this mode, so neither statement finds its row.
    source.run("UPDATE r SET v = 'z' WHERE id = 1")
    source.run("DELETE FROM r WHERE id = 2")
    source.run("INSERT INTO r VALUES (4, 'd')")
    wait_for(node, "SELECT id FROM public.r", lambda rows: rows == [(4,)], timeout=30)
    assert status(node, "a")[1] == 1


def test_table_without_primary_key_is_reported(source, open_node):
    simple_table(source)
    source.run("CREATE TABLE nokey(a int); INSERT INTO nokey VALUES (1);"
               "ALTER PUBLICATION p ADD TABLE nokey")
    node = open_node()
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    state, _, error = status(node, "a")
    assert state in STARTED
    assert '"nokey" has no primary key' in error
    wait_ready(node, "a", 1)
    assert not any("table_sync" in s for s in source.slots())


# --- stop, change, start ---


def change_while_stopped(source):
    source.run("DELETE FROM r WHERE id = 1")
    source.run("UPDATE r SET v = 'changed' WHERE id = 2")
    source.run("INSERT INTO r VALUES (5, 'new')")


@pytest.mark.parametrize("new_process", [False, True])
@pytest.mark.parametrize("resume_mode", ["copy_and_cdc", "cdc_only"])
def test_restart_continues(source, open_node, resume_mode, new_process):
    simple_table(source)
    node = open_node()
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    source.run("INSERT INTO r VALUES (4, 'd')")
    wait_same(node, source, "r")
    slots = source.slots()
    stop(node, "a")

    change_while_stopped(source)
    if new_process:
        node.close()
        node = open_node()
    start(node, source, "a", "p", resume_mode)
    wait_same(node, source, "r")
    assert status(node, "a")[1] == 3
    source.run("UPDATE r SET v = 'live' WHERE id = 3")
    wait_same(node, source, "r")
    assert source.slots() == slots


def test_cdc_only_restart_on_loaded_target(source, open_node):
    simple_table(source)
    node = open_node()
    node.execute("CREATE SCHEMA IF NOT EXISTS public")
    node.execute("CREATE TABLE public.r(id INTEGER PRIMARY KEY, v VARCHAR)")
    node.execute("INSERT INTO public.r VALUES (1, 'v1'), (2, 'v2'), (3, 'v3')")
    start(node, source, "a", "p", "cdc_only")
    wait_ready(node, "a", 1)
    source.run("DELETE FROM r WHERE id = 3; INSERT INTO r VALUES (3, 'again'), (4, 'd')")
    wait_same(node, source, "r")
    stop(node, "a")
    change_while_stopped(source)
    start(node, source, "a", "p", "cdc_only")
    wait_same(node, source, "r")


def test_restart_after_kill_applies_every_change_once(source, open_node):
    simple_table(source)
    node = open_node()
    start(node, source, "a", "p", batch=50)
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    # Rows of one statement share LSNs, and batches end in the middle of it.
    source.run("INSERT INTO r SELECT i, 'm' || i FROM generate_series(100, 3099) i")
    source.run("CREATE TABLE copy_source AS SELECT i, 'c' || i FROM generate_series(5000, 7999) i;"
               "COPY copy_source TO '/tmp/rows'; COPY r FROM '/tmp/rows'")
    wait_for(node, "SELECT count(*) FROM public.r", lambda rows: rows[0][0] > 200, timeout=30)
    node.kill()
    before = open_node()
    done = before.execute("SELECT count(*) FROM public.r")[0][0]
    assert done < 6003, "the node was killed too late to test anything"
    source.run("DELETE FROM r WHERE id = 1")
    start(before, source, "a", "p", batch=50)
    wait_same(before, source, "r", timeout=60)


def test_interrupted_copy_starts_again(source, open_node):
    simple_table(source, rows=20000)
    node = open_node()
    start(node, source, "a", "p", batch=100)
    wait_for(node, "SELECT count(*) FROM public.r", lambda rows: rows[0][0] > 200, timeout=30)
    node.kill()
    node = open_node()
    phase = node.execute("SELECT phase FROM _etl_table_states")[0][0]
    assert phase == "data_sync", "the node was killed too late to test anything"
    source.run("DELETE FROM r WHERE id < 100")
    start(node, source, "a", "p")
    wait_same(node, source, "r", "count(*), min(id), count(DISTINCT id)", timeout=60)


def test_in_memory_restart_starts_clean(source, open_node):
    simple_table(source)
    node = open_node(":memory:")
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    slots = source.slots()
    node.kill()
    change_while_stopped(source)
    node = open_node(":memory:")
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    source.run("INSERT INTO r VALUES (6, 'live')")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    assert {s for s in source.slots() if "apply" in s} == {s for s in slots if "apply" in s}


def test_copy_only_repeats_its_own_copy(source, open_node):
    simple_table(source)
    node = open_node()
    try:
        node.execute("INSTALL postgres")
    except RuntimeError as e:
        pytest.skip(f"postgres scanner not available: {e}")
    for change in (None, change_while_stopped):
        if change:
            change(source)
        start(node, source, "a", "p", "copy_only")
        wait_for(node, "SELECT state FROM trex_etl_status()",
                 lambda rows: rows[0][0] in ("stopped", "error"), timeout=30)
        assert status(node, "a") == ("stopped", 3, "")
        wait_same(node, source, "r")
        stop(node, "a")
    start(node, source, "other", "p", "copy_only")
    wait_error(node, "other", "was not created by pipeline")


# --- several pipelines, existing tables, lost slots ---


def test_two_pipelines_on_one_server(source, open_node):
    simple_table(source, "r", "p1")
    simple_table(source, "s", "p2")
    node = open_node()
    start(node, source, "a", "p1")
    start(node, source, "b", "p2")
    wait_same(node, source, "r")
    wait_same(node, source, "s")
    wait_ready(node, "a", 1)
    wait_ready(node, "b", 1)
    assert len(source.slots()) == 2
    stop(node, "a")
    source.run("INSERT INTO r VALUES (10, 'x'); INSERT INTO s VALUES (10, 'y')")
    wait_same(node, source, "s")
    start(node, source, "a", "p1")
    wait_same(node, source, "r")
    assert status(node, "a")[2] == status(node, "b")[2] == ""


def test_existing_table_is_not_replaced(source, open_node):
    simple_table(source)
    node = open_node()
    node.execute("CREATE SCHEMA IF NOT EXISTS public")
    node.execute("CREATE TABLE public.r AS SELECT 99 AS id, 'mine' AS v")
    start(node, source, "a", "p")
    assert wait_error(node, "a", "was not created by pipeline 'a'")[0] == "error"
    assert node.execute("SELECT * FROM public.r") == [(99, "mine")]
    assert source.slots() == set()
    stop(node, "a")
    start(node, source, "a", "p", extra="resync=true")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    stop(node, "a")
    source.run("INSERT INTO r VALUES (4, 'd')")
    start(node, source, "a", "p")
    wait_same(node, source, "r")


@pytest.mark.parametrize("mode", ["copy_and_cdc", "cdc_only"])
def test_missing_slot_is_reported(source, open_node, mode):
    simple_table(source)
    node = open_node()
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    stop(node, "a")
    source.run("SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots")
    change_while_stopped(source)
    start(node, source, "a", "p", mode)
    assert "resync=true" in wait_error(node, "a", "no longer exists")[2]
    stop(node, "a")
    start(node, source, "a", "p", extra="resync=true")
    wait_same(node, source, "r")


def test_changed_table_is_copied_again_after_restart(source, open_node):
    simple_table(source)
    node = open_node()
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    wait_ready(node, "a", 1)
    source.run("ALTER TABLE r ADD COLUMN extra int DEFAULT 5; INSERT INTO r VALUES (4, 'd', 6)")
    wait_error(node, "a", "has changed during streaming")
    stop(node, "a")
    start(node, source, "a", "p", "cdc_only")
    wait_error(node, "a", "has missed changes")
    stop(node, "a")
    start(node, source, "a", "p")
    wait_same(node, source, "r")


@pytest.mark.parametrize("ran_here", [True, False])
def test_shared_slot_of_earlier_releases(source, open_node, ran_here):
    simple_table(source)
    source.run("SELECT pg_create_logical_replication_slot('supabase_etl_apply_1', 'pgoutput')")
    node = open_node()
    if ran_here:
        node.execute("CREATE TABLE _etl_checkpoints(pipeline_name VARCHAR)")
    start(node, source, "a", "p")
    wait_same(node, source, "r")
    assert ("supabase_etl_apply_1" in source.slots()) is not ran_here
