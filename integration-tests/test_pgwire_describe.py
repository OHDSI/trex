"""Extended query protocol: what Describe announces and what Execute returns."""

import datetime
import decimal

import psycopg
import pytest
from psycopg import pq

TEXT, BINARY = 0, 1


def _start(node_factory, monkeypatch, init=()):
    monkeypatch.setenv("TREX_POOL_SIZE", "2")
    node = node_factory(load_pgwire=True)
    for sql in init:
        node.execute(sql)
    node.execute(f"SELECT trex_pgwire_start('127.0.0.1', {node.pgwire_port}, 'test', '')")
    return node


@pytest.fixture
def node(node_factory, monkeypatch):
    return _start(node_factory, monkeypatch, ["ATTACH ':memory:' AS other"])


def _connect(node, **kwargs):
    return psycopg.connect(
        host="127.0.0.1",
        port=node.pgwire_port,
        user="any",
        password="test",
        dbname="any",
        connect_timeout=15,
        **{"autocommit": True, **kwargs},
    )


@pytest.fixture
def conn(node):
    with _connect(node) as c:
        yield c


def _describe(conn, sql, declared=None):
    """(parameter type OIDs, [(column name, type OID)]) of `sql`, without running it."""
    pg = conn.pgconn
    result = pg.prepare(b"", sql.encode(), declared)
    assert result.status == pq.ExecStatus.COMMAND_OK, result.error_message
    result = pg.describe_prepared(b"")
    if result.status == pq.ExecStatus.FATAL_ERROR:
        raise AssertionError(result.error_message.decode())
    return (
        [result.param_type(i) for i in range(result.nparams)],
        [(result.fname(i).decode(), result.ftype(i)) for i in range(result.nfields)],
    )


def _oid(name):
    return psycopg.adapters.types[name].oid


def test_parameter_and_column_types(conn):
    conn.execute("CREATE TABLE t (i INTEGER, s VARCHAR, n DECIMAL(10,2), d DATE, tz TIMESTAMPTZ, u UUID)")
    columns = [("i", "int4"), ("s", "text"), ("n", "numeric"), ("d", "date"), ("tz", "timestamptz"), ("u", "text")]
    columns = [(name, _oid(ty)) for name, ty in columns]
    params = lambda *names: [_oid(n) for n in names]

    assert _describe(conn, "SELECT * FROM t WHERE i = $1 AND d > $2 LIMIT $3") == (params("int4", "date", "int8"), columns)
    assert _describe(conn, "SELECT $1::int AS a, $2 AS b") == (params("int4", "text"), [("a", 23), ("b", 25)])
    assert _describe(conn, "SELECT $1 AS a", [_oid("int8")]) == (params("int8"), [("a", 20)])
    assert _describe(conn, "INSERT INTO t VALUES ($1, $2, $3, $4, $5, $6)") == (
        params("int4", "text", "numeric", "date", "timestamptz", "uuid"),
        [],
    )
    assert _describe(conn, "INSERT INTO t (i) VALUES ($1) RETURNING i AS id, n") == (
        params("int4"),
        [("id", 23), ("n", 1700)],
    )
    assert _describe(conn, "UPDATE t SET s = $1 WHERE i = $2") == (params("text", "int4"), [])
    assert _describe(conn, "DELETE FROM t WHERE i = $1 RETURNING *") == (params("int4"), columns)
    for sql in ("CREATE TABLE t2 (i INTEGER)", "BEGIN", "SET threads = 2", "USE other", "SET application_name = 'x'"):
        assert _describe(conn, sql) == ([], []), sql


def test_describe_runs_nothing(node, conn):
    conn.execute("CREATE TABLE t (i INTEGER)")
    conn.execute("CREATE SEQUENCE seq")
    _describe(conn, "INSERT INTO t VALUES (1)")
    _describe(conn, "INSERT INTO t VALUES (2) RETURNING i")
    _describe(conn, "SELECT nextval('seq')")
    _describe(conn, "CREATE TABLE later (i INTEGER)")
    _describe(conn, "DROP TABLE t")
    _describe(conn, "USE other")
    _describe(conn, f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
    with pytest.raises(AssertionError, match="multiple statements"):
        _describe(conn, "INSERT INTO t VALUES (3); SELECT 1")
    # Binding this function already runs its query.
    with pytest.raises(AssertionError, match="simple query protocol"):
        _describe(conn, "SELECT * FROM trex_db_query('SELECT 1')")
    assert conn.execute("SELECT count(*) FROM t").fetchall() == [(0,)]
    assert conn.execute("SELECT nextval('seq')").fetchall() == [(1,)]
    assert conn.execute("SELECT current_database() <> 'other'").fetchall() == [(True,)]
    assert conn.execute("SELECT count(*) FROM duckdb_tables() WHERE table_name = 'later'").fetchall() == [(0,)]


def test_describe_sees_the_state_of_the_session(node, conn):
    conn.execute("CREATE TABLE other.main.shared (o BIGINT)")
    conn.execute("CREATE TABLE shared (i INTEGER)")
    conn.execute("USE other")
    assert _describe(conn, "SELECT * FROM shared WHERE o = $1") == ([20], [("o", 20)])
    # Another client is not affected.
    with _connect(node) as second:
        assert _describe(second, "SELECT * FROM shared") == ([], [("i", 23)])

    conn.execute("CREATE TEMP TABLE shared (d DATE)")
    assert _describe(conn, "SELECT * FROM shared WHERE d = $1") == ([1082], [("d", 1082)])
    assert _describe(conn, "INSERT INTO shared VALUES ($1) RETURNING d") == ([1082], [("d", 1082)])
    conn.execute("CREATE TEMP MACRO twice(a) AS a * 2")
    assert _describe(conn, "SELECT twice(2) AS four") == ([], [("four", 23)])

    conn.execute("BEGIN")
    conn.execute("CREATE TABLE fresh (i INTEGER, n DECIMAL(4,1))")
    assert _describe(conn, "INSERT INTO fresh VALUES ($1, $2) RETURNING n") == ([23, 1700], [("n", 1700)])
    assert conn.execute("INSERT INTO other.main.fresh VALUES (%s, %s)", (1, 2.5)).rowcount == 1
    assert conn.execute("SELECT * FROM other.main.fresh").fetchall() == [(1, decimal.Decimal("2.5"))]
    conn.execute("ROLLBACK")
    with pytest.raises(AssertionError, match="fresh"):
        _describe(conn, "SELECT * FROM fresh")


VALUES = {
    "BOOLEAN": ("true", True),
    "TINYINT": ("-5", -5),
    "SMALLINT": ("-300", -300),
    "INTEGER": ("70000", 70000),
    "BIGINT": ("9007199254740993", 9007199254740993),
    "UTINYINT": ("200", 200),
    "USMALLINT": ("60000", 60000),
    "UINTEGER": ("4000000000", 4000000000),
    "UBIGINT": ("18446744073709551615", decimal.Decimal(18446744073709551615)),
    "HUGEINT": ("-170141183460469231731687303715884105", decimal.Decimal("-170141183460469231731687303715884105")),
    "FLOAT": ("1.5", 1.5),
    "DOUBLE": ("-2.25", -2.25),
    "DECIMAL(10,2)": ("-1234567.80", decimal.Decimal("-1234567.80")),
    "DECIMAL(38,10)": ("1234567890123456789012345678.0000000001", decimal.Decimal("1234567890123456789012345678.0000000001")),
    "VARCHAR": ("it's é", "it's é"),
    "BLOB": (r"\x00\xAB", b"\x00\xab"),
    "DATE": ("1999-12-31", datetime.date(1999, 12, 31)),
    "TIME": ("01:02:03.000004", datetime.time(1, 2, 3, 4)),
    "TIMESTAMP": ("1969-07-20 20:17:40.5", datetime.datetime(1969, 7, 20, 20, 17, 40, 500000)),
    "TIMESTAMPTZ": ("2020-01-02 03:04:05.6+00", datetime.datetime(2020, 1, 2, 3, 4, 5, 600000, datetime.timezone.utc)),
    "UUID": ("00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000a"),
    "INTEGER[]": ("[1, 2]", "[1, 2]"),
}


@pytest.mark.parametrize("prepare", [False, True])
@pytest.mark.parametrize("binary", [False, True])
def test_values_in_both_formats(conn, binary, prepare):
    for ty, (text, expected) in VALUES.items():
        literal = text.replace("'", "''")
        cur = conn.execute(
            f"SELECT '{literal}'::{ty} AS v, NULL::{ty} AS n WHERE %s = 1", (1,), binary=binary, prepare=prepare
        )
        assert cur.fetchall() == [(expected, None)], ty
        assert [d.name for d in cur.description] == ["v", "n"]


def test_announced_types_match_the_simple_protocol(conn):
    for ty in [*VALUES, "INTERVAL", "TIMETZ", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS", "BIT", "UHUGEINT",
               "ENUM('a')", "STRUCT(a INTEGER)", "MAP(INTEGER, INTEGER)", "INTEGER[2]", "BIGNUM", "GEOMETRY"]:
        sql = f"SELECT NULL::{ty} AS v"
        assert _describe(conn, sql)[1] == [("v", conn.pgconn.exec_(sql.encode()).ftype(0))], ty
    assert _describe(conn, "SELECT NULL AS v")[1] == [("v", 25)]


@pytest.mark.parametrize("fmt", ["%s", "%b", "%t"])
def test_parameters_in_both_formats(conn, fmt):
    conn.execute(
        "CREATE TABLE p (i INTEGER, b BIGINT, f DOUBLE, n DECIMAL(20,5), s VARCHAR, d DATE, "
        "ts TIMESTAMP, tz TIMESTAMPTZ, t TIME, bl BLOB, ok BOOLEAN, missing INTEGER)"
    )
    row = (
        7, 2**40, 1.25, decimal.Decimal("-12.50000"), "it's $1 -- é", datetime.date(2020, 2, 29),
        datetime.datetime(2020, 1, 2, 3, 4, 5, 6), datetime.datetime(2020, 1, 2, 3, 4, 5, 6, datetime.timezone.utc),
        datetime.time(23, 59, 59, 999999), b"\x00'\\\xff", True, None,
    )
    marks = ", ".join([fmt] * len(row))
    cur = conn.execute(f"INSERT INTO p VALUES ({marks})", row)
    assert (cur.statusmessage, cur.rowcount) == ("INSERT 0 1", 1)
    assert conn.execute(f"SELECT * FROM p WHERE i = {fmt} AND s = {fmt} AND d = {fmt}", (7, row[4], row[5])).fetchall() == [row]
    # Exact comparison, not rounded to the column's scale.
    assert conn.execute(f"SELECT count(*) FROM p WHERE n < {fmt}", (decimal.Decimal("-12.4999999"),)).fetchall() == [(1,)]


def test_command_tags_and_counts(conn):
    conn.execute("CREATE TABLE t (i INTEGER)")
    tag = lambda sql, *args: conn.execute(sql, args, prepare=True).statusmessage
    assert tag("INSERT INTO t SELECT * FROM range(5)") == "INSERT 0 5"
    assert tag("INSERT INTO t VALUES (%s) RETURNING i", 9) == "INSERT 0 1"
    assert tag("UPDATE t SET i = i + 1 WHERE i < %s", 3) == "UPDATE 3"
    assert tag("DELETE FROM t WHERE i = %s", 9) == "DELETE 1"
    assert tag("SELECT * FROM t") == "SELECT 5"
    assert tag("CREATE TABLE t2 (i INTEGER)") == "CREATE TABLE"
    assert conn.execute('SELECT count(*) AS "Count" FROM t', prepare=True).fetchall() == [(5,)]


def test_transactions(node):
    with _connect(node, autocommit=False) as c:
        c.execute("CREATE TABLE t (i INTEGER)")
        c.commit()
        for i in range(8):  # psycopg prepares a statement it has seen five times
            c.execute("INSERT INTO t VALUES (%s)", (i,))
        assert c.info.transaction_status == pq.TransactionStatus.INTRANS
        c.rollback()
        c.execute("INSERT INTO t VALUES (%s)", (100,))
        c.commit()
        assert c.execute("SELECT * FROM t").fetchall() == [(100,)]
        with pytest.raises(psycopg.Error, match="nope"):
            c.execute("SELECT * FROM nope WHERE i = %s", (1,))
        with pytest.raises(psycopg.errors.InFailedSqlTransaction):
            c.execute("INSERT INTO t VALUES (%s)", (1,))
        c.rollback()
        assert c.execute("SELECT * FROM t WHERE i > %s", (0,)).fetchall() == [(100,)]


def test_bad_requests_leave_the_connection_usable(conn):
    pg = conn.pgconn

    def error(result):
        assert result.status == pq.ExecStatus.FATAL_ERROR
        return result.error_field(pq.DiagnosticField.SQLSTATE).decode()

    assert error(pg.exec_params(b"SELECT $1::int, $2::int", [b"1"])) == "08P01"
    assert error(pg.exec_params(b"SELECT $1", [b"\x01"], [23], [BINARY])) == "22P03"
    assert error(pg.exec_params(b"SELECT $1", [b"\xff"])) == "22P03"
    assert error(pg.exec_params(b"SELECT FROM WHERE $1", [b"1"])) == "XX000"
    assert error(pg.exec_params(b"SELECT 1/$1::int, 'x'::int", [b"1"])) == "XX000"
    assert conn.execute("SELECT %s::int", (1,)).fetchall() == [(1,)]


def test_pipeline_and_batches(conn):
    conn.execute("CREATE TABLE t (i INTEGER, s VARCHAR)")
    with conn.cursor() as cur:
        cur.executemany("INSERT INTO t VALUES (%s, %s)", [(i, f"v{i}") for i in range(20)])
        assert cur.rowcount == 20
    with conn.pipeline():
        a = conn.execute("SELECT s FROM t WHERE i = %s", (3,))
        b = conn.execute("SELECT count(*) FROM t WHERE i > %s", (9,))
    assert (a.fetchall(), b.fetchall()) == ([("v3",)], [(10,)])


def test_long_result_is_described_once(conn):
    rows = conn.execute("SELECT i, i::VARCHAR FROM range(%s) t(i)", (5000,), binary=True).fetchall()
    assert rows[-1] == (4999, "4999") and len(rows) == 5000


def test_cached_omop_queries_match_across_protocols(node):
    """A fresh analytics session can describe and read data built by the cache job."""
    with _connect(node) as writer:
        writer.execute("CREATE SCHEMA other.cdm")
        writer.execute("CREATE TABLE other.cdm.person (person_id BIGINT, gender_concept_id INTEGER)")
        writer.execute("INSERT INTO other.cdm.person VALUES (1, 8507), (2, 8532), (3, 8532)")
        writer.execute("CREATE TEMP TABLE job_results AS SELECT 42 AS n")
    with _connect(node) as reader:
        query = ("SELECT gender_concept_id, count(*) AS n FROM other.cdm.person "
                 "WHERE person_id >= {} GROUP BY gender_concept_id ORDER BY gender_concept_id")
        expected = [(8507, 1), (8532, 2)]
        assert reader.execute(query.format(1)).fetchall() == expected
        assert _describe(reader, query.format("$1")) == ([20], [("gender_concept_id", 23), ("n", 20)])
        assert reader.execute(query.format("%s"), (1,), binary=True).fetchall() == expected
        assert reader.execute("SELECT count(*) FROM duckdb_tables() WHERE table_name = 'job_results'").fetchone() == (0,)
