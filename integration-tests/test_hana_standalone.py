"""HANA standalone integration tests.

Verifies that the hana extension can load, scan queries via hana_scan/hana_query,
and execute DDL via hana_execute against an SAP HANA Express instance.

Start HANA before running:  make hana-up
"""

import json
import os
import socket
import time
from urllib.parse import urlsplit

import pytest
import logging

logger = logging.getLogger(__name__)

# HANA Express requires TLS — use hdbsqls:// with insecure cert check skipped
HANA_TEST_URL = os.environ.get(
    "HANA_TEST_URL",
    "hdbsqls://SYSTEM:Toor1234@localhost:39041/HDB?insecure_omit_server_certificate_check",
)


def _hana_reachable(host="localhost", port=39041, timeout=2):
    """Return True if the HANA SQL port accepts TCP connections."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


pytestmark = pytest.mark.skipif(
    not _hana_reachable(), reason="HANA not reachable on localhost:39041"
)


def test_hana_load(node_factory):
    """Extension loads and basic trexsql SQL works."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute("SELECT 1")
    assert result == [(1,)]


def test_hana_scan_basic(node_factory):
    """trex_hana_scan() returns data from a simple HANA query."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan('SELECT 1 AS a FROM DUMMY', '{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    assert result[0][0] == 1


def test_hana_session_variable_survives_across_calls(node_factory):
    """A session variable set on a pinned session is visible to later statements."""
    node = node_factory(load_hana=True, load_db=False)
    session_id = "778899"
    # Quotes are doubled once for the DuckDB literal carrying the HANA statement:
    # HANA receives SET 'APPLICATION' = 'WIZARD_test'.
    node.execute(
        f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
        f"'SET ''APPLICATION'' = ''WIZARD_test''', '{session_id}')"
    )
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT SESSION_CONTEXT(''APPLICATION'') AS application FROM DUMMY', "
        f"'{HANA_TEST_URL}', session_id = '{session_id}')"
    )
    node.execute(f"SELECT trex_hana_evict_session('{session_id}')")
    assert result == [("WIZARD_test",)]


def test_hana_session_variable_absent_without_session(node_factory):
    """Without a session id each call is a fresh connection, so the SET is lost."""
    node = node_factory(load_hana=True, load_db=False)
    node.execute(
        f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
        f"'SET ''APPLICATION'' = ''WIZARD_unpinned''')"
    )
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT SESSION_CONTEXT(''APPLICATION'') AS application FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert result != [("WIZARD_unpinned",)]


def test_hana_query_alias(node_factory):
    """trex_hana_query() is an alias for trex_hana_scan() and returns the same result."""
    node = node_factory(load_hana=True, load_db=False)
    scan_result = node.execute(
        f"SELECT * FROM trex_hana_scan('SELECT 1 AS a FROM DUMMY', '{HANA_TEST_URL}')"
    )
    query_result = node.execute(
        f"SELECT * FROM trex_hana_query('SELECT 1 AS a FROM DUMMY', '{HANA_TEST_URL}')"
    )
    assert scan_result == query_result


def test_hana_scan_system_table(node_factory):
    """trex_hana_scan() can query HANA system tables."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT SCHEMA_NAME FROM SYS.TABLES WHERE TABLE_NAME = ''DUMMY''', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) >= 1
    schemas = [row[0] for row in result]
    assert "SYS" in schemas


def test_hana_execute_ddl(node_factory):
    """trex_hana_execute() can run DDL (CREATE/DROP TABLE)."""
    node = node_factory(load_hana=True, load_db=False)
    table_name = f"TREX_TEST_{int(time.time())}"
    try:
        node.execute(
            f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
            f"'CREATE TABLE {table_name} (ID INTEGER, NAME NVARCHAR(100))')"
        )
        result = node.execute(
            f"SELECT * FROM trex_hana_scan("
            f"'SELECT TABLE_NAME FROM SYS.TABLES WHERE TABLE_NAME = ''{table_name}''', "
            f"'{HANA_TEST_URL}')"
        )
        tables = [row[0] for row in result]
        assert table_name in tables
    finally:
        try:
            node.execute(
                f"SELECT trex_hana_execute('{HANA_TEST_URL}', 'DROP TABLE {table_name}')"
            )
        except Exception as e:
            logger.debug("ignoring %s: %s", type(e).__name__, e)


def test_hana_scan_multi_column(node_factory):
    """trex_hana_scan() returns all columns from a multi-column query."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT ''hello'' AS col_a, 123 AS col_b, ''world'' AS col_c FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    row = result[0]
    assert len(row) == 3, f"Expected 3 columns, got {len(row)}: {row}"
    assert row[0] == "hello"
    assert row[1] == 123
    assert row[2] == "world"


def test_hana_scan_now_multi_column(node_factory):
    """Regression: queries with NOW() must return all columns, not just the first."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT ''Alice'' AS name, 42 AS age, NOW() AS ts FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    row = result[0]
    assert len(row) == 3, f"Expected 3 columns (name, age, ts), got {len(row)}: {row}"
    assert row[0] == "Alice"
    assert row[1] == 42
    # ts (column 2) should be a non-empty timestamp string
    assert row[2] is not None and str(row[2]) != ""


def test_hana_scan_current_timestamp_multi_column(node_factory):
    """Regression: CURRENT_TIMESTAMP in query must not collapse columns."""
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT 1 AS a, CURRENT_TIMESTAMP AS b, ''x'' AS c FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    row = result[0]
    assert len(row) == 3, f"Expected 3 columns, got {len(row)}: {row}"
    assert row[0] == 1
    assert row[2] == "x"


def test_hana_execute_multi_statement(node_factory):
    """trex_hana_execute() handles multiple semicolon-separated statements."""
    node = node_factory(load_hana=True, load_db=False)
    table1 = f"TREX_MULTI1_{int(time.time())}"
    table2 = f"TREX_MULTI2_{int(time.time())}"
    try:
        result = node.execute(
            f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
            f"'CREATE TABLE {table1} (ID INT); CREATE TABLE {table2} (ID INT)')"
        )
        assert "2 statement" in result[0][0]
        check = node.execute(
            f"SELECT * FROM trex_hana_scan("
            f"'SELECT TABLE_NAME FROM SYS.TABLES "
            f"WHERE TABLE_NAME IN (''{table1}'', ''{table2}'')', "
            f"'{HANA_TEST_URL}')"
        )
        tables = [row[0] for row in check]
        assert table1 in tables
        assert table2 in tables
    finally:
        for t in [table1, table2]:
            try:
                node.execute(
                    f"SELECT trex_hana_execute('{HANA_TEST_URL}', 'DROP TABLE {t}')"
                )
            except Exception as e:
                logger.debug("ignoring %s: %s", type(e).__name__, e)


def test_hana_execute_error_propagation(node_factory):
    """trex_hana_execute() raises RuntimeError on invalid SQL, not a success string."""
    node = node_factory(load_hana=True, load_db=False)
    with pytest.raises(RuntimeError):
        node.execute(
            f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
            f"'DROP TABLE NONEXISTENT_TABLE_XYZ_12345')"
        )


def test_hana_scan_error_handling(node_factory):
    """trex_hana_scan() raises RuntimeError on invalid SQL."""
    node = node_factory(load_hana=True, load_db=False)
    with pytest.raises(RuntimeError):
        node.execute(
            f"SELECT * FROM trex_hana_scan('SELECT * FROM NONEXISTENT_TABLE_XYZ', "
            f"'{HANA_TEST_URL}')"
        )


# ---------------------------------------------------------------------------
# Type / edge-case regression tests
#
# Each guards a bug found in the 2026-06 scenario sweep against live HANA.
# ---------------------------------------------------------------------------


def test_hana_scan_binary_not_null(node_factory):
    """Regression: BLOB/VARBINARY columns return their bytes, not NULL.

    HdbValue::try_into is serde-based and deserialises Vec<u8> as a sequence,
    so binary used to silently come back NULL.
    """
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT octet_length(vb) FROM trex_hana_scan("
        f"'SELECT CAST(''ABC'' AS VARBINARY) AS vb FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    assert result[0][0] == 3, f"expected 3 bytes (not NULL), got {result[0]}"


def test_hana_scan_trailing_semicolon(node_factory):
    """Regression: a trailing ';' must not collapse the result to one column.

    The schema-detection wrap `SELECT * FROM (<query>) AS subquery LIMIT 1`
    is a syntax error when <query> ends in ';', which used to drop all but
    the first column.
    """
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT 1 AS a, 2 AS b, ''x'' AS c FROM DUMMY;', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    row = result[0]
    assert len(row) == 3, f"Expected 3 columns, got {len(row)}: {row}"
    assert row[0] == 1
    assert row[1] == 2
    assert row[2] == "x"


def test_hana_scan_duplicate_column_names(node_factory):
    """Regression: duplicate column names are de-duplicated, not a binder error.

    duckdb rejects duplicate result column names, which used to hard-fail any
    join projecting two same-named columns (common in CDM).
    """
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT 1 AS dup, 2 AS dup, 3 AS dup FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    row = result[0]
    assert len(row) == 3, f"Expected 3 columns, got {len(row)}: {row}"
    assert row[0] == 1
    assert row[1] == 2
    assert row[2] == 3


def test_hana_scan_decimal_is_numeric(node_factory):
    """Regression: DECIMAL columns arrive as a numeric type, not varchar.

    HANA delivers decimals via FIXED8/12/16 transport ids, which were
    unmapped and fell back to varchar; they now map to DOUBLE.
    """
    node = node_factory(load_hana=True, load_db=False)
    typ = node.execute(
        f"SELECT typeof(amt) FROM trex_hana_scan("
        f"'SELECT CAST(10.50 AS DECIMAL(10,2)) AS amt FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert typ[0][0] == "DOUBLE", f"expected numeric DOUBLE, got {typ[0]}"
    total = node.execute(
        f"SELECT sum(amt) FROM trex_hana_scan("
        f"'SELECT CAST(10.50 AS DECIMAL(10,2)) AS amt FROM DUMMY "
        f"UNION ALL SELECT CAST(20.25 AS DECIMAL(10,2)) AS amt FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert abs(total[0][0] - 30.75) < 1e-9, f"expected 30.75, got {total[0]}"


def test_hana_scan_timestamp_normalized(node_factory):
    """Regression: TIMESTAMP uses a space separator with trimmed fraction.

    HANA serialises `2024-01-15T12:34:56.7890000`; it is normalised to
    `2024-01-15 12:34:56.789` for clean downstream parsing.
    """
    node = node_factory(load_hana=True, load_db=False)
    result = node.execute(
        f"SELECT * FROM trex_hana_scan("
        f"'SELECT TIMESTAMP''2024-01-15 12:34:56.789'' AS ts FROM DUMMY', "
        f"'{HANA_TEST_URL}')"
    )
    assert len(result) == 1
    ts = result[0][0]
    assert ts == "2024-01-15 12:34:56.789", f"got {ts!r}"
    assert "T" not in ts


# ---------------------------------------------------------------------------
# hana_attach / hana_detach / hana_tables tests
#
# Uses a small dedicated test schema (TREX_TEST_ATTACH) with 1 table
# so that attach completes in < 1s.  This avoids the 30s subprocess
# timeout that would be needed for the 200-table SYS schema.
# ---------------------------------------------------------------------------

ATTACH_SCHEMA = "TREX_TEST_ATTACH"


def _ensure_test_schema(node):
    """Create the test schema + table in HANA (idempotent)."""
    try:
        node.execute(
            f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
            f"'CREATE SCHEMA {ATTACH_SCHEMA}')"
        )
    except RuntimeError as e:
        logger.debug("ignoring %s: %s", type(e).__name__, e)
    # Drop and recreate to ensure correct schema
    try:
        node.execute(
            f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
            f"'DROP TABLE {ATTACH_SCHEMA}.T1')"
        )
    except RuntimeError as e:
        logger.debug("ignoring %s: %s", type(e).__name__, e)
    node.execute(
        f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
        f"'CREATE TABLE {ATTACH_SCHEMA}.T1 (ID INT, NAME NVARCHAR(50))')"
    )
    node.execute(
        f"SELECT trex_hana_execute('{HANA_TEST_URL}', "
        f"'INSERT INTO {ATTACH_SCHEMA}.T1 VALUES (42, ''hello'')')"
    )


def _require_attach_type_hana(node):
    """Skip unless the engine has the storage extension API: upstream DuckDB wheels do not."""
    try:
        node.execute("ATTACH 'hdbsql://probe:probe@127.0.0.1:1/HDB' AS hana_probe (TYPE hana)")
    except RuntimeError as e:
        if "HANA" not in str(e):
            pytest.skip("engine has no storage extension API (ATTACH ... TYPE hana)")
        return
    node.execute("DETACH hana_probe")


def test_attach_type_hana(node_factory):
    """ATTACH ... (TYPE hana) exposes HANA schemas and tables as a catalog."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana)")
    result = node.execute(f'SELECT ID, NAME FROM h.{ATTACH_SCHEMA}."T1"')
    assert result == [(42, "hello")]
    # Projection and filters run over the bound columns.
    assert node.execute(f"SELECT count(*) FROM h.{ATTACH_SCHEMA}.t1 WHERE id = 42") == [(1,)]
    tables = node.execute(
        "SELECT table_name FROM duckdb_tables() "
        f"WHERE database_name = 'h' AND schema_name = '{ATTACH_SCHEMA}'"
    )
    assert ("T1",) in tables
    node.execute("DETACH h")


def test_attach_type_hana_default_schema(node_factory):
    """The SCHEMA option makes h.<table> and USE h resolve into that schema."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana, SCHEMA '{ATTACH_SCHEMA}')")
    assert node.execute('SELECT ID FROM h."T1"') == [(42,)]
    node.execute("DETACH h")


def test_attach_type_hana_schemas_limits_the_catalog(node_factory):
    """SCHEMAS lists only the named schemas; the others are neither listed nor resolvable."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana, SCHEMAS ' {ATTACH_SCHEMA} , NO_SUCH_SCHEMA')")
    schemas = node.execute("SELECT schema_name FROM duckdb_schemas() WHERE database_name = 'h'")
    assert schemas == [(ATTACH_SCHEMA,)]
    assert node.execute(f'SELECT ID FROM h.{ATTACH_SCHEMA}."T1"') == [(42,)]
    with pytest.raises(RuntimeError, match="does not exist"):
        node.execute('SELECT * FROM h.SYS."DUMMY"')
    node.execute("DETACH h")


def test_attach_type_hana_is_read_only(node_factory):
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana)")
    with pytest.raises(RuntimeError, match="read-only"):
        node.execute(f"CREATE TABLE h.{ATTACH_SCHEMA}.NEW_T (i INTEGER)")
    node.execute("DETACH h")


def test_attach_type_hana_rejects_unknown_option(node_factory):
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    with pytest.raises(RuntimeError, match="Unrecognized option"):
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana, FOO 1)")


# ---------------------------------------------------------------------------
# ATTACH ... (TYPE hana, WRITABLE true): INSERT and DELETE through the catalog
# ---------------------------------------------------------------------------

WRITE_SCHEMA = "TREX_TEST_WRITE"


def _hana_exec(node, sql, ignore_errors=False):
    """Run one HANA statement through trex_hana_execute."""
    escaped = sql.replace("'", "''")
    try:
        node.execute(f"SELECT trex_hana_execute('{HANA_TEST_URL}', '{escaped}')")
    except RuntimeError as e:
        if not ignore_errors:
            raise
        logger.debug("ignoring %s: %s", type(e).__name__, e)


def _create_write_table(node):
    _hana_exec(node, f"CREATE SCHEMA {WRITE_SCHEMA}", ignore_errors=True)
    _hana_exec(node, f"DROP TABLE {WRITE_SCHEMA}.W1", ignore_errors=True)
    _hana_exec(
        node,
        f"CREATE COLUMN TABLE {WRITE_SCHEMA}.W1 "
        "(ID INTEGER, NOTE NVARCHAR(50), AMOUNT DECIMAL(10,2), CREATED DATE)",
    )


def _drop_write_schema(node):
    _hana_exec(node, f"DROP SCHEMA {WRITE_SCHEMA} CASCADE", ignore_errors=True)


def _detach(node, name):
    try:
        node.execute(f"DETACH {name}")
    except RuntimeError as e:
        logger.debug("ignoring %s: %s", type(e).__name__, e)


def _require_attach_writable(node):
    """Skip unless the engine supports INSERT and DELETE on storage extension catalogs."""
    _require_attach_type_hana(node)
    try:
        node.execute(
            "ATTACH 'hdbsql://probe:probe@127.0.0.1:1/HDB' AS hana_probe (TYPE hana, WRITABLE true)"
        )
    except RuntimeError as e:
        if "needs an engine that supports INSERT and DELETE" in str(e):
            pytest.skip("engine has no storage extension write API")
        return
    node.execute("DETACH hana_probe")


def test_attach_writable_insert_and_delete(node_factory):
    """INSERT and DELETE against a catalog attached with WRITABLE true reach HANA."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_writable(node)
    try:
        _create_write_table(node)
        node.execute(
            f"ATTACH '{HANA_TEST_URL}' AS hw (TYPE hana, SCHEMA '{WRITE_SCHEMA}', WRITABLE true)"
        )

        assert node.execute(
            "INSERT INTO hw.W1 (ID, NOTE, AMOUNT, CREATED) "
            "VALUES (1, 'first', 1.5, '2024-01-15'), (2, NULL, 2.25, '2024-01-16')"
        ) == [(2,)]
        # AMOUNT and CREATED are omitted, so they are written as NULL.
        assert node.execute("INSERT INTO hw.W1 (ID, NOTE) VALUES (3, 'O''Brien')") == [(1,)]
        assert node.execute("SELECT ID, NOTE, AMOUNT, CREATED FROM hw.W1 ORDER BY ID") == [
            (1, "first", 1.5, "2024-01-15"),
            (2, None, 2.25, "2024-01-16"),
            (3, "O'Brien", None, None),
        ]

        # 5000 rows span several engine chunks, so the sink receives more than one batch.
        node.execute(
            "CREATE TEMP TABLE w_src AS SELECT "
            "(i + 100)::INTEGER AS id, "
            "'row ' || i AS note, "
            "(i % 100) / 4 AS amount, "
            "strftime(DATE '2024-01-01' + (i % 365)::INTEGER, '%Y-%m-%d') AS created "
            "FROM range(5000) t(i)"
        )
        assert node.execute("INSERT INTO hw.W1 SELECT * FROM w_src") == [(5000,)]
        assert node.execute(
            "SELECT ID, NOTE, AMOUNT, CREATED FROM hw.W1 WHERE ID >= 100 ORDER BY ID"
        ) == node.execute("SELECT id, note, amount, created FROM w_src ORDER BY id")

        assert node.execute("DELETE FROM hw.W1 WHERE ID = 2") == [(1,)]
        assert node.execute(
            "DELETE FROM hw.W1 WHERE ID IN (100, 101, 102, 103, 104, 99999)"
        ) == [(5,)]
        assert node.execute("SELECT count(*) FROM hw.W1") == [(4997,)]
        assert node.execute("SELECT ID FROM hw.W1 WHERE ID < 100 ORDER BY ID") == [(1,), (3,)]
        assert node.execute("DELETE FROM hw.W1") == [(4997,)]
        assert node.execute("SELECT count(*) FROM hw.W1") == [(0,)]
    finally:
        _detach(node, "hw")
        _drop_write_schema(node)


def test_attach_without_writable_rejects_insert_and_delete(node_factory):
    """Without WRITABLE true, INSERT and DELETE fail and HANA is left unchanged."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_writable(node)
    try:
        _create_write_table(node)
        _hana_exec(node, f"INSERT INTO {WRITE_SCHEMA}.W1 (ID) VALUES (1)")
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS hr (TYPE hana, SCHEMA '{WRITE_SCHEMA}')")
        read_only = (
            r"Cannot modify HANA database: it was attached read-only "
            r"\(ATTACH \.\.\. \(TYPE hana, WRITABLE true\) to allow INSERT and DELETE\)"
        )
        with pytest.raises(RuntimeError, match=read_only):
            node.execute("INSERT INTO hr.W1 (ID) VALUES (2)")
        with pytest.raises(RuntimeError, match=read_only):
            node.execute("DELETE FROM hr.W1 WHERE ID = 1")
        assert node.execute("SELECT ID FROM hr.W1") == [(1,)]
        _detach(node, "hr")

        with pytest.raises(RuntimeError, match="WRITABLE must be true or false"):
            node.execute(f"ATTACH '{HANA_TEST_URL}' AS hm (TYPE hana, WRITABLE 'maybe')")
    finally:
        _detach(node, "hr")
        _detach(node, "hm")
        _drop_write_schema(node)


def _hana_ids(node, quoted_table):
    """IDs of a HANA table read directly, bypassing the catalog."""
    query = f"SELECT ID FROM {WRITE_SCHEMA}.{quoted_table} ORDER BY ID".replace("'", "''")
    return node.execute(f"SELECT * FROM trex_hana_scan('{query}', '{HANA_TEST_URL}')")


def test_attach_writable_refuses_names_differing_only_by_case(node_factory):
    """INSERT and DELETE are refused when two HANA tables differ only by case."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_writable(node)
    try:
        _hana_exec(node, f"CREATE SCHEMA {WRITE_SCHEMA}", ignore_errors=True)
        for table, first_id in (('"cohort_x"', 1), ('"COHORT_X"', 2)):
            _hana_exec(node, f"DROP TABLE {WRITE_SCHEMA}.{table}", ignore_errors=True)
            _hana_exec(node, f"CREATE COLUMN TABLE {WRITE_SCHEMA}.{table} (ID INTEGER)")
            _hana_exec(node, f"INSERT INTO {WRITE_SCHEMA}.{table} (ID) VALUES ({first_id})")
        node.execute(
            f"ATTACH '{HANA_TEST_URL}' AS hw (TYPE hana, SCHEMA '{WRITE_SCHEMA}', WRITABLE true)"
        )

        ambiguous = (
            rf'"{WRITE_SCHEMA}"\."COHORT_X" and "{WRITE_SCHEMA}"\."cohort_x" differ only by case, '
            r"so the name is ambiguous and writes are refused"
        )
        for table in ('"cohort_x"', '"COHORT_X"'):
            with pytest.raises(RuntimeError, match=ambiguous):
                node.execute(f"DELETE FROM hw.{table}")
            with pytest.raises(RuntimeError, match=ambiguous):
                node.execute(f"DELETE FROM hw.{table} WHERE ID = 1")
            with pytest.raises(RuntimeError, match=ambiguous):
                node.execute(f"INSERT INTO hw.{table} (ID) VALUES (3)")

        assert _hana_ids(node, '"cohort_x"') == [(1,)]
        assert _hana_ids(node, '"COHORT_X"') == [(2,)]
    finally:
        _detach(node, "hw")
        _drop_write_schema(node)


def test_catalog_query_runs_on_hana_through_an_attached_catalog(node_factory):
    """trex_hana_catalog_query sends a HANA query verbatim to the system an attached catalog points to."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS Hq (TYPE hana)")
    try:
        # HANA-only syntax (DUMMY, TOP) proves the query is not rewritten.
        rows = node.execute(
            "SELECT * FROM trex_hana_catalog_query('hq', "
            f"'SELECT TOP 1 ID, NAME FROM \"{ATTACH_SCHEMA}\".\"T1\" WHERE NAME LIKE ''hel%'' ORDER BY ID')"
        )
        assert rows == [(42, "hello")]
        assert node.execute("SELECT * FROM trex_hana_catalog_query('HQ', 'SELECT 7 AS X FROM DUMMY')") == [(7,)]
        with pytest.raises(RuntimeError, match="single SELECT or WITH"):
            node.execute(f"SELECT * FROM trex_hana_catalog_query('hq', 'DELETE FROM \"{ATTACH_SCHEMA}\".\"T1\"')")
        with pytest.raises(RuntimeError, match="single SELECT or WITH"):
            node.execute("SELECT * FROM trex_hana_catalog_query('hq', 'SELECT 1 FROM DUMMY; SELECT 2 FROM DUMMY')")
        with pytest.raises(RuntimeError, match="No HANA database is attached as"):
            node.execute("SELECT * FROM trex_hana_catalog_query('not_attached', 'SELECT 1 FROM DUMMY')")
    finally:
        _detach(node, "Hq")


def test_scan_attached_reads_rows(node_factory):
    """trex_hana_scan_attached runs HANA SQL on an attached database, named by its alias, not by its URL."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    node.execute(f"ATTACH '{HANA_TEST_URL}' AS Ha5 (TYPE hana, SCHEMA '{ATTACH_SCHEMA}')")
    table = f'"{ATTACH_SCHEMA}"."T1"'
    try:
        assert node.execute(
            f"SELECT * FROM trex_hana_scan_attached('ha5', 'SELECT ID, NAME FROM {table}')"
        ) == [(42, "hello")]
        # Aliases match case-insensitively; HANA-only syntax proves the SQL is sent as written.
        assert node.execute(
            f"SELECT * FROM trex_hana_scan_attached('HA5', 'SELECT COUNT(*) AS N, MAX(ID) AS M FROM {table}')"
        ) == [(1, 42)]
        assert node.execute(
            "SELECT * FROM trex_hana_scan_attached('ha5', 'SELECT TOP 1 7 AS X FROM DUMMY', session_id = '5005')"
        ) == [(7,)]
        node.execute("SELECT trex_hana_evict_session('5005')")
        # Bind probes the columns without reading a row; an empty result still has them.
        empty = f"trex_hana_scan_attached('ha5', 'SELECT ID, NAME FROM {table} WHERE 1 = 0')"
        assert node.execute(f"SELECT * FROM {empty}") == []
        described = node.execute(f"DESCRIBE SELECT * FROM {empty}")
        assert [(row[0], row[1]) for row in described] == [("ID", "INTEGER"), ("NAME", "VARCHAR")]
        with pytest.raises(RuntimeError, match="single SELECT or WITH"):
            node.execute(f"SELECT * FROM trex_hana_scan_attached('ha5', 'DELETE FROM {table}')")
        with pytest.raises(RuntimeError, match="No HANA database is attached as") as error:
            node.execute("SELECT * FROM trex_hana_scan_attached('not_attached', 'SELECT 1 FROM DUMMY')")
        message = str(error.value)
        password = urlsplit(HANA_TEST_URL).password
        assert HANA_TEST_URL not in message and "hdbsql" not in message
        assert password and password not in message
        # A second ATTACH under a taken name runs the storage callback before the engine rejects the name; the
        # database already attached under it must stay reachable.
        with pytest.raises(RuntimeError, match="already exists"):
            node.execute(f"ATTACH '{HANA_TEST_URL}' AS ha5 (TYPE hana)")
        assert node.execute("SELECT * FROM trex_hana_scan_attached('ha5', 'SELECT 7 AS X FROM DUMMY')") == [(7,)]
    finally:
        _detach(node, "Ha5")


# ---------------------------------------------------------------------------
# Projection and filter pushdown for tables of an attached catalog
# ---------------------------------------------------------------------------

PUSHDOWN_SCHEMA = "TREX_TEST_PUSHDOWN"


def test_attach_pushes_filters_and_columns_to_hana(node_factory, monkeypatch):
    """Filters HANA can evaluate exactly run on HANA, so a filtered scan stays under HANA_MAX_ROWS."""
    # The table has 50 rows; a scan that streamed the whole table would exceed this cap.
    monkeypatch.setenv("HANA_MAX_ROWS", "5")
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _hana_exec(node, f"DROP SCHEMA {PUSHDOWN_SCHEMA} CASCADE", ignore_errors=True)
    _hana_exec(node, f"CREATE SCHEMA {PUSHDOWN_SCHEMA}")
    try:
        _hana_exec(
            node,
            f"CREATE COLUMN TABLE {PUSHDOWN_SCHEMA}.P1 "
            "(ID INTEGER, NAME NVARCHAR(20), AMOUNT DECIMAL(10,2), CREATED DATE)",
        )
        _hana_exec(
            node,
            f"INSERT INTO {PUSHDOWN_SCHEMA}.P1 "
            "SELECT GENERATED_PERIOD_START, 'n' || TO_VARCHAR(GENERATED_PERIOD_START), "
            "GENERATED_PERIOD_START * 0.5, ADD_DAYS(TO_DATE('2024-01-01'), GENERATED_PERIOD_START) "
            "FROM SERIES_GENERATE_INTEGER(1, 1, 51)",
        )
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS hp (TYPE hana, SCHEMA '{PUSHDOWN_SCHEMA}')")
        table = 'hp."P1"'
        assert node.execute(f"SELECT NAME FROM {table} WHERE ID IN (3, 7) ORDER BY ID") == [("n3",), ("n7",)]
        assert node.execute(f"SELECT ID FROM {table} WHERE ID > 10 AND ID <= 12 ORDER BY ID") == [(11,), (12,)]
        assert node.execute(f"SELECT ID FROM {table} WHERE ID BETWEEN 20 AND 22 ORDER BY ID") == [(20,), (21,), (22,)]
        assert node.execute(f"SELECT ID FROM {table} WHERE NAME = 'n5' OR ID = 6 ORDER BY ID") == [(5,), (6,)]
        assert node.execute(f"SELECT count(*) FROM {table} WHERE ID <= 4") == [(4,)]
        assert node.execute(
            f"SELECT ID, AMOUNT, CREATED FROM {table} WHERE ID = 9 AND NAME IS NOT NULL"
        ) == [(9, 4.5, "2024-01-10")]
        # A filter on a DATE column stays in the engine, which then reads every row.
        with pytest.raises(RuntimeError, match="HANA_MAX_ROWS"):
            node.execute(f"SELECT ID FROM {table} WHERE CREATED = '2024-01-10'")
    finally:
        _detach(node, "hp")
        _hana_exec(node, f"DROP SCHEMA {PUSHDOWN_SCHEMA} CASCADE", ignore_errors=True)


JOIN_FILTER_SCHEMA = "TREX_TEST_JOIN_FILTER"


def test_attach_pushes_join_keys_to_hana(node_factory, monkeypatch):
    """A join hands the keys of its build side to the HANA scan on its probe side, so HANA returns only the rows
    that can match: a scan that streamed the whole table would exceed HANA_MAX_ROWS."""
    monkeypatch.setenv("HANA_MAX_ROWS", "5")
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _hana_exec(node, f"DROP SCHEMA {JOIN_FILTER_SCHEMA} CASCADE", ignore_errors=True)
    _hana_exec(node, f"CREATE SCHEMA {JOIN_FILTER_SCHEMA}")
    try:
        _hana_exec(
            node,
            f"CREATE COLUMN TABLE {JOIN_FILTER_SCHEMA}.J1 (ID INTEGER, NAME NVARCHAR(20), CREATED DATE)",
        )
        _hana_exec(
            node,
            f"INSERT INTO {JOIN_FILTER_SCHEMA}.J1 "
            "SELECT GENERATED_PERIOD_START, 'n' || TO_VARCHAR(GENERATED_PERIOD_START), "
            "ADD_DAYS(TO_DATE('2024-01-01'), GENERATED_PERIOD_START) "
            "FROM SERIES_GENERATE_INTEGER(1, 1, 51)",
        )
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS hj (TYPE hana, SCHEMA '{JOIN_FILTER_SCHEMA}')")
        table = 'hj."J1"'
        # Keep the plan fixed without cardinality estimates: the HANA table probes a hash join built on the keys.
        node.execute("SET disabled_optimizers = 'join_order,build_side_probe_side'")
        # A few keys reach HANA as an IN list.
        assert node.execute(
            f"SELECT j.NAME FROM {table} j JOIN (VALUES (3), (7), (40)) k(id) ON j.ID = k.id ORDER BY j.ID"
        ) == [("n3",), ("n7",), ("n40",)]
        # Keys joined as a wider integer type still reach HANA.
        assert node.execute(
            f"SELECT j.ID FROM {table} j JOIN (VALUES (3::BIGINT), (9::BIGINT)) k(id) ON j.ID = k.id ORDER BY 1"
        ) == [(3,), (9,)]
        # More keys than the engine lists (dynamic_or_filter_threshold) reach HANA as their range: 60 keys, of which
        # ids 46 to 50 exist.
        assert node.execute(
            f"SELECT count(*) FROM {table} j JOIN range(46, 106) k(id) ON j.ID = k.id"
        ) == [(5,)]
        # A join on a DATE column, which the scan emits as text HANA would compare differently, stays in the engine,
        # which then reads every row.
        with pytest.raises(RuntimeError, match="HANA_MAX_ROWS"):
            node.execute(
                f"SELECT count(*) FROM {table} j JOIN (VALUES ('2024-01-10')) k(d) ON j.CREATED = k.d"
            )
    finally:
        _detach(node, "hj")
        _hana_exec(node, f"DROP SCHEMA {JOIN_FILTER_SCHEMA} CASCADE", ignore_errors=True)


# ---------------------------------------------------------------------------
# Row-count estimates for tables of an attached catalog (TREX_HANA_CARDINALITY)
# ---------------------------------------------------------------------------

CARDINALITY_SCHEMA = "TREX_TEST_CARDINALITY"
BIG_ROWS = 5000


def _create_cardinality_tables(node):
    """BIG (BIG_ID, BIG_K) with BIG_ROWS rows and SMALL (SMALL_ID, SMALL_K) with 3; column names tell the scans apart."""
    _hana_exec(node, f"DROP SCHEMA {CARDINALITY_SCHEMA} CASCADE", ignore_errors=True)
    _hana_exec(node, f"CREATE SCHEMA {CARDINALITY_SCHEMA}")
    _hana_exec(node, f"CREATE COLUMN TABLE {CARDINALITY_SCHEMA}.BIG (BIG_ID INTEGER, BIG_K INTEGER)")
    _hana_exec(
        node,
        f"INSERT INTO {CARDINALITY_SCHEMA}.BIG SELECT GENERATED_PERIOD_START, MOD(GENERATED_PERIOD_START, 10) "
        f"FROM SERIES_GENERATE_INTEGER(1, 1, {BIG_ROWS + 1})",
    )
    _hana_exec(node, f"CREATE COLUMN TABLE {CARDINALITY_SCHEMA}.SMALL (SMALL_ID INTEGER, SMALL_K INTEGER)")
    _hana_exec(node, f"INSERT INTO {CARDINALITY_SCHEMA}.SMALL SELECT GENERATED_PERIOD_START, GENERATED_PERIOD_START "
               "FROM SERIES_GENERATE_INTEGER(1, 1, 4)")


def _explain_json(node, sql):
    """The physical plan of sql as EXPLAIN (FORMAT JSON) renders it: a list of operator nodes."""
    rows = node.execute(f"EXPLAIN (FORMAT JSON) {sql}")
    return json.loads(rows[0][1])


def _plan_nodes(nodes):
    for plan_node in nodes:
        yield plan_node
        yield from _plan_nodes(plan_node.get("children", []))


def _scan_estimates(plan):
    """{'BIG' | 'SMALL': estimated cardinality} of the HANA scans in plan, told apart by their projected columns."""
    estimates = {}
    for plan_node in _plan_nodes(plan):
        info = plan_node.get("extra_info", {})
        if "TREX_HANA_SCAN" not in json.dumps(plan_node.get("name", "")).upper() + json.dumps(info).upper():
            continue
        if plan_node.get("children"):
            continue
        projections = json.dumps(info.get("Projections", ""))
        table = "BIG" if "BIG_" in projections else "SMALL" if "SMALL_" in projections else None
        if table and "Estimated Cardinality" in info:
            estimates[table] = int(str(info["Estimated Cardinality"]).replace(",", ""))
    return estimates


def _hash_join_build_side(plan):
    """'BIG' or 'SMALL': the table whose scan feeds the build (right) side of the plan's one hash join."""
    joins = [n for n in _plan_nodes(plan) if n.get("name") == "HASH_JOIN"]
    assert len(joins) == 1, f"expected one hash join: {json.dumps(plan)}"
    build = json.dumps(joins[0]["children"][1])
    assert ("BIG_" in build) != ("SMALL_" in build), f"build side reads both or neither table: {build}"
    return "BIG" if "BIG_" in build else "SMALL"


def test_attach_estimates_row_counts_and_builds_joins_on_the_small_side(node_factory, monkeypatch):
    """Scans of attached tables carry HANA's row counts, so a join builds its hash table on the small table."""
    monkeypatch.delenv("TREX_HANA_CARDINALITY", raising=False)
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _create_cardinality_tables(node)
    try:
        counts = node.execute(
            "SELECT * FROM trex_hana_scan('SELECT TABLE_NAME, RECORD_COUNT FROM SYS.M_TABLES "
            f"WHERE SCHEMA_NAME = ''{CARDINALITY_SCHEMA}'' ORDER BY TABLE_NAME', '{HANA_TEST_URL}')"
        )
        assert counts == [("BIG", BIG_ROWS), ("SMALL", 3)]
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS hc (TYPE hana, SCHEMA '{CARDINALITY_SCHEMA}')")
        for sql in (
            'SELECT count(*) FROM hc."BIG" b JOIN hc."SMALL" s ON b.BIG_K = s.SMALL_K',
            'SELECT count(*) FROM hc."SMALL" s JOIN hc."BIG" b ON b.BIG_K = s.SMALL_K',
        ):
            plan = _explain_json(node, sql)
            assert _scan_estimates(plan) == {"BIG": BIG_ROWS, "SMALL": 3}, json.dumps(plan)
            assert _hash_join_build_side(plan) == "SMALL", json.dumps(plan)
            assert node.execute(sql) == [(1500,)]
    finally:
        _detach(node, "hc")
        _hana_exec(node, f"DROP SCHEMA {CARDINALITY_SCHEMA} CASCADE", ignore_errors=True)


def test_attach_without_row_count_estimates(node_factory, monkeypatch):
    """TREX_HANA_CARDINALITY=off: no scan of an attached table is estimated at its row count."""
    monkeypatch.setenv("TREX_HANA_CARDINALITY", "off")
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _create_cardinality_tables(node)
    try:
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS hc (TYPE hana, SCHEMA '{CARDINALITY_SCHEMA}')")
        sql = 'SELECT count(*) FROM hc."BIG" b JOIN hc."SMALL" s ON b.BIG_K = s.SMALL_K'
        estimates = _scan_estimates(_explain_json(node, sql))
        assert estimates.get("BIG") != BIG_ROWS
        assert estimates.get("SMALL") != 3
        assert node.execute(sql) == [(1500,)]
    finally:
        _detach(node, "hc")
        _hana_exec(node, f"DROP SCHEMA {CARDINALITY_SCHEMA} CASCADE", ignore_errors=True)


# ---------------------------------------------------------------------------
# ATTACH ... (TYPE hana, SECRET ...): no password in the catalog's introspection
# ---------------------------------------------------------------------------


def test_attach_with_secret_keeps_the_password_out_of_introspection(node_factory):
    """With SECRET, duckdb_databases() (and the other introspection functions) never show the password."""
    node = node_factory(load_hana=True, load_db=False)
    _require_attach_type_hana(node)
    _ensure_test_schema(node)
    password = urlsplit(HANA_TEST_URL).password
    assert password
    path = HANA_TEST_URL.replace(f":{password}@", "@", 1)
    escaped_url = HANA_TEST_URL.replace("'", "''")
    assert node.execute(
        f"SELECT * FROM trex_hana_create_secret('hs_secret', url = '{escaped_url}')"
    ) == [("hs_secret",)]
    node.execute(f"ATTACH '{path}' AS hs (TYPE hana, SECRET 'HS_SECRET', SCHEMA '{ATTACH_SCHEMA}')")
    try:
        assert node.execute('SELECT ID, NAME FROM hs."T1"') == [(42, "hello")]
        assert node.execute(
            f"SELECT * FROM trex_hana_scan_attached('hs', 'SELECT ID FROM \"{ATTACH_SCHEMA}\".\"T1\"')"
        ) == [(42,)]
        # CAST(COLUMNS(*) AS VARCHAR): the introspection functions have MAP and
        # LIST columns (duckdb_databases().options, among them) that the test
        # client cannot convert, and the text of every column is what has to be
        # free of the password.
        databases = node.execute(
            "SELECT CAST(COLUMNS(*) AS VARCHAR) FROM duckdb_databases() WHERE database_name = 'hs'"
        )
        assert len(databases) == 1
        for sql in (
            "SELECT CAST(COLUMNS(*) AS VARCHAR) FROM duckdb_databases()",
            "SELECT CAST(COLUMNS(*) AS VARCHAR) FROM duckdb_settings()",
            "SELECT CAST(COLUMNS(*) AS VARCHAR) FROM duckdb_secrets()",
            'EXPLAIN SELECT ID FROM hs."T1"',
        ):
            assert password not in repr(node.execute(sql)), sql
        # A secret only connects to the system it was created for.
        with pytest.raises(RuntimeError, match="must name the secret's URL without its password") as error:
            node.execute("ATTACH 'hdbsql://SYSTEM@127.0.0.1:1/HDB' AS hx (TYPE hana, SECRET 'hs_secret')")
        assert password not in str(error.value)
        with pytest.raises(RuntimeError, match='No HANA secret named "no_such_secret"'):
            node.execute(f"ATTACH '{path}' AS hx (TYPE hana, SECRET 'no_such_secret')")
    finally:
        _detach(node, "hs")
