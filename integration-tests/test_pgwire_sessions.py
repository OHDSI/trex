"""Lifecycle of the pooled engine sessions behind pgwire connections.

Most tests run with a pool of one connection, so each client is certain to get
the engine connection the previous one used.
"""

import base64
import json
import os
import signal
import socket
import struct
import threading
import time

import psycopg2
import pytest

from conftest import wait_for


def _connect(node, dbname="any", **kwargs):
    conn = psycopg2.connect(
        host="127.0.0.1",
        port=node.pgwire_port,
        user="any",
        password=kwargs.pop("password", "test"),
        dbname=dbname,
        connect_timeout=15,
        **kwargs,
    )
    conn.autocommit = True
    return conn


def _run(conn, sql):
    with conn.cursor() as cur:
        cur.execute(sql)
        return cur.fetchall() if cur.description else None


def _once(node, sql, **kwargs):
    conn = _connect(node, **kwargs)
    try:
        return _run(conn, sql)
    finally:
        conn.close()


def _start_pgwire(node, credentials=""):
    node.execute(
        f"SELECT trex_pgwire_start('127.0.0.1', {node.pgwire_port}, 'test', '{credentials}')"
    )


@pytest.fixture
def pool_node(node_factory, monkeypatch):
    """Starts a pgwire node with the given pool size."""

    def start(size=1, credentials="", **env):
        monkeypatch.setenv("TREX_POOL_SIZE", str(size))
        for name, value in env.items():
            monkeypatch.setenv(name, value)
        node = node_factory(load_pgwire=True, load_db=False)
        _start_pgwire(node, credentials)
        return node

    return start


STATE = {
    "variable": ("SET VARIABLE leftover = 5", "SELECT getvariable('leftover')", [(None,)]),
    "prepared statement": (
        'PREPARE "left over" AS SELECT 1',
        "SELECT count(*) FROM duckdb_prepared_statements() WHERE name = 'left over'",
        [(0,)],
    ),
    "temp table": ("CREATE TEMP TABLE leftover AS SELECT 1", None, None),
    "temp view": ("CREATE TEMP VIEW leftover AS SELECT 1", None, None),
    "temp macro": ("CREATE TEMP MACRO leftover(a) AS a + 1", None, None),
    "temp table macro": ("CREATE TEMP MACRO leftover(a) AS TABLE SELECT a", None, None),
    "temp sequence": ("CREATE TEMP SEQUENCE leftover", None, None),
    "temp type": ("CREATE TEMP TYPE leftover AS ENUM ('a')", None, None),
    "session setting": (
        "SET SESSION default_null_order = 'NULLS_FIRST'",
        "SELECT current_setting('default_null_order')",
        [("NULLS_LAST",)],
    ),
    "local-only setting": (
        "SET streaming_buffer_size = '5MiB'",
        "SELECT value FROM duckdb_settings() WHERE name = 'streaming_buffer_size'",
        [("10.0 MiB",)],
    ),
    "current database": ("USE\nother", "SELECT current_database() = 'other'", [(False,)]),
    "open transaction": ("BEGIN; CREATE TABLE leftover (a INT)", None, None),
}


def test_session_state_ends_with_the_session(pool_node):
    node = pool_node()
    node.execute("ATTACH ':memory:' AS other")
    for kind, (leave, check, expected) in STATE.items():
        _once(node, leave)
        if check is None:
            # The name is free again.
            _once(node, leave)
        else:
            assert _once(node, check) == expected, kind


def test_dependent_temp_objects_are_removed(pool_node):
    node = pool_node()
    _once(
        node,
        "CREATE TEMP TYPE mood AS ENUM ('a'); CREATE TEMP SEQUENCE seq;"
        "CREATE TEMP TABLE t (m mood, i INT DEFAULT nextval('seq'));"
        'CREATE TEMP VIEW "v ""1" AS SELECT * FROM t',
    )
    left = _once(
        node,
        "SELECT table_name FROM information_schema.tables WHERE table_catalog = 'temp'",
    )
    assert left == []


def test_shared_engine_state_outlives_the_session(pool_node):
    node = pool_node()
    _once(node, "ATTACH ':memory:' AS \"cache-1\"; CREATE TABLE \"cache-1\".main.t AS SELECT 7 AS a")
    _once(node, "SET threads = 3; CREATE TABLE plain AS SELECT 8 AS a")
    for _ in range(2):
        conn = _connect(node)
        _run(conn, 'USE "cache-1"')
        assert _run(conn, "SELECT a FROM t") == [(7,)]
        conn.close()
        assert _once(node, "SELECT a FROM plain") == [(8,)]
        assert _once(node, "SELECT current_setting('threads')::INT") == [(3,)]


def test_a_later_global_setting_reaches_reused_connections(pool_node):
    node = pool_node()
    _once(node, "SET SESSION default_null_order = 'NULLS_FIRST'")
    _once(node, "SET GLOBAL default_null_order = 'NULLS_FIRST_ON_ASC_LAST_ON_DESC'")
    got = _once(node, "SELECT current_setting('default_null_order')")
    assert got == [("NULLS_FIRST_ON_ASC_LAST_ON_DESC",)]


def test_stopping_the_server_during_a_query_returns_the_connection(pool_node):
    node = pool_node(TREX_POOL_LEASE_TIMEOUT_MS="5000")
    conn = _connect(node)

    def long_query():
        try:
            _run(conn, "SELECT count(*) FROM range(3000000000) t(i) WHERE i % 7 = 3")
        except psycopg2.Error:
            pass

    thread = threading.Thread(target=long_query)
    thread.start()
    time.sleep(0.5)
    node.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
    thread.join(timeout=60)
    _start_pgwire(node)
    assert _once(node, "SELECT 1") == [(1,)]


def _startup(node):
    """A raw connection that has sent its startup message."""
    sock = socket.create_connection(("127.0.0.1", node.pgwire_port), timeout=10)
    params = b"user\0any\0database\0any\0\0"
    sock.sendall(struct.pack("!ii", len(params) + 8, 196608) + params)
    return sock


def _message(kind, body):
    return kind + struct.pack("!i", len(body) + 4) + body


def test_a_session_is_leased_after_authentication(pool_node):
    node = pool_node(TREX_POOL_LEASE_TIMEOUT_MS="3000")
    waiting = [socket.create_connection(("127.0.0.1", node.pgwire_port)) for _ in range(20)]
    waiting += [_startup(node) for _ in range(20)]
    with pytest.raises(psycopg2.OperationalError):
        _once(node, "SELECT 1", password="wrong")
    assert _once(node, "SELECT 1") == [(1,)]
    for sock in waiting:
        sock.close()


def test_statements_need_a_completed_login(pool_node):
    node = pool_node()
    sock = _startup(node)
    initial = b"UNKNOWN\0" + struct.pack("!i", 0)
    query = _message(b"Q", b"CREATE TABLE not_logged_in (a INT)\0")
    extended = (
        _message(b"P", b"\0CREATE TABLE not_logged_in (a INT)\0\0\0")
        + _message(b"B", b"\0\0" + b"\0\0" * 3)
        + _message(b"E", b"\0" + struct.pack("!i", 0))
        + _message(b"S", b"")
    )
    sock.sendall(_message(b"p", initial) + query + extended)
    # The server closes the connection once the client had time to read the error.
    while sock.recv(4096):
        pass
    time.sleep(1)
    sock.close()
    assert node.execute(
        "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'not_logged_in'"
    ) == [(0,)]


def test_unauthenticated_connections_beyond_the_limit_wait(pool_node):
    node = pool_node(TREX_PGWIRE_MAX_UNAUTHENTICATED="2")
    idle = [_startup(node) for _ in range(2)]
    result = []
    client = threading.Thread(target=lambda: result.append(_once(node, "SELECT 1")))
    client.start()
    client.join(timeout=2)
    assert client.is_alive()
    idle[0].close()
    client.join(timeout=10)
    assert result == [[(1,)]]
    idle[1].close()


def test_an_exhausted_pool_does_not_hold_up_other_connections(pool_node):
    node = pool_node(TREX_POOL_LEASE_TIMEOUT_MS="3000")
    first = _connect(node)
    errors = []

    def second():
        try:
            _once(node, "SELECT 1")
        except psycopg2.Error as e:
            errors.append(str(e))

    thread = threading.Thread(target=second)
    thread.start()
    time.sleep(0.5)
    started = time.time()
    assert _run(first, "SELECT 1") == [(1,)]
    assert time.time() - started < 2
    thread.join(timeout=15)
    assert "pool exhausted" in errors[0]
    first.close()
    assert _once(node, "SELECT 1") == [(1,)]


@pytest.mark.parametrize("sql", ["abc\u00e9", "SET SESSIO\u00e9 = 1", "SET LOCA\u20ac = 1"])
def test_multibyte_text_does_not_end_the_connection(pool_node, sql):
    node = pool_node()
    conn = _connect(node)
    with pytest.raises(psycopg2.Error):
        _run(conn, sql)
    assert _run(conn, "SELECT 1") == [(1,)]
    conn.close()


def test_hana_errors_are_not_replaced_by_local_results(pool_node):
    """The HANA endpoint is unreachable, so every wrapped statement fails."""
    credentials = [
        {
            "id": "hanadb",
            "dialect": "hana",
            "host": "127.0.0.1",
            "port": 1,
            "name": "HDB",
            "credentials": [{"userScope": "Admin", "username": "u", "password": "p"}],
        }
    ]
    node = pool_node(credentials=base64.b64encode(json.dumps(credentials).encode()).decode())
    node.execute("CREATE TABLE person AS SELECT 'local' AS origin")
    conn = _connect(node, dbname="hanadb")
    for sql in [
        "SELECT * FROM person",
        "WITH p AS (SELECT * FROM person) SELECT * FROM p",
        "SELECT * FROM person WHERE origin <> 'pg_catalog'",
        "SELECT * FROM person -- information_schema",
    ]:
        with pytest.raises(psycopg2.Error, match="trex_hana_scan|(?i:hana|connect)"):
            _run(conn, sql)
    assert _run(conn, "SELECT 1") == [(1,)]
    assert _run(conn, "/* check */ select 1 as ok;") == [(1,)]
    assert len(_run(conn, "SELECT version()")) == 1
    assert _run(conn, "SELECT count(*) > 0 FROM pg_catalog.pg_class") == [(True,)]
    conn.close()


def _free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture
def server_only_node(node_factory, monkeypatch):
    """A node without local data whose sessions live on a data node."""
    cluster = {
        "cluster_id": "sessions",
        "nodes": {
            "data": {
                "gossip_addr": f"127.0.0.1:{_free_port()}",
                "extensions": [
                    {"name": "flight", "config": {"host": "127.0.0.1", "port": _free_port()}}
                ],
            },
            "server": {"gossip_addr": f"127.0.0.1:{_free_port()}", "data_node": False},
        },
    }
    monkeypatch.setenv("SWARM_CONFIG", json.dumps(cluster))
    monkeypatch.setenv("TREX_FLIGHT_SESSION_TTL_SECS", "3")
    monkeypatch.setenv("TREX_POOL_SIZE", "4")
    monkeypatch.setenv("SWARM_NODE", "data")
    node_factory()
    monkeypatch.setenv("SWARM_NODE", "server")
    server = node_factory(load_pgwire=True)
    wait_for(
        server,
        "SELECT count(*) FROM trex_db_services() WHERE service_name = 'flight'",
        lambda rows: rows[0][0] >= 1,
        timeout=20,
    )
    _start_pgwire(server)
    return server


def test_remote_session_outlives_idle_time_while_its_client_is_connected(server_only_node):
    conn = _connect(server_only_node)
    _run(conn, "SET VARIABLE kept = 5")
    time.sleep(7)
    assert _run(conn, "SELECT getvariable('kept')") == [(5,)]
    conn.close()


def test_remote_query_longer_than_the_idle_time_keeps_its_session(server_only_node):
    conn = _connect(server_only_node)
    _run(conn, "SET VARIABLE kept = 5")
    started = time.time()
    n = 2_000_000_000
    while time.time() - started < 7:
        _run(conn, f"SELECT count(*) FROM range({n}) t(i) WHERE i % 7 = 3")
    assert _run(conn, "SELECT getvariable('kept')") == [(5,)]
    conn.close()


def test_an_expired_remote_session_ends_the_connection(server_only_node):
    conn = _connect(server_only_node)
    _run(conn, "SET VARIABLE kept = 5")
    # Suspended, the server node cannot tell the data node its client is there.
    pid = server_only_node._process.pid
    os.kill(pid, signal.SIGSTOP)
    time.sleep(8)
    os.kill(pid, signal.SIGCONT)
    with pytest.raises(psycopg2.Error, match="session expired"):
        _run(conn, "SELECT getvariable('kept')")
    with pytest.raises(psycopg2.Error):
        _run(conn, "SELECT 1")
    conn.close()
    assert _once(server_only_node, "SELECT getvariable('kept')") == [(None,)]


def test_cache_survives_pgwire_password_change(pool_node):
    """A reconnect sees the shared cache and a clean session under the new password."""
    node = pool_node()
    _once(node, "ATTACH ':memory:' AS d2e_cache")
    _once(node, "CREATE TABLE d2e_cache.main.person AS SELECT 10 AS person_id")
    _once(node, "CREATE TEMP TABLE private_result AS SELECT 11 AS person_id")
    node.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
    node.execute(f"SELECT trex_pgwire_start('127.0.0.1', {node.pgwire_port}, 'rotated', '')")
    assert _once(node, "SELECT person_id FROM d2e_cache.main.person", password="rotated") == [(10,)]
    with pytest.raises(psycopg2.OperationalError):
        _connect(node, password="test")
    assert _once(node, "SELECT count(*) FROM duckdb_tables() WHERE table_name='private_result'",
                 password="rotated") == [(0,)]
