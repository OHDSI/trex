"""pg_trex integration tests.

Connects to a pg_trex PostgreSQL container (port 45432) and verifies that the
embedded trexsql engine works correctly through the PostgreSQL interface.
"""

import time

import psycopg2
import pytest


# Per-test timeout (seconds) to prevent indefinite hangs in CI.
QUERY_TIMEOUT = 60


def _pg_trex_reachable():
    """Check if the pg_trex container is reachable."""
    try:
        conn = psycopg2.connect(
            host="127.0.0.1", port=45432, user="postgres", dbname="postgres"
        )
        conn.close()
        return True
    except Exception:
        return False


pytestmark = pytest.mark.skipif(
    not _pg_trex_reachable(),
    reason="pg_trex container not running on port 45432",
)


@pytest.fixture(scope="module")
def pg_conn():
    """Module-scoped psycopg2 connection to the pg_trex container."""
    conn = psycopg2.connect(
        host="127.0.0.1", port=45432, user="postgres", dbname="postgres",
        options=f"-c statement_timeout={QUERY_TIMEOUT * 1000}",
    )
    conn.autocommit = True
    yield conn
    conn.close()


def _wait_for_worker(conn, timeout=30):
    """Poll pg_trex_status() until state=running or timeout."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        cur = conn.cursor()
        cur.execute("SELECT state FROM pg_trex_status()")
        row = cur.fetchone()
        cur.close()
        if row and row[0] == "running":
            return
        time.sleep(1)
    raise TimeoutError(f"pg_trex worker did not reach 'running' within {timeout}s")


def test_pg_trex_extension_installed(pg_conn):
    """Verify pg_trex is listed in pg_extension."""
    cur = pg_conn.cursor()
    cur.execute("SELECT extname FROM pg_extension WHERE extname = 'pg_trex'")
    row = cur.fetchone()
    cur.close()
    assert row is not None, "pg_trex extension not found in pg_extension"
    assert row[0] == "pg_trex"


def test_pg_trex_functions_need_a_grant(pg_conn):
    """Only superusers and roles with EXECUTE may call the functions."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("CREATE ROLE pg_trex_reader")
    try:
        cur.execute("SET ROLE pg_trex_reader")
        for call in (
            "pg_trex_query('SELECT 1')",
            "pg_trex_distributed_query('SELECT 1')",
            "pg_trex_status()",
        ):
            with pytest.raises(psycopg2.errors.InsufficientPrivilege):
                cur.execute(f"SELECT * FROM {call}")

        cur.execute("RESET ROLE")
        cur.execute("GRANT EXECUTE ON FUNCTION pg_trex_query(text) TO pg_trex_reader")
        cur.execute("SET ROLE pg_trex_reader")
        cur.execute("SELECT result FROM pg_trex_query('SELECT 42')")
        assert cur.fetchone()[0] == "42"
    finally:
        cur.execute("RESET ROLE")
        cur.execute("DROP OWNED BY pg_trex_reader")
        cur.execute("DROP ROLE pg_trex_reader")
        cur.close()


def test_pg_trex_status(pg_conn):
    """Verify pg_trex_status() returns state=running."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT state FROM pg_trex_status()")
    row = cur.fetchone()
    cur.close()
    assert row is not None
    assert row[0] == "running"


def test_pg_trex_query_select_literal(pg_conn):
    """pg_trex_query('SELECT 42') returns '42'."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_query('SELECT 42 AS val')")
    row = cur.fetchone()
    cur.close()
    assert row is not None
    assert "42" in row[0]


def test_pg_trex_query_create_and_select(pg_conn):
    """DDL + query via pg_trex_query."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_query('CREATE TABLE test_t (id INTEGER, name VARCHAR)')")
    cur.fetchall()
    cur.execute("SELECT result FROM pg_trex_query('INSERT INTO test_t VALUES (1, ''hello''), (2, ''world'')')")
    cur.fetchall()
    cur.execute("SELECT result FROM pg_trex_query('SELECT id, name FROM test_t ORDER BY id')")
    rows = cur.fetchall()
    cur.close()
    assert len(rows) == 2
    assert "1" in rows[0][0]
    assert "hello" in rows[0][0]
    assert "2" in rows[1][0]
    assert "world" in rows[1][0]


def test_pg_trex_query_multiple_columns(pg_conn):
    """Multi-column results are tab-separated."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_query('SELECT 1 AS a, 2 AS b, 3 AS c')")
    row = cur.fetchone()
    cur.close()
    assert row is not None
    parts = row[0].split("\t")
    assert len(parts) == 3
    assert parts[0].strip() == "1"
    assert parts[1].strip() == "2"
    assert parts[2].strip() == "3"


def test_pg_trex_query_error_handling(pg_conn):
    """Invalid SQL raises a psycopg2 error."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    with pytest.raises(psycopg2.Error):
        cur.execute("SELECT result FROM pg_trex_query('SELEC INVALID SYNTAX')")
        cur.fetchall()
    cur.close()


def test_pg_trex_distributed_query_select(pg_conn):
    """pg_trex_distributed_query works on a single-node cluster."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_distributed_query('SELECT 1 AS val')")
    row = cur.fetchone()
    cur.close()
    assert row is not None
    assert "1" in row[0]


def test_pg_trex_decimal_literal(pg_conn):
    """SELECT 1.5 must round-trip as a decimal value, not a debug string."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_query('SELECT 1.5 AS x')")
    row = cur.fetchone()
    cur.close()
    assert row is not None
    assert "1.5" in row[0]


def test_pg_trex_numeric_column_roundtrip(pg_conn):
    """CREATE TABLE with NUMERIC col, INSERT, SELECT — values render correctly."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute("SELECT result FROM pg_trex_query('CREATE TABLE pn (id BIGINT, n NUMERIC(10,2))')")
    cur.fetchall()
    cur.execute(
        "SELECT result FROM pg_trex_query('INSERT INTO pn VALUES (1, 3.14), (2, 0.05), (3, 9999.99)')"
    )
    cur.fetchall()
    cur.execute(
        "SELECT result FROM pg_trex_query('SELECT id, n FROM pn ORDER BY id')"
    )
    rows = cur.fetchall()
    cur.close()
    assert len(rows) == 3
    parts0 = rows[0][0].split("\t")
    assert parts0[0].strip() == "1"
    assert parts0[1].strip() == "3.14"
    parts1 = rows[1][0].split("\t")
    assert parts1[1].strip() == "0.05"
    parts2 = rows[2][0].split("\t")
    assert parts2[1].strip() == "9999.99"


def test_pg_trex_aggregate_decimal_cast(pg_conn):
    """ROUND(AVG(int)::numeric, 1) must render as a decimal, not a type debug string."""
    _wait_for_worker(pg_conn)
    cur = pg_conn.cursor()
    cur.execute(
        "SELECT result FROM pg_trex_query('SELECT ROUND(AVG(i)::numeric, 1) FROM range(100) t(i)')"
    )
    row = cur.fetchone()
    cur.close()
    assert row is not None
    s = row[0].strip()
    # Expect something like "49.5", definitely not a debug like "Decimal128(...)".
    assert "Decimal" not in s, f"got debug print: {s!r}"
    assert "." in s, f"expected decimal output, got {s!r}"
