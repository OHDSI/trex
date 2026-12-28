"""Tier 3: Distributed aggregation tests.

Builds on the two-node cluster to verify that distributed aggregation
functions (COUNT, SUM, MIN, MAX, AVG) produce correct combined results.
"""

import pytest

from conftest import wait_for


def _setup_two_nodes(node_factory):
    """Create a two-node cluster with deterministic price data.

    Node A: 1000 rows, region='US', price = i (0..999)
    Node B: 1000 rows, region='EU', price = i + 1000 (1000..1999)

    Returns (node_a, node_b).
    """
    node_a = node_factory()
    node_b = node_factory()

    # Node A: deterministic prices 0..999.
    node_a.execute(
        "CREATE TABLE orders AS "
        "SELECT i as id, 'US' as region, CAST(i AS DOUBLE) as price "
        "FROM range(1000) t(i)"
    )
    node_a.execute(f"SELECT trex_db_flight_start('0.0.0.0', {node_a.flight_port})")
    node_a.execute(
        f"SELECT trex_db_start('0.0.0.0', {node_a.gossip_port}, 'test-cluster')"
    )
    node_a.execute(
        f"SELECT trex_db_register_service('flight', '127.0.0.1', {node_a.flight_port})"
    )

    # Node B: deterministic prices 1000..1999.
    node_b.execute(
        "CREATE TABLE orders AS "
        "SELECT i as id, 'EU' as region, CAST(i + 1000 AS DOUBLE) as price "
        "FROM range(1000) t(i)"
    )
    node_b.execute(f"SELECT trex_db_flight_start('0.0.0.0', {node_b.flight_port})")
    node_b.execute(
        f"SELECT trex_db_start_seeds('0.0.0.0', {node_b.gossip_port}, 'test-cluster', "
        f"'127.0.0.1:{node_a.gossip_port}')"
    )
    node_b.execute(
        f"SELECT trex_db_register_service('flight', '127.0.0.1', {node_b.flight_port})"
    )

    # Wait for gossip convergence (both nodes see each other)
    wait_for(
        node_a,
        "SELECT * FROM trex_db_nodes()",
        lambda rows: len(rows) >= 2,
        timeout=15,
    )

    # Wait for catalog convergence (both nodes' tables visible)
    wait_for(
        node_a,
        "SELECT * FROM trex_db_tables()",
        lambda rows: len(rows) >= 2,
        timeout=15,
    )

    return node_a, node_b


def test_distributed_count(node_factory):
    """COUNT(*) across two nodes returns 2000."""
    node_a, _ = _setup_two_nodes(node_factory)

    result = wait_for(
        node_a,
        "SELECT * FROM trex_db_query('SELECT COUNT(*) as cnt FROM orders')",
        lambda rows: len(rows) >= 1 and rows[0][0] is not None,
        timeout=10,
    )
    assert int(result[0][0]) == 2000


def test_distributed_sum(node_factory):
    """SUM(price) across two nodes returns combined sum.

    Node A: sum(0..999) = 499500
    Node B: sum(1000..1999) = 1499500
    Total: 1999000
    """
    node_a, _ = _setup_two_nodes(node_factory)

    expected_sum = sum(range(2000))  # 0+1+...+1999 = 1999000
    result = wait_for(
        node_a,
        "SELECT * FROM trex_db_query('SELECT SUM(price) as total FROM orders')",
        lambda rows: len(rows) >= 1 and rows[0][0] is not None,
        timeout=10,
    )
    assert float(result[0][0]) == expected_sum, (
        f"SUM got {result[0][0]}, expected {expected_sum}"
    )


def test_distributed_min_max(node_factory):
    """MIN(price) = 0, MAX(price) = 1999 across both nodes."""
    node_a, _ = _setup_two_nodes(node_factory)

    result = wait_for(
        node_a,
        "SELECT * FROM trex_db_query("
        "'SELECT MIN(price) as min_p, MAX(price) as max_p FROM orders')",
        lambda rows: len(rows) >= 1 and rows[0][0] is not None,
        timeout=10,
    )
    assert float(result[0][0]) == 0.0, f"MIN got {result[0][0]}, expected 0.0"
    assert float(result[0][1]) == 1999.0, f"MAX got {result[0][1]}, expected 1999.0"


def test_distributed_avg(node_factory):
    """AVG(price) across two nodes returns weighted average.

    avg(0..1999) = 999.5
    """
    node_a, _ = _setup_two_nodes(node_factory)

    expected_avg = sum(range(2000)) / 2000  # 999.5
    result = wait_for(
        node_a,
        "SELECT * FROM trex_db_query('SELECT AVG(price) as avg_p FROM orders')",
        lambda rows: len(rows) >= 1 and rows[0][0] is not None,
        timeout=10,
    )
    assert abs(float(result[0][0]) - expected_avg) < 0.01, (
        f"AVG got {result[0][0]}, expected {expected_avg}"
    )


# ---------------------------------------------------------------------------
# Distributed results equal single-node results
# ---------------------------------------------------------------------------

ROWS = (
    "(VALUES (1, 'a', 10, 1.5), (2, 'a', 20, 2.5), (3, 'b', NULL, 3.5), "
    "(4, 'b', 20, NULL), (5, NULL, 10, 0.5), (6, 'c', 30, 1.5), (7, 'a', 10, 9.0), "
    "(8, 'c', NULL, NULL), (9, 'B', 40, 2.0)) v(id, g, x, d)"
)

UNORDERED = [
    "SELECT * FROM {t}",
    "SELECT DISTINCT g FROM {t}",
    "SELECT DISTINCT g, x AS y FROM {t}",
    "SELECT count(*) AS n FROM {t}",
    "SELECT count(DISTINCT x) AS n FROM {t}",
    "SELECT count(DISTINCT x) AS n, sum(x) AS s, count(*) AS c FROM {t}",
    "SELECT sum(DISTINCT x) AS s, avg(DISTINCT x) AS a FROM {t}",
    "SELECT g, count(DISTINCT x) AS n, max(d) AS m FROM {t} GROUP BY g",
    "SELECT g, count(*) AS n FROM {t} GROUP BY g HAVING count(*) > 2",
    "SELECT g, sum(x) AS s FROM {t} GROUP BY g HAVING s > 20",
    "SELECT g FROM {t} GROUP BY g HAVING count(DISTINCT x) > 1",
    "SELECT count(*) AS n FROM {t} WHERE id > 100",
    "SELECT sum(x) AS s, count(x) AS c FROM {t} WHERE id > 100",
    "SELECT count(*) AS n FROM {t} HAVING count(*) > 100",
    "SELECT avg(x) AS a, avg(d) AS b FROM {t}",
    "SELECT count(*) FILTER (WHERE g = 'a') AS n FROM {t}",
    "SELECT lower(g) AS l, count(*) AS n FROM {t} GROUP BY lower(g)",
    "SELECT lower(g) AS l, count(*) AS n FROM {t} GROUP BY 1",
    "SELECT g, sum(x) * 2 + count(*) AS v FROM {t} GROUP BY g",
    "SELECT x, g FROM {t} GROUP BY ALL",
    "SELECT g FROM {t} UNION SELECT upper(g) FROM {t}",
    "SELECT g FROM {t} UNION ALL SELECT upper(g) FROM {t}",
    "SELECT count(*) AS n FROM (SELECT * FROM {t} WHERE x > 10) s",
    "WITH c AS (SELECT * FROM {t} WHERE x > 10) SELECT g, count(*) AS n FROM c GROUP BY g",
]

ORDERED = [
    "SELECT id FROM {t} ORDER BY id DESC LIMIT 2",
    "SELECT id FROM {t} ORDER BY id LIMIT 2 OFFSET 2",
    "SELECT id FROM {t} ORDER BY id OFFSET 7",
    "SELECT id, g FROM {t} ORDER BY g NULLS FIRST, id DESC",
    "SELECT id FROM {t} ORDER BY x DESC NULLS LAST, id LIMIT 4",
    "SELECT g AS id FROM {t} ORDER BY {t}.id LIMIT 3",
    "SELECT id, id AS again FROM {t} ORDER BY 2 LIMIT 3",
    "SELECT * FROM {t} ORDER BY d + id LIMIT 3",
    "SELECT DISTINCT g FROM {t} ORDER BY g NULLS LAST LIMIT 2",
    "SELECT DISTINCT x FROM {t} ORDER BY x DESC NULLS LAST LIMIT 2 OFFSET 1",
    "SELECT g, count(*) AS n FROM {t} GROUP BY g ORDER BY n DESC, g LIMIT 2",
    "SELECT g, count(*) AS n FROM {t} GROUP BY g "
    "ORDER BY count(*) DESC, g NULLS LAST LIMIT 3 OFFSET 1",
    "SELECT g FROM {t} GROUP BY g ORDER BY sum(x) DESC NULLS LAST, g LIMIT 2",
    "SELECT id FROM {t} ORDER BY id LIMIT 0",
    "SELECT id FROM {t} WHERE id > 100 ORDER BY id LIMIT 3",
]


def _distributed(node, sql):
    escaped = sql.replace("'", "''")
    return node.execute(f"SELECT * FROM trex_db_query('{escaped}')")


def _text(rows):
    """Rows as text, since trex_db_query returns VARCHAR columns."""
    return [tuple(None if v is None else str(v) for v in row) for row in rows]


def _setup_shards(node_factory):
    """Table `parts` is split over two nodes, `solo` is on the second only.

    `single` holds the same rows on the first node, for comparison.
    """
    nodes = [node_factory(), node_factory()]
    nodes[0].execute(f"CREATE TABLE single AS SELECT * FROM {ROWS}")
    nodes[1].execute(f"CREATE TABLE solo AS SELECT * FROM {ROWS}")
    for shard, node in enumerate(nodes):
        node.execute(
            f"CREATE TABLE parts AS SELECT * FROM {ROWS} WHERE id % 2 = {shard}"
        )
        node.execute(
            f"CREATE TABLE counted AS SELECT i AS id, CASE WHEN i % 3 = 0 THEN NULL "
            f"ELSE 'v' || i END AS v FROM range(10000) r(i) WHERE i % 2 = {shard}"
        )
        node.execute(f"SELECT trex_db_flight_start('0.0.0.0', {node.flight_port})")
        seeds = f", '127.0.0.1:{nodes[0].gossip_port}'" if shard else ""
        start = "trex_db_start_seeds" if shard else "trex_db_start"
        node.execute(
            f"SELECT {start}('0.0.0.0', {node.gossip_port}, 'test-cluster'{seeds})"
        )
        node.execute(
            f"SELECT trex_db_register_service('flight', '127.0.0.1', {node.flight_port})"
        )
    wait_for(
        nodes[0],
        "SELECT * FROM trex_db_tables()",
        lambda rows: len(rows) >= 6,
        timeout=15,
    )
    wait_for(
        nodes[0],
        "SELECT * FROM trex_db_services()",
        lambda rows: len(rows) >= 2,
        timeout=15,
    )
    return nodes


def test_distributed_results_match_single_node(node_factory):
    """Every supported query returns what a single node returns."""
    node, _ = _setup_shards(node_factory)

    failures = []
    for table in ("parts", "solo"):
        for ordered, queries in ((False, UNORDERED), (True, ORDERED)):
            for query in queries:
                expected = _text(
                    node.execute(
                        f"SELECT COLUMNS(*)::VARCHAR FROM ({query.format(t='single')})"
                    )
                )
                try:
                    actual = _text(_distributed(node, query.format(t=table)))
                except Exception as e:  # collect all differences in one run
                    failures.append((table, query, str(e)))
                    continue
                if not ordered:
                    key = lambda row: [(v is not None, v or "") for v in row]
                    expected.sort(key=key)
                    actual.sort(key=key)
                if actual != expected:
                    failures.append((table, query, expected, actual))
    assert not failures, "\n".join(map(str, failures))


def test_distributed_results_of_any_size(node_factory):
    """Results larger than one vector are complete and keep NULLs."""
    node, _ = _setup_shards(node_factory)

    for size in (0, 1, 2048, 2049, 10000):
        rows = _distributed(node, f"SELECT id, v FROM counted WHERE id < {size} ORDER BY id")
        assert [int(r[0]) for r in rows] == list(range(size)), size
        assert all((r[1] is None) == (int(r[0]) % 3 == 0) for r in rows), size
        assert len(_distributed(node, f"SELECT id FROM counted WHERE id < {size}")) == size


def test_distributed_query_rejects_what_it_cannot_merge(node_factory):
    """Queries that need all rows in one place are an error, not a wrong result."""
    node, _ = _setup_shards(node_factory)

    for query in (
        "SELECT median(x) FROM parts",
        "SELECT row_number() OVER (ORDER BY id) FROM parts",
        "SELECT * FROM parts WHERE x > (SELECT avg(x) FROM parts)",
        "SELECT g, count(*) FROM parts GROUP BY ROLLUP (g)",
    ):
        with pytest.raises(Exception, match="cannot be combined across shards"):
            _distributed(node, query)
        # With all rows on one node the same query is fine.
        assert _distributed(node, query.replace("parts", "solo"))


def test_shard_without_endpoint_is_an_error(node_factory):
    """A shard that cannot be reached is reported instead of left out."""
    node, other = _setup_shards(node_factory)

    other.execute("SELECT trex_db_stop_service('flight')")
    wait_for(
        node,
        "SELECT * FROM trex_db_services()",
        lambda rows: any(r[1] == "flight" and r[4] == "stopped" for r in rows),
        timeout=15,
    )
    with pytest.raises(Exception, match="No Flight endpoints available for table 'parts'"):
        _distributed(node, "SELECT count(*) FROM parts")
