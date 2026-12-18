"""HANA query pushdown through the trex_pool hook (TREX_HANA_PUSHDOWN).

Statements reach the pool's session path through pgwire, the way clients send them. A node started with
TREX_HANA_PUSHDOWN=strict fails any read it cannot push down, so a passing strict query ran on HANA.

Start HANA before running:  make hana-up
"""

import os
import socket

import psycopg2
import pytest

HANA_TEST_URL = os.environ.get(
    "HANA_TEST_URL",
    "hdbsqls://SYSTEM:Toor1234@localhost:39041/HDB?insecure_omit_server_certificate_check",
)

SCHEMA = "TREX_TEST_PUSHDOWN_T7"


def _hana_reachable(host="localhost", port=39041, timeout=2):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


pytestmark = pytest.mark.skipif(not _hana_reachable(), reason="HANA not reachable on localhost:39041")


def _hana_exec(node, sql, ignore_errors=False):
    escaped = sql.replace("'", "''")
    try:
        node.execute(f"SELECT trex_hana_execute('{HANA_TEST_URL}', '{escaped}')")
    except RuntimeError:
        if not ignore_errors:
            raise


def _seed(node):
    _hana_exec(node, f"DROP SCHEMA {SCHEMA} CASCADE", ignore_errors=True)
    _hana_exec(node, f"CREATE SCHEMA {SCHEMA}")
    _hana_exec(node, f"CREATE TABLE {SCHEMA}.T (ID INT, NAME NVARCHAR(20), AMOUNT DECIMAL(10,2), D DATE)")
    for row in [
        "1, 'a', 1.50, '2024-01-01'",
        "2, 'b', 2.25, '2024-02-01'",
        "3, 'a', NULL, NULL",
        "4, NULL, 10.00, '2024-03-01'",
    ]:
        _hana_exec(node, f"INSERT INTO {SCHEMA}.T VALUES ({row})")


def _node(node_factory, monkeypatch, mode):
    """A node with pool, hana and pgwire whose pool runs with TREX_HANA_PUSHDOWN=mode."""
    monkeypatch.setenv("TREX_HANA_PUSHDOWN", mode)
    node = node_factory(load_hana=True, load_db=False, load_pgwire=True)
    try:
        node.execute("ATTACH 'hdbsql://probe:probe@127.0.0.1:1/HDB' AS hana_probe (TYPE hana)")
    except RuntimeError as e:
        if "HANA" not in str(e):
            pytest.skip("engine has no storage extension API (ATTACH ... TYPE hana)")
    else:
        node.execute("DETACH hana_probe")
    node.execute(f"SELECT trex_pgwire_start('127.0.0.1', {node.pgwire_port}, 'test', '')")
    return node


def _attach(*nodes):
    # After seeding, so the catalog lists the seeded table.
    for node in nodes:
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana)")


def _close(*nodes):
    for node in nodes:
        node.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
    _hana_exec(nodes[0], f"DROP SCHEMA {SCHEMA} CASCADE", ignore_errors=True)


def _stats(node):
    cols = ["pushed", "declined", "fell_back", "failed", "mode", "rewriter_loaded"]
    return dict(zip(cols, node.execute("SELECT * FROM trex_hana_pushdown_stats()")[0]))


def _query(node, sql):
    """Run sql over pgwire (the pool's session path): column names, wire types and rows."""
    conn = psycopg2.connect(host="127.0.0.1", port=node.pgwire_port, user="any", password="test", dbname="memory")
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(sql)
            described = [(c.name, c.type_code) for c in cur.description]
            return described, cur.fetchall()
    finally:
        conn.close()


QUERIES = [
    f'SELECT ID, NAME, AMOUNT, D FROM h.{SCHEMA}."T" ORDER BY ID',
    f'SELECT count(*), sum(ID), max(AMOUNT) FROM h.{SCHEMA}."T"',
    f'SELECT NAME, count(*) AS n FROM h.{SCHEMA}."T" WHERE ID > 1 GROUP BY NAME ORDER BY NAME',
    f'SELECT ID FROM h.{SCHEMA}."T" WHERE 1 = 0',
]


def test_hook_keeps_duckdb_results_when_on(node_factory, monkeypatch):
    """With TREX_HANA_PUSHDOWN=on every read returns what the DuckDB path returns, rewriter or not."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, "on")
    try:
        _seed(off)
        _attach(off, on)
        before = _stats(on)
        assert before["mode"] == "on"
        expected = {sql: _query(off, sql) for sql in QUERIES}
        # A read without HANA tables is offered too, and declined.
        assert _query(on, "SELECT 42 AS x")[1] == [(42,)]
        for sql in QUERIES:
            assert _query(on, sql) == expected[sql], sql
        after = _stats(on)
        offered = sum(after[k] - before[k] for k in ("pushed", "declined", "fell_back", "failed"))
        assert offered >= len(QUERIES) + 1
        assert after["declined"] > before["declined"]
        if not after["rewriter_loaded"]:
            assert after["pushed"] == before["pushed"]
        # The off node never offers a statement.
        assert _stats(off)["mode"] == "off"
        assert sum(_stats(off)[k] for k in ("pushed", "declined", "fell_back", "failed")) == 0
    finally:
        _close(off, on)


def test_output_schema_matches_duckdb(node_factory, monkeypatch):
    """The same query under off and strict: identical column names, types and rows."""
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    try:
        if not _stats(strict)["rewriter_loaded"]:
            pytest.skip("hana_scan does not export trex_hana_pushdown_rewrite (Task 6)")
        _seed(off)
        _attach(off, strict)
        for sql in QUERIES:
            before = _stats(strict)["pushed"]
            pushed = _query(strict, sql)
            assert _stats(strict)["pushed"] == before + 1, sql
            assert pushed == _query(off, sql), sql
        # The pushed names are DuckDB's own (e.g. count_star()), as DESCRIBE reports them.
        names = [row[0] for row in off.execute(f"DESCRIBE {QUERIES[1]}")]
        assert [name for name, _ in _query(strict, QUERIES[1])[0]] == names
    finally:
        _close(off, strict)


@pytest.mark.parametrize("mode", ["off", "on", "off", "on", "off", "on"])
def test_diag_fresh_node_first_query(node_factory, monkeypatch, mode):
    """TEMPORARY diagnostic: does a fresh node's first pgwire query survive, per mode?"""
    node = _node(node_factory, monkeypatch, mode)
    try:
        _stats(node)
        assert _query(node, "SELECT 42 AS x")[1] == [(42,)]
        assert _query(node, "SELECT 43 AS x")[1] == [(43,)]
    finally:
        node.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
