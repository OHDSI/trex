"""HANA query pushdown through the trex_pool hook (TREX_HANA_PUSHDOWN).

Statements reach the pool's session path through pgwire, the way clients send them. A node started with
TREX_HANA_PUSHDOWN=strict fails any read it cannot push down, so a passing strict query ran on HANA.

The differential suite runs every query of hana_pushdown_queries.sql under off (the DuckDB path) and strict (pushed
down) over the tables of fixtures/hana_pushdown_seed.sql and compares them, and checks that statements the pool or
the rewriter declines still return the off result under on. A statement that names no table of an attached HANA
catalog is not a candidate: it runs unchanged and uncounted in every mode, strict included.

Start HANA before running:  make hana-up
"""

import ctypes
import multiprocessing as mp
import os
import queue
import re
import socket
import statistics
import tempfile
import time
from urllib.parse import unquote, urlsplit

import psycopg2
import pytest

from conftest import HANA_EXT, POOL_EXT, REPO_ROOT

HANA_TEST_URL = os.environ.get(
    "HANA_TEST_URL",
    "hdbsqls://SYSTEM:Toor1234@localhost:39041/HDB?insecure_omit_server_certificate_check",
)

HERE = os.path.dirname(os.path.abspath(__file__))
SEED_FILE = os.path.join(HERE, "fixtures", "hana_pushdown_seed.sql")
QUERIES_FILE = os.path.join(HERE, "hana_pushdown_queries.sql")

SCHEMA = "TREX_TEST_PD"
CDM_SCHEMA = "TREX_TEST_PD_CDM"
TWIN_SCHEMA = "TREX_TEST_PD_TWIN"
# The lower-case twin of TWIN_SCHEMA, quoted as HANA needs it.
TWIN_SCHEMA_LOWER = '"trex_test_pd_twin"'
LATE_SCHEMA = "TREX_TEST_PD_LATE"
LATE_SCHEMA_LOWER = '"trex_test_pd_late"'


def _hana_reachable(host="localhost", port=39041, timeout=2):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


pytestmark = pytest.mark.skipif(not _hana_reachable(), reason="HANA not reachable on localhost:39041")


def _secrets(url):
    """The forms in which url's credentials can show up in a message: the URL, percent-decoded or not, and its
    password, percent-decoded or not. Longest first, so a password inside the URL does not leave the rest."""
    found = {url, unquote(url)}
    try:
        password = urlsplit(url).password
    except ValueError:
        password = None
    if password:
        found |= {password, unquote(password)}
    return sorted((s for s in found if s), key=len, reverse=True)


def _redact(text, url=HANA_TEST_URL):
    """Keep the connection URL and its password out of test output."""
    text = str(text)
    for secret in _secrets(url):
        text = text.replace(secret, "<redacted>")
    return text


def _hana_exec(node, sql, ignore_errors=False):
    escaped = sql.replace("'", "''")
    try:
        node.execute(f"SELECT trex_hana_execute('{HANA_TEST_URL}', '{escaped}')")
    except RuntimeError as e:
        if not ignore_errors:
            raise RuntimeError(_redact(e)) from None


def _seed_statements():
    with open(SEED_FILE, encoding="utf-8") as f:
        lines = [line for line in f if not line.lstrip().startswith("--")]
    return [s.strip() for s in "".join(lines).split(";\n") if s.strip()]


def _load_queries():
    """(name, ordered, sql) for each query of hana_pushdown_queries.sql."""
    with open(QUERIES_FILE, encoding="utf-8") as f:
        text = f.read()
    pattern = re.compile(r"^-- name: (\S+)( ordered)?\n(.*?);\s*$", re.M | re.S)
    return [(m.group(1), bool(m.group(2)), m.group(3).strip()) for m in pattern.finditer(text)]


PUSHED_QUERIES = _load_queries()
CDM_JOIN_AGGREGATE = next(sql for name, _, sql in PUSHED_QUERIES if name == "cdm-join-aggregate")


def _drop_schemas(node, *schemas):
    for schema in schemas:
        _hana_exec(node, f"DROP SCHEMA {schema} CASCADE", ignore_errors=True)


def _seed(node):
    """Task 7's table T plus the seed file, in SCHEMA and CDM_SCHEMA."""
    _drop_schemas(node, SCHEMA, CDM_SCHEMA)
    _hana_exec(node, f"CREATE SCHEMA {SCHEMA}")
    _hana_exec(node, f"CREATE SCHEMA {CDM_SCHEMA}")
    _hana_exec(node, f"CREATE TABLE {SCHEMA}.T (ID INT, NAME NVARCHAR(20), AMOUNT DECIMAL(10,2), D DATE)")
    for row in [
        "1, 'a', 1.50, '2024-01-01'",
        "2, 'b', 2.25, '2024-02-01'",
        "3, 'a', NULL, NULL",
        "4, NULL, 10.00, '2024-03-01'",
    ]:
        _hana_exec(node, f"INSERT INTO {SCHEMA}.T VALUES ({row})")
    for statement in _seed_statements():
        _hana_exec(node, statement)


def _node(node_factory, monkeypatch, mode):
    """A node with pool, hana and pgwire whose pool runs with TREX_HANA_PUSHDOWN=mode (unset when mode is None)."""
    if mode is None:
        monkeypatch.delenv("TREX_HANA_PUSHDOWN", raising=False)
    else:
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
    # After seeding, so the catalog lists the seeded tables.
    for node in nodes:
        node.execute(f"ATTACH '{HANA_TEST_URL}' AS h (TYPE hana)")


def _close(*nodes, schemas=(SCHEMA, CDM_SCHEMA)):
    for node in nodes:
        node.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {node.pgwire_port})")
    _drop_schemas(nodes[0], *schemas)


STAT_COLUMNS = ["pushed", "declined", "fell_back", "failed", "mode", "rewriter_loaded"]
COUNTERS = ("pushed", "declined", "fell_back", "failed")
UNCOUNTED = {k: 0 for k in COUNTERS}


def _stats(node):
    return dict(zip(STAT_COLUMNS, node.execute("SELECT * FROM trex_hana_pushdown_stats()")[0]))


def _delta(before, after):
    return {k: after[k] - before[k] for k in COUNTERS}


def _report_stats(label, node):
    stats = _stats(node)
    print(f"{label} stats: " + ", ".join(f"{k} {stats[k]}" for k in COUNTERS))


def _connect(node):
    return psycopg2.connect(host="127.0.0.1", port=node.pgwire_port, user="any", password="test", dbname="memory")


def _fetch(cur, sql):
    cur.execute(sql)
    return [(c.name, c.type_code) for c in cur.description], cur.fetchall()


def _query(node, sql):
    """Run sql over pgwire (the pool's session path): column names, wire types and rows."""
    conn = _connect(node)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            return _fetch(cur, sql)
    finally:
        conn.close()


def _session(node, statements):
    """Run statements in order on one pgwire session (autocommit): the last one's result."""
    conn = _connect(node)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            for sql in statements[:-1]:
                cur.execute(sql)
            return _fetch(cur, statements[-1])
    finally:
        conn.close()


def _in_transaction(node, sql):
    """Run sql between BEGIN and COMMIT (psycopg2 sends BEGIN before the first statement)."""
    conn = _connect(node)
    try:
        conn.autocommit = False
        with conn.cursor() as cur:
            result = _fetch(cur, sql)
        conn.commit()
        return result
    finally:
        conn.close()


def _outcome(node, sql):
    """('rows', described, rows) or ('error', first line of the message) for sql over pgwire."""
    try:
        described, rows = _query(node, sql)
        return ("rows", described, rows)
    except psycopg2.Error as e:
        message = (e.pgerror or str(e)).strip()
        return ("error", _redact(message.splitlines()[0] if message else repr(e)))


def _failure(node, sql):
    """(SQLSTATE, message) of sql's error over pgwire, the message normalised: the ERROR: tag, the execution phase
    prefix and the engine's trailing [Context: …] are left out, and credentials redacted."""
    try:
        _query(node, sql)
    except psycopg2.Error as e:
        message = (e.pgerror or str(e)).strip().splitlines()[0] if (e.pgerror or str(e)).strip() else repr(e)
        message = re.sub(r"^ERROR:\s*", "", message)
        message = re.sub(r"^(query exec|prepare|execute): ", "", message)
        message = re.sub(r"\s*\[Context: [^\]]*\]\s*$", "", message)
        return e.pgcode, _redact(message)
    raise AssertionError(f"expected an error from {sql!r}")


def _comparable(result, ordered):
    described, rows = result
    return described, (rows if ordered else sorted(rows, key=repr))


QUERIES = [
    f'SELECT ID, NAME, AMOUNT, D FROM h.{SCHEMA}."T" ORDER BY ID',
    f'SELECT count(*), sum(ID), max(AMOUNT) FROM h.{SCHEMA}."T"',
    f'SELECT NAME, count(*) AS n FROM h.{SCHEMA}."T" WHERE ID > 1 GROUP BY NAME ORDER BY count(*), min(ID)',
    f'SELECT ID FROM h.{SCHEMA}."T" WHERE 1 = 0',
]


def test_hook_keeps_duckdb_results_when_on(node_factory, monkeypatch):
    """With TREX_HANA_PUSHDOWN unset (on by default) every read returns what the DuckDB path returns, rewriter or not."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, None)
    try:
        _seed(off)
        _attach(off, on)
        before = _stats(on)
        assert before["mode"] == "on"
        expected = {sql: _query(off, sql) for sql in QUERIES}
        # A read without HANA tables is not a candidate: not offered, not counted.
        assert _query(on, "SELECT 42 AS x")[1] == [(42,)]
        assert _delta(before, _stats(on)) == UNCOUNTED
        for sql in QUERIES:
            assert _query(on, sql) == expected[sql], sql
        after = _stats(on)
        offered = sum(after[k] - before[k] for k in COUNTERS)
        assert offered == len(QUERIES)
        if not after["rewriter_loaded"]:
            assert after["pushed"] == before["pushed"]
        # The off node never offers a statement.
        assert _stats(off)["mode"] == "off"
        assert sum(_stats(off)[k] for k in COUNTERS) == 0
        _report_stats("on", on)
    finally:
        _close(off, on)


def test_output_schema_matches_duckdb(node_factory, monkeypatch):
    """The same query under off and strict: identical column names, types and rows."""
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    try:
        # hana_scan exports trex_hana_pushdown_rewrite, so the pool must find it.
        assert _stats(strict)["rewriter_loaded"]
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
        _report_stats("strict", strict)
    finally:
        _close(off, strict)


def test_non_hana_statements_pass_uncounted_under_strict(node_factory, monkeypatch):
    """Statements that name no table of an attached HANA catalog run unchanged under strict and leave the stats as
    they were: a constant read, a DuckDB table, pgwire's session eviction (run when a connection closes)."""
    strict = _node(node_factory, monkeypatch, "strict")
    try:
        _seed(strict)
        _attach(strict)
        before = _stats(strict)
        assert _query(strict, "SELECT 1 AS x")[1] == [(1,)]
        assert _query(strict, "SELECT trex_hana_evict_session('999999') AS evicted")[1]
        # One-part names (a DuckDB table, FROM-first, a CTE) while neither the default database nor the search
        # path is HANA.
        create = "CREATE TEMP TABLE local_t AS SELECT 1 AS id"
        assert _session(strict, [create, "SELECT id FROM local_t"])[1] == [(1,)]
        assert _session(strict, [create, "FROM local_t"])[1] == [(1,)]
        assert _query(strict, "WITH x AS (SELECT 2 AS v) SELECT v FROM x")[1] == [(2,)]
        assert _delta(before, _stats(strict)) == UNCOUNTED
        # A pushed read on a connection of its own; closing it runs trex_hana_evict_session through the pool,
        # which used to be declined (and fail) under strict. Only the read is counted, however long we wait.
        pushed_sql = f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = 7 ORDER BY id NULLS LAST"
        assert _query(strict, pushed_sql)[1] == [(1, 7), (4, 7)]
        time.sleep(2)
        assert _delta(before, _stats(strict)) == {**UNCOUNTED, "pushed": 1}
        _report_stats("strict, non-HANA statements and one pushed read", strict)
    finally:
        _close(strict)


def test_pushed_queries_equal_duckdb(node_factory, monkeypatch):
    """Every query of hana_pushdown_queries.sql runs on HANA under strict and returns the off result."""
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    try:
        assert _stats(strict)["rewriter_loaded"]
        _seed(off)
        _attach(off, strict)
        not_pushed = []
        for name, ordered, sql in PUSHED_QUERIES:
            expected = _comparable(_query(off, sql), ordered)
            before = _stats(strict)
            outcome = _outcome(strict, sql)
            delta = _delta(before, _stats(strict))
            if outcome[0] == "error":
                # Collected, so one run names every query that did not push down.
                not_pushed.append(f"{name}: {outcome[1]} {delta}")
                continue
            assert delta["pushed"] == 1, (name, delta)
            assert _comparable(outcome[1:], ordered) == expected, name
            # DuckDB's own types (DECIMAL precision and scale, TIMESTAMP variants), beyond the wire OIDs.
            assert strict.execute(f"DESCRIBE {sql}") == off.execute(f"DESCRIBE {sql}"), name
            if name.startswith("empty-result"):
                assert expected[1] == [], name
        assert not not_pushed, "\n".join(not_pushed)
        print(f"pushed under strict and equal to off: {len(PUSHED_QUERIES)} of {len(PUSHED_QUERIES)} queries")
        _report_stats("strict", strict)
    finally:
        _close(off, strict)


def test_declines_keep_duckdb_results_when_on(node_factory, monkeypatch):
    """A temp-table join, QUALIFY and a read inside BEGIN … COMMIT are declined and return the off result."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, "on")
    try:
        _seed(off)
        _attach(off, on)
        temp_join = [
            "CREATE TEMP TABLE wanted AS SELECT 7 AS i",
            f"SELECT n.id, n.f FROM h.{SCHEMA}.nums AS n INNER JOIN wanted AS w ON n.i = w.i ORDER BY n.id",
        ]
        qualify = f"SELECT id, i FROM h.{SCHEMA}.nums QUALIFY row_number() OVER (PARTITION BY i ORDER BY id) = 1"
        in_transaction = f"SELECT id, s FROM h.{SCHEMA}.texts WHERE s LIKE '%e%' ORDER BY id NULLS LAST"
        cases = [
            ("temp-table-join", lambda node: _session(node, temp_join), True),
            ("qualify", lambda node: _query(node, qualify), False),
            ("explicit-transaction", lambda node: _in_transaction(node, in_transaction), True),
        ]
        for name, run, ordered in cases:
            expected = _comparable(run(off), ordered)
            assert expected[1], name
            before = _stats(on)
            assert _comparable(run(on), ordered) == expected, name
            delta = _delta(before, _stats(on))
            assert delta == {"pushed": 0, "declined": 1, "fell_back": 0, "failed": 0}, (name, delta)
        # The same read pushes down outside the transaction: the decline above was the transaction's.
        before = _stats(on)
        assert _query(on, in_transaction) == _query(off, in_transaction)
        assert _delta(before, _stats(on))["pushed"] == 1
        _report_stats("on", on)
    finally:
        _close(off, on)


# Each is declined because DuckDB and HANA are not proven to agree: text comparison and min/max (UTF-8 against
# UTF-16 code units), the sign of zero, and BOOLEAN min/max. The seed has no TINYINT column, so TINYINT arithmetic
# has no case here. Text ORDER BY is pushed with a guard instead (test_text_order_by_pushes_with_an_ascii_guard).
DECLINED_QUERIES = [
    ("text-range-comparison", False, f"SELECT id FROM h.{SCHEMA}.texts WHERE s < s2"),
    ("text-between", False, f"SELECT id FROM h.{SCHEMA}.texts WHERE s BETWEEN s2 AND s"),
    ("text-min-max", False, f"SELECT min(s), max(s) FROM h.{SCHEMA}.texts"),
    ("double-unary-minus", True, f"SELECT id, -f FROM h.{SCHEMA}.nums ORDER BY id"),
    ("double-multiply", True, f"SELECT id, f * f FROM h.{SCHEMA}.nums ORDER BY id"),
    ("double-divide", True, f"SELECT id, f / f FROM h.{SCHEMA}.nums ORDER BY id"),
    ("boolean-min-max", False, f"SELECT min(flag), max(flag) FROM h.{SCHEMA}.nums"),
]


def test_text_order_by_pushes_with_an_ascii_guard(node_factory, monkeypatch):
    """Text ORDER BY runs on HANA when every sorted text is ASCII, where DuckDB and HANA order alike. HANA refuses
    the statement when a text is not ASCII: an error under strict, the DuckDB result under on, counted fell back."""
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    on = _node(node_factory, monkeypatch, "on")
    try:
        _seed(off)
        _attach(off, strict, on)
        ascii_only = f"SELECT id, s FROM h.{SCHEMA}.texts WHERE id IN (1, 3, 4, 5, 7, 9) ORDER BY s, id"
        expected = _query(off, ascii_only)
        assert expected
        for node in (strict, on):
            before = _stats(node)
            assert _query(node, ascii_only) == expected
            assert _delta(before, _stats(node)) == {"pushed": 1, "declined": 0, "fell_back": 0, "failed": 0}

        all_texts = f"SELECT id, s FROM h.{SCHEMA}.texts ORDER BY s, id"
        expected = _query(off, all_texts)
        before = _stats(strict)
        outcome = _outcome(strict, all_texts)
        assert outcome[0] == "error" and "HANA could not run the pushed statement" in outcome[1], outcome
        assert _delta(before, _stats(strict)) == {"pushed": 0, "declined": 0, "fell_back": 0, "failed": 1}
        before = _stats(on)
        assert _query(on, all_texts) == expected
        assert _delta(before, _stats(on)) == {"pushed": 0, "declined": 0, "fell_back": 1, "failed": 0}
        _report_stats("text order by", on)
    finally:
        _close(off, strict, on)


def test_new_declines_fail_under_strict_and_keep_duckdb_results_when_on(node_factory, monkeypatch):
    """Statements whose result HANA is not proven to equal are declined: an error under strict, and under on the
    off result, counted declined and not pushed."""
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    on = _node(node_factory, monkeypatch, "on")
    try:
        _seed(off)
        _attach(off, strict, on)
        for name, ordered, sql in DECLINED_QUERIES:
            expected = _comparable(_query(off, sql), ordered)
            assert expected[1], name
            before = _stats(strict)
            outcome = _outcome(strict, sql)
            delta = _delta(before, _stats(strict))
            assert outcome[0] == "error" and "declined" in outcome[1], (name, outcome)
            assert delta == {"pushed": 0, "declined": 1, "fell_back": 0, "failed": 0}, (name, delta)
            before = _stats(on)
            assert _comparable(_query(on, sql), ordered) == expected, name
            delta = _delta(before, _stats(on))
            assert delta == {"pushed": 0, "declined": 1, "fell_back": 0, "failed": 0}, (name, delta)
    finally:
        _close(off, strict, on)


# ---------------------------------------------------------------------------
# Parameters and multi-statement input reach the pool only through its session API: pgwire neither forwards
# parameters nor hands the pool more than one statement. A process of its own calls that API through ctypes.
# ---------------------------------------------------------------------------


def _bind_pool(pool):
    pool.trex_pool_session_create.restype = ctypes.c_uint64
    pool.trex_pool_session_destroy.argtypes = [ctypes.c_uint64]
    pool.trex_pool_session_execute_params_arrow.restype = ctypes.c_void_p
    pool.trex_pool_session_execute_params_arrow.argtypes = [
        ctypes.c_uint64,
        ctypes.c_char_p,
        ctypes.c_size_t,
        ctypes.POINTER(ctypes.c_char_p),
        ctypes.POINTER(ctypes.c_size_t),
        ctypes.c_size_t,
    ]
    pool.trex_pool_arrow_result_is_error.argtypes = [ctypes.c_void_p]
    pool.trex_pool_arrow_result_data.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    pool.trex_pool_arrow_result_error.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    pool.trex_pool_arrow_result_free.argtypes = [ctypes.c_void_p]


def _pool_execute(pool, session_id, sql, params):
    """('ok', Arrow IPC bytes) or ('error', first line of the message)."""
    raw_sql = sql.encode()
    buffers = [p.encode() for p in params]
    ptrs = (ctypes.c_char_p * len(buffers))(*buffers) if buffers else None
    lens = (ctypes.c_size_t * len(buffers))(*[len(b) for b in buffers]) if buffers else None
    result = pool.trex_pool_session_execute_params_arrow(session_id, raw_sql, len(raw_sql), ptrs, lens, len(buffers))
    try:
        out_ptr, out_len = ctypes.c_void_p(), ctypes.c_size_t()
        if pool.trex_pool_arrow_result_is_error(result):
            pool.trex_pool_arrow_result_error(result, ctypes.byref(out_ptr), ctypes.byref(out_len))
            message = ctypes.string_at(out_ptr, out_len.value).decode("utf-8", "replace") if out_ptr.value else ""
            return ("error", message.splitlines()[0] if message else "")
        if pool.trex_pool_arrow_result_data(result, ctypes.byref(out_ptr), ctypes.byref(out_len)) != 0:
            return ("ok", b"")
        return ("ok", ctypes.string_at(out_ptr, out_len.value))
    finally:
        pool.trex_pool_arrow_result_free(result)


def _session_worker(mode, url, statements, out):
    """Child process: pool and hana under TREX_HANA_PUSHDOWN=mode, running (sql, params) pairs on one pool session.

    Puts ('ok', outcomes, stats before, stats after) or ('error', message).
    """
    try:
        import trexsql_capi

        os.environ["TREX_HANA_PUSHDOWN"] = mode
        os.environ.setdefault("TREX_EXTENSIONS", "none")
        base = os.path.join(REPO_ROOT, "tmp", "fhir-test-dbs")
        os.makedirs(base, exist_ok=True)
        db_dir = tempfile.mkdtemp(dir=base)
        conn = trexsql_capi.Connection(
            os.environ["TREXSQL_LIB"],
            os.path.join(db_dir, "session.db"),
            {"allow_unsigned_extensions": "true", "allow_extensions_metadata_mismatch": "true"},
        )
        for path in (POOL_EXT, HANA_EXT):
            conn.execute(f"LOAD '{path}'")
        conn.execute(f"ATTACH '{url}' AS h (TYPE hana)")
        # The copy DuckDB loaded; RTLD_NOLOAD fails rather than load a second one.
        pool = ctypes.CDLL(POOL_EXT, mode=os.RTLD_NOLOAD | os.RTLD_NOW)
        _bind_pool(pool)

        def stats():
            return dict(zip(STAT_COLUMNS, conn.execute("SELECT * FROM trex_hana_pushdown_stats()")[0]))

        before = stats()
        session_id = pool.trex_pool_session_create()
        if not session_id:
            raise RuntimeError("trex_pool_session_create failed")
        outcomes = [_pool_execute(pool, session_id, sql, params) for sql, params in statements]
        pool.trex_pool_session_destroy(session_id)
        out.put(("ok", outcomes, before, stats()))
    except Exception as e:  # reported to the parent, which fails the test
        out.put(("error", _redact(e, url)))


def _run_session(mode, statements):
    ctx = mp.get_context("spawn")
    out = ctx.Queue()
    process = ctx.Process(target=_session_worker, args=(mode, HANA_TEST_URL, statements, out))
    process.start()
    try:
        result = out.get(timeout=180)
    except queue.Empty:
        result = ("error", "session worker timed out")
    process.join(timeout=10)
    if process.is_alive():
        process.kill()
        process.join(timeout=5)
    assert result[0] == "ok", result[1]
    return result[1:]


def test_parameters_and_multiple_statements_keep_duckdb_results_when_on(node_factory, monkeypatch):
    """A parameterized statement is pushed down and a two-statement input is declined by the pool; both return the
    off result."""
    if not os.environ.get("TREXSQL_LIB"):
        pytest.skip("needs libtrexsql (TREXSQL_LIB) for ATTACH ... (TYPE hana)")
    seeder = _node(node_factory, monkeypatch, "off")
    try:
        _seed(seeder)
        parameterized = (f"SELECT id, s FROM h.{SCHEMA}.texts WHERE s = $1 OR s2 = $2 ORDER BY id", ["apple", "x"])
        multiple = (
            f"SELECT count(*) FROM h.{SCHEMA}.nums; SELECT id, i FROM h.{SCHEMA}.nums WHERE i = 7 ORDER BY id",
            [],
        )
        # A single parameterless read: this path does push down.
        single = (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = 7 ORDER BY id NULLS LAST", [])
        statements = [parameterized, multiple, single]
        off_outcomes, off_before, off_after = _run_session("off", statements)
        on_outcomes, on_before, on_after = _run_session("on", statements)
        for (sql, _), off_result in zip(statements, off_outcomes):
            assert off_result[0] == "ok" and off_result[1], (sql, off_result)
        assert _delta(off_before, off_after) == {"pushed": 0, "declined": 0, "fell_back": 0, "failed": 0}
        assert on_before["mode"] == "on" and on_before["rewriter_loaded"]
        # A declined statement runs unchanged, so its Arrow result is byte for byte the off one; a pushed one has the
        # same schema and rows, so it is too.
        same = on_outcomes[0] == off_outcomes[0]
        assert same, "parameterized"
        assert on_outcomes[1] == off_outcomes[1], "multiple statements"
        assert on_outcomes[2] == off_outcomes[2], "single"
        on_delta = _delta(on_before, on_after)
        assert on_delta == {"pushed": 2, "declined": 1, "fell_back": 0, "failed": 0}, on_delta
        print(f"session API under on: {on_delta}")
    finally:
        seeder.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {seeder.pgwire_port})")
        _drop_schemas(seeder, SCHEMA, CDM_SCHEMA)


# Parameterised reads through the session API, as (sql, values, expected outcome): "pushed" runs on HANA with the
# values bound; "not admitted" translates, but the rewriter does not admit this execution's values, so it runs on
# DuckDB; "declined" does not translate. The pool's session API carries every value as text (DuckDB casts it to the
# parameter's type) and has no NULL: NULL values are bound and checked in the plugin's own HANA test
# (test_pushdown_rewrite_binds_parameters). Every result is ordered by an integer key.
PARAMETERISED = [
    (f"SELECT id, s FROM h.{SCHEMA}.texts WHERE s = $1 ORDER BY id", ["apple"], "pushed"),
    (f"SELECT id, s, s2 FROM h.{SCHEMA}.texts WHERE s = $1 OR s2 = $1 ORDER BY id", ["zebra"], "pushed"),
    (f"SELECT id FROM h.{SCHEMA}.texts WHERE s IN ($1, $2, $3) ORDER BY id", ["banana", "Straße", "日本"], "pushed"),
    (f"SELECT id FROM h.{SCHEMA}.texts WHERE s2 = $1 ORDER BY id", ["no such value"], "pushed"),
    (f"SELECT id, s FROM h.{SCHEMA}.texts WHERE upper(s) = upper($1) ORDER BY id", ["BaNaNa"], "pushed"),
    (f"SELECT id, s FROM h.{SCHEMA}.texts WHERE upper(s) = upper($1) ORDER BY id", ["straße"], "not admitted"),
    (f"SELECT id, s FROM h.{SCHEMA}.texts WHERE upper(s) = upper($1) ORDER BY id", ["äpfel"], "not admitted"),
    (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = $1 ORDER BY id", ["7"], "pushed"),
    (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i IN ($1, $2) ORDER BY id", ["7", "-3"], "pushed"),
    (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i NOT IN ($1, $2) ORDER BY id", ["7", "0"], "pushed"),
    (f"SELECT id, b FROM h.{SCHEMA}.nums WHERE b = $1 OR id = $2 ORDER BY id", ["10000000000", "2"], "pushed"),
    (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = $1 OR id = $1 ORDER BY id", ["2"], "pushed"),
    (
        f"SELECT person_id, name FROM h.{SCHEMA}.persons WHERE gender_concept_id = $1 AND year_of_birth > $2 "
        "ORDER BY person_id",
        ["8532", "1970"],
        "pushed",
    ),
    (f"SELECT count(*) AS n FROM h.{SCHEMA}.texts WHERE s2 = $1", ["zebra"], "pushed"),
    # DuckDB reads '07' as 7; the rewriter admits an integer only as written canonically.
    (f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = $1 ORDER BY id", ["07"], "not admitted"),
    # Text ordering is not translated.
    (f"SELECT id FROM h.{SCHEMA}.texts WHERE s < $1 ORDER BY id", ["bzzz"], "declined"),
    # Arithmetic: DuckDB types the parameter from its use and binds the text as a literal. `i + $1` cannot be typed
    # (INTEGER or DATE) and fails on DuckDB itself; `$1 * i` cannot be typed either but runs; coalesce types it
    # INTEGER.
    (f"SELECT id, i + $1 AS v FROM h.{SCHEMA}.nums WHERE i IS NOT NULL ORDER BY id", ["5"], "error"),
    # Results are compared as Arrow bytes, and the data under a NULL is not defined: rows whose computed value would
    # be NULL are left out.
    (f"SELECT id, $1 * i AS v FROM h.{SCHEMA}.nums WHERE i IS NOT NULL ORDER BY id", ["3"], "declined"),
    (f"SELECT id, coalesce(i, $1) AS v FROM h.{SCHEMA}.nums ORDER BY id", ["42"], "pushed"),
    # HANA SMALLINT and TINYINT columns are SMALLINT in DuckDB: a SMALLINT parameter, bound as INTEGER on HANA. A
    # value beyond SMALLINT is a conversion error on DuckDB and is not admitted.
    (f"SELECT id, sm FROM h.{SCHEMA}.smalls WHERE sm = $1 ORDER BY id", ["-32768"], "pushed"),
    (f"SELECT id, ti FROM h.{SCHEMA}.smalls WHERE ti = $1 ORDER BY id", ["255"], "pushed"),
    (f"SELECT id, sm FROM h.{SCHEMA}.smalls WHERE sm = $1 ORDER BY id", ["40000"], "error"),
]


def test_parameterised_reads_equal_duckdb(node_factory, monkeypatch):
    """Parameterised reads return the off (DuckDB) result byte for byte under on, and under strict when pushed; the
    stats count each admitted execution as pushed and each other one as declined. Under strict, an execution whose
    values are not admitted fails as a decline."""
    if not os.environ.get("TREXSQL_LIB"):
        pytest.skip("needs libtrexsql (TREXSQL_LIB) for ATTACH ... (TYPE hana)")
    seeder = _node(node_factory, monkeypatch, "off")
    try:
        _seed(seeder)
        statements = [(sql, values) for sql, values, _ in PARAMETERISED]
        expected = [outcome for _, _, outcome in PARAMETERISED]
        off_outcomes, off_before, off_after = _run_session("off", statements)
        on_outcomes, on_before, on_after = _run_session("on", statements)
        strict_outcomes, strict_before, strict_after = _run_session("strict", statements)
        assert _delta(off_before, off_after) == UNCOUNTED
        for index, (sql, off_result) in enumerate(zip([sql for sql, _ in statements], off_outcomes)):
            # Values are never printed: the case is named by its index and its SQL only. An "error" case fails on DuckDB
            # itself (DuckDB's own message, which may quote the value, is not printed).
            if expected[index] == "error":
                assert off_result[0] == "error", (index, sql, off_result[0])
            else:
                assert off_result[0] == "ok" and off_result[1], (index, sql, off_result[0])
            # Compared as a flag, so a failure does not print the results (they hold the values).
            same = on_outcomes[index] == off_result
            assert same, (index, sql, "on differs from off")
            if expected[index] == "pushed":
                same = strict_outcomes[index] == off_result
                assert same, (index, sql, "strict differs from off")
            else:
                assert strict_outcomes[index][0] == "error", (index, sql, strict_outcomes[index][0])
                message = strict_outcomes[index][1]
                # The leak check runs before any assertion that prints the message. Under strict every non-pushed
                # case fails with the pool's own decline, whose reason must not hold a value; a value of any length
                # must not appear in it as a word of its own (a short value such as "7" may be part of a longer
                # word). Under on, a declined case returns DuckDB's own result or error, identical to off.
                for value in statements[index][1]:
                    pattern = r"(?<![\w])" + re.escape(value) + r"(?![\w])"
                    assert not re.search(pattern, message), (index, sql, "value in the strict error")
                assert message.startswith("HANA pushdown declined: "), (index, sql, message)
                if expected[index] == "not admitted":
                    assert message == "HANA pushdown declined: parameter value not admitted", (index, sql, message)
        pushed = expected.count("pushed")
        on_delta = _delta(on_before, on_after)
        assert on_delta == {"pushed": pushed, "declined": len(expected) - pushed, "fell_back": 0, "failed": 0}, on_delta
        strict_delta = _delta(strict_before, strict_after)
        assert strict_delta == {"pushed": pushed, "declined": len(expected) - pushed, "fell_back": 0, "failed": 0}, (
            strict_delta
        )
        print(f"parameterised reads under on: {on_delta}; under strict: {strict_delta}")
    finally:
        seeder.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {seeder.pgwire_port})")
        _drop_schemas(seeder, SCHEMA, CDM_SCHEMA)


# HANA connections open for HANA_TEST_URL's user, other than the one that counts them. A closed connection shows as
# CONNECTION_TYPE 'History (remote)', so it is not counted.
OPEN_CONNECTIONS = (
    "SELECT COUNT(*) AS N FROM SYS.M_CONNECTIONS "
    "WHERE CONNECTION_TYPE = 'Remote' AND OWN = 'FALSE' AND USER_NAME = CURRENT_USER"
)


def _release_worker(url, sessions, out):
    """Child process: pool and hana under TREX_HANA_PUSHDOWN=on, used the way cache, flight, transform and fhir use
    the pool: create a session, run a pushed read, destroy the session, and never evict its HANA connection.

    Puts ('ok', {baseline, held, after, evicted, pushed}) or ('error', message).
    """
    try:
        import trexsql_capi

        os.environ["TREX_HANA_PUSHDOWN"] = "on"
        os.environ.setdefault("TREX_EXTENSIONS", "none")
        base = os.path.join(REPO_ROOT, "tmp", "fhir-test-dbs")
        os.makedirs(base, exist_ok=True)
        db_dir = tempfile.mkdtemp(dir=base)
        conn = trexsql_capi.Connection(
            os.environ["TREXSQL_LIB"],
            os.path.join(db_dir, "release.db"),
            {"allow_unsigned_extensions": "true", "allow_extensions_metadata_mismatch": "true"},
        )
        for path in (POOL_EXT, HANA_EXT):
            conn.execute(f"LOAD '{path}'")
        conn.execute(f"ATTACH '{url}' AS h (TYPE hana)")
        pool = ctypes.CDLL(POOL_EXT, mode=os.RTLD_NOLOAD | os.RTLD_NOW)
        _bind_pool(pool)
        read = f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = 7 ORDER BY id NULLS LAST"
        escaped_url = url.replace("'", "''")
        escaped_count = OPEN_CONNECTIONS.replace("'", "''")

        def open_connections():
            # A connection of its own (no session id), closed when the scan ends.
            return conn.execute(f"SELECT * FROM trex_hana_scan('{escaped_count}', '{escaped_url}')")[0][0]

        def pushed():
            return dict(zip(STAT_COLUMNS, conn.execute("SELECT * FROM trex_hana_pushdown_stats()")[0]))["pushed"]

        def create():
            session_id = pool.trex_pool_session_create()
            if not session_id:
                raise RuntimeError("trex_pool_session_create failed")
            outcome = _pool_execute(pool, session_id, read, [])
            if outcome[0] != "ok":
                raise RuntimeError(f"pushed read failed: {outcome[1]}")
            return session_id

        # Warm up first, so connections the attached catalog keeps are in the baseline.
        pool.trex_pool_session_destroy(create())
        time.sleep(1)
        baseline = open_connections()
        pushed_before = pushed()
        session_ids = [create() for _ in range(sessions)]
        held = open_connections()
        for session_id in session_ids:
            pool.trex_pool_session_destroy(session_id)
        deadline = time.monotonic() + 30
        after = open_connections()
        while after > baseline and time.monotonic() < deadline:
            time.sleep(1)
            after = open_connections()
        evicted = [conn.execute(f"SELECT trex_hana_evict_session('{sid}')")[0][0] for sid in session_ids]
        out.put(("ok", {
            "baseline": baseline,
            "held": held,
            "after": after,
            "evicted": evicted,
            "pushed": pushed() - pushed_before,
        }))
    except Exception as e:  # reported to the parent, which fails the test
        out.put(("error", _redact(e, url)))


def test_destroyed_sessions_release_hana_connections(node_factory, monkeypatch):
    """A pushed read borrows a HANA connection pooled for its pool session. A caller that only destroys its sessions
    (and never runs trex_hana_evict_session) leaves no HANA connection open: the count returns to the baseline."""
    if not os.environ.get("TREXSQL_LIB"):
        pytest.skip("needs libtrexsql (TREXSQL_LIB) for ATTACH ... (TYPE hana)")
    seeder = _node(node_factory, monkeypatch, "off")
    sessions = 3
    try:
        _seed(seeder)
        ctx = mp.get_context("spawn")
        out = ctx.Queue()
        process = ctx.Process(target=_release_worker, args=(HANA_TEST_URL, sessions, out))
        process.start()
        try:
            result = out.get(timeout=240)
        except queue.Empty:
            result = ("error", "release worker timed out")
        process.join(timeout=10)
        if process.is_alive():
            process.kill()
            process.join(timeout=5)
        assert result[0] == "ok", result[1]
        counts = result[1]
        print(f"HANA connections: {counts}")
        assert counts["pushed"] == sessions, counts
        # While the sessions live, each holds its HANA connection (reuse within a session).
        assert counts["held"] >= counts["baseline"] + sessions, counts
        # Destroying them closed those connections.
        assert counts["after"] <= counts["baseline"], counts
        assert counts["evicted"] == ["evicted 0"] * sessions, counts
    finally:
        seeder.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {seeder.pgwire_port})")
        _drop_schemas(seeder, SCHEMA, CDM_SCHEMA)


def test_join_aggregate_wall_time(node_factory, monkeypatch):
    """Wall time of the CDM join + aggregate under off and on (reported, not asserted)."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, "on")
    runs = 5
    try:
        _seed(off)
        _attach(off, on)
        # Warm both: the attached catalog and the rewriter's catalog cache.
        expected = _query(off, CDM_JOIN_AGGREGATE)
        assert _query(on, CDM_JOIN_AGGREGATE) == expected
        timings = {}
        for label, node in (("off", off), ("on", on)):
            conn = _connect(node)
            try:
                conn.autocommit = True
                with conn.cursor() as cur:
                    before = _stats(node)
                    seconds = []
                    for _ in range(runs):
                        start = time.perf_counter()
                        assert _fetch(cur, CDM_JOIN_AGGREGATE) == expected
                        seconds.append(time.perf_counter() - start)
                    timings[label] = (seconds, _delta(before, _stats(node)))
            finally:
                conn.close()
        assert timings["on"][1]["pushed"] == runs
        for label, (seconds, delta) in timings.items():
            print(
                f"cdm-join-aggregate wall time {label}: median {statistics.median(seconds) * 1000:.1f} ms, "
                f"min {min(seconds) * 1000:.1f} ms, max {max(seconds) * 1000:.1f} ms over {runs} runs "
                f"(pushed {delta['pushed']}, declined {delta['declined']})"
            )
    finally:
        _close(off, on)


def test_row_cap_fails_alike(node_factory, monkeypatch):
    """With HANA_MAX_ROWS below a result's size, off, strict and on all fail with the row cap error.

    The pushed scan stops mid-result (after the cap's rows): the pool's query_arrow executes the statement to
    completion before any batch is read (duckdb_execute_prepared), so the error surfaces instead of a prefix of the
    rows.
    """
    # The nodes are processes of their own that read HANA_MAX_ROWS per scan: only this test's nodes see the cap.
    monkeypatch.setenv("HANA_MAX_ROWS", "3")
    off = _node(node_factory, monkeypatch, "off")
    strict = _node(node_factory, monkeypatch, "strict")
    on = _node(node_factory, monkeypatch, "on")
    try:
        _seed(off)
        _attach(off, strict, on)
        capped = f"SELECT id, i FROM h.{SCHEMA}.nums ORDER BY id NULLS LAST"
        off_failure = _failure(off, capped)
        before = _stats(strict)
        strict_failure = _failure(strict, capped)
        delta = _delta(before, _stats(strict))
        print(f"row cap 3: off {off_failure}")
        print(f"row cap 3: strict {strict_failure}")
        # The same error class and message: both stop in the scan at the cap.
        assert "HANA_MAX_ROWS" in off_failure[1], off_failure
        assert strict_failure == off_failure
        # The pushed statement ran on HANA and stopped at the cap; strict returns that error.
        assert delta == {"pushed": 0, "declined": 0, "fell_back": 0, "failed": 1}, delta
        # Under on the pushed statement fails the same way, never returns a prefix, and the DuckDB fallback fails too.
        before = _stats(on)
        on_failure = _failure(on, capped)
        on_delta = _delta(before, _stats(on))
        print(f"row cap 3: on {on_failure}, delta {on_delta}")
        assert on_failure == off_failure
        assert on_delta == {"pushed": 0, "declined": 0, "fell_back": 1, "failed": 0}, on_delta
        # Under the cap both return the rows.
        small = f"SELECT id, i FROM h.{SCHEMA}.nums WHERE i = 7 ORDER BY id NULLS LAST"
        assert _query(strict, small) == _query(off, small)
        assert _query(on, small) == _query(off, small)
        # Accepted difference, not asserted: HANA_MAX_ROWS caps the rows transferred from HANA; it is not query
        # semantics. An aggregate over more rows than the cap fails on the DuckDB path (which streams every row
        # into the engine) but succeeds pushed down (HANA returns one row).
        aggregate = f"SELECT count(*), sum(i) FROM h.{SCHEMA}.nums"
        print(f"row cap 3, aggregate over 6 rows (accepted difference): off {_outcome(off, aggregate)}")
        print(f"row cap 3, aggregate over 6 rows (accepted difference): strict {_outcome(strict, aggregate)}")
    finally:
        _close(off, strict, on)


def test_case_twin_objects(node_factory, monkeypatch):
    """HANA names that differ only in case resolve as the DuckDB path resolves them: tables "PERSON" and "person",
    schemas TREX_TEST_PD_TWIN and "trex_test_pd_twin". Every spelling, quoted or not, is pushed under strict and
    returns the off result. A table whose columns differ only in case fails on the DuckDB path and is declined (the
    pool's DESCRIBE fails as the DuckDB path does)."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, "on")
    strict = _node(node_factory, monkeypatch, "strict")
    schemas = (TWIN_SCHEMA, TWIN_SCHEMA_LOWER)
    try:
        _drop_schemas(off, *schemas)
        for schema in schemas:
            _hana_exec(off, f"CREATE SCHEMA {schema}")
        tables = {
            f'{TWIN_SCHEMA}."PERSON"': ["1, 'UPPER'", "2, 'UPPER'"],
            f'{TWIN_SCHEMA}."person"': ["100, 'lower'"],
            f'{TWIN_SCHEMA_LOWER}."PERSON"': ["200, 'lower schema'"],
        }
        for table, rows in tables.items():
            _hana_exec(off, f"CREATE TABLE {table} (ID INTEGER, ORIGIN NVARCHAR(20))")
            for row in rows:
                _hana_exec(off, f"INSERT INTO {table} VALUES ({row})")
        _hana_exec(off, f'CREATE TABLE {TWIN_SCHEMA}."COLS" ("ID" INTEGER, "id" INTEGER)')
        _hana_exec(off, f'INSERT INTO {TWIN_SCHEMA}."COLS" VALUES (1, 2)')
        _attach(off, on, strict)

        upper = [(1, "UPPER"), (2, "UPPER")]
        spellings = [
            (schema, table)
            for schema in [TWIN_SCHEMA.lower(), f'"{TWIN_SCHEMA.lower()}"', f'"{TWIN_SCHEMA}"', TWIN_SCHEMA]
            for table in ["person", '"person"', '"PERSON"', "PERSON"]
        ]
        for schema, table in spellings:
            sql = f"SELECT ID, ORIGIN FROM h.{schema}.{table} ORDER BY ID NULLS LAST"
            off_outcome = _outcome(off, sql)
            before = _stats(strict)
            strict_outcome = _outcome(strict, sql)
            strict_delta = _delta(before, _stats(strict))
            before = _stats(on)
            on_outcome = _outcome(on, sql)
            on_delta = _delta(before, _stats(on))
            print(f"case twin h.{schema}.{table}: off {off_outcome[2] if off_outcome[0] == 'rows' else off_outcome}, "
                  f"strict delta {strict_delta}, on delta {on_delta}")
            assert off_outcome[0] == "rows" and off_outcome[2] == upper, (sql, off_outcome)
            assert strict_outcome == off_outcome, (sql, strict_outcome)
            assert strict_delta == {**UNCOUNTED, "pushed": 1}, (sql, strict_delta)
            assert on_outcome == off_outcome, (sql, on_outcome)
            assert on_delta == {**UNCOUNTED, "pushed": 1}, (sql, on_delta)

        # Columns "ID" and "id": the DuckDB path cannot bind the table; the rewriter declines it.
        sql = f"SELECT * FROM h.{TWIN_SCHEMA}.cols"
        off_outcome = _outcome(off, sql)
        before = _stats(on)
        on_outcome = _outcome(on, sql)
        on_delta = _delta(before, _stats(on))
        strict_outcome = _outcome(strict, sql)
        print(f"case twin columns: off {off_outcome}, on {on_outcome} (delta {on_delta}), strict {strict_outcome}")
        assert off_outcome[0] == "error", off_outcome
        assert on_outcome == off_outcome
        assert on_delta == {**UNCOUNTED, "declined": 1}, on_delta
        assert strict_outcome[0] == "error"
        # The pool binds before it offers, and the engine cannot bind the table.
        assert "HANA pushdown declined: DESCRIBE failed" in strict_outcome[1], strict_outcome
    finally:
        _close(off, on, strict, schemas=schemas)


def test_case_twins_created_or_dropped_after_binding(node_factory, monkeypatch):
    """The engine keeps the spelling it listed first for the life of the ATTACH. A case twin created in HANA after
    the first query (sorting before it), or the bound table dropped, must not make on or strict read anything else
    than off: each result equals off, pushed or declined."""
    off = _node(node_factory, monkeypatch, "off")
    on = _node(node_factory, monkeypatch, "on")
    strict = _node(node_factory, monkeypatch, "strict")
    schemas = (LATE_SCHEMA, LATE_SCHEMA_LOWER)
    try:
        _drop_schemas(off, *schemas)
        # Only lower-case names exist when the nodes first read them.
        _hana_exec(off, f"CREATE SCHEMA {LATE_SCHEMA_LOWER}")
        _hana_exec(off, f'CREATE TABLE {LATE_SCHEMA_LOWER}."aaa" (ID INTEGER, ORIGIN NVARCHAR(20))')
        _hana_exec(off, f"INSERT INTO {LATE_SCHEMA_LOWER}.\"aaa\" VALUES (1, 'first')")
        _attach(off, on, strict)
        statements = [
            f"SELECT ID, ORIGIN FROM h.{schema}.{table} ORDER BY ID NULLS LAST"
            for schema in ["trex_test_pd_late", LATE_SCHEMA]
            for table in ["aaa", "AAA"]
        ]

        def compare(stage, expect_pushed):
            for sql in statements:
                off_outcome = _outcome(off, sql)
                before = {node: _stats(node) for node in (on, strict)}
                on_outcome = _outcome(on, sql)
                strict_outcome = _outcome(strict, sql)
                on_delta, strict_delta = (_delta(before[node], _stats(node)) for node in (on, strict))
                print(f"{stage} {sql}: off {off_outcome}, on delta {on_delta}, strict {strict_outcome[0]} {strict_delta}")
                assert on_outcome == off_outcome, (stage, sql, on_outcome, off_outcome)
                if expect_pushed:
                    assert strict_outcome == off_outcome, (stage, sql, strict_outcome, off_outcome)
                    assert strict_delta == {**UNCOUNTED, "pushed": 1}, (stage, sql, strict_delta)
                else:
                    # Nothing on HANA to push to: on must fall back or decline to return the off error.
                    assert off_outcome[0] == "error" and strict_outcome[0] == "error", (stage, sql)
                    assert on_delta["pushed"] == 0, (stage, sql, on_delta)

        compare("before twins", expect_pushed=True)
        first = _outcome(off, statements[0])
        assert first[0] == "rows" and first[2] == [(1, "first")], first

        # Twins that sort first: an upper-case schema with an "AAA", and an "AAA" next to "aaa".
        _hana_exec(off, f"CREATE SCHEMA {LATE_SCHEMA}")
        for schema in (LATE_SCHEMA, LATE_SCHEMA_LOWER):
            _hana_exec(off, f'CREATE TABLE {schema}."AAA" (ID INTEGER, ORIGIN NVARCHAR(20))')
            _hana_exec(off, f"INSERT INTO {schema}.\"AAA\" VALUES (2, 'twin')")
        _hana_exec(off, f'CREATE TABLE {LATE_SCHEMA}."aaa" (ID INTEGER, ORIGIN NVARCHAR(20))')
        _hana_exec(off, f"INSERT INTO {LATE_SCHEMA}.\"aaa\" VALUES (3, 'twin schema')")
        compare("after twins", expect_pushed=True)
        assert _outcome(off, statements[-1]) == first, "the engine still reads the first-listed objects"

        # The bound table dropped: off fails; on returns the same error.
        _hana_exec(off, f'DROP TABLE {LATE_SCHEMA_LOWER}."aaa"')
        compare("after drop", expect_pushed=False)
    finally:
        _close(off, on, strict, schemas=schemas)


def _arrow_schema(ipc):
    """The schema message of an Arrow IPC stream: names, types (DECIMAL precision and scale, timestamp unit and time
    zone) and nullability, as bytes."""
    if ipc[:4] == b"\xff\xff\xff\xff":
        length = int.from_bytes(ipc[4:8], "little")
        return ipc[8 : 8 + length]
    length = int.from_bytes(ipc[:4], "little")
    return ipc[4 : 4 + length]


def test_pushed_result_types_equal_duckdb(node_factory, monkeypatch):
    """Every query of hana_pushdown_queries.sql through the pool's session API: the Arrow schema of the strict
    (pushed) result is byte for byte that of the off result."""
    if not os.environ.get("TREXSQL_LIB"):
        pytest.skip("needs libtrexsql (TREXSQL_LIB) for ATTACH ... (TYPE hana)")
    seeder = _node(node_factory, monkeypatch, "off")
    try:
        _seed(seeder)
        statements = [(sql, []) for _, _, sql in PUSHED_QUERIES]
        off_outcomes, _, _ = _run_session("off", statements)
        strict_outcomes, before, after = _run_session("strict", statements)
        mismatches = []
        for (name, _, _), off_result, strict_result in zip(PUSHED_QUERIES, off_outcomes, strict_outcomes):
            assert off_result[0] == "ok", (name, off_result)
            assert strict_result[0] == "ok", (name, strict_result)
            # An empty result may come without any Arrow data; then both must.
            if not off_result[1] or not strict_result[1]:
                if off_result[1] != strict_result[1]:
                    mismatches.append(name)
                continue
            if _arrow_schema(strict_result[1]) != _arrow_schema(off_result[1]):
                mismatches.append(name)
        assert not mismatches, f"Arrow schemas differ for {mismatches}"
        assert _delta(before, after) == {**UNCOUNTED, "pushed": len(PUSHED_QUERIES)}, _delta(before, after)
        print(f"session API under strict: {len(PUSHED_QUERIES)} pushed, Arrow schemas equal to off")
    finally:
        seeder.execute(f"SELECT trex_pgwire_stop('127.0.0.1', {seeder.pgwire_port})")
        _drop_schemas(seeder, SCHEMA, CDM_SCHEMA)
