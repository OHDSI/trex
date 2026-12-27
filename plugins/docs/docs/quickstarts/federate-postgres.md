---
sidebar_position: 2
---

# Federate a Postgres database

Trex can query a remote Postgres as if it were a local catalog. This walkthrough
attaches a Postgres database, runs a federated query that joins remote and
local data, and shows how to push filters down to the remote source.

It assumes you've completed [Quickstart: Deploy](deploy), including giving
pgwire a password, and have a `psql` session against the pgwire endpoint:

```bash
PGPASSWORD='<PGWIRE_PASSWORD>' psql -h localhost -p 5433 -U trex -d main
```

You also need a reachable Postgres database. The default Trex stack ships one
(the `postgres` service, published on host port `65433`) — we'll use it as the
remote source.

## 1. Attach the remote Postgres

```sql
ATTACH 'postgresql://postgres:mypass@postgres:5432/testdb'
  AS pg (TYPE postgres);
```

The `ATTACH` runs inside the Trex containers, so it uses the compose service
name and container port (`postgres:5432`), not the host port `65433`;
substitute the actual hostname/IP for production setups.

The catalog `pg` now exists alongside Trex's local `memory` catalog. List
schemas:

```sql
SELECT * FROM information_schema.schemata WHERE catalog_name = 'pg';
```

## 2. Run a federated query

Create a small local table for the join:

```sql
CREATE TABLE memory.main.regions (
  region_id INT PRIMARY KEY,
  region_name TEXT
);

INSERT INTO memory.main.regions VALUES
  (1, 'EMEA'), (2, 'APAC'), (3, 'NAM');
```

Now join it with a Postgres-side table (assume `pg.public.users` has a
`region_id` column):

```sql
SELECT u.email, r.region_name, COUNT(*) AS n
  FROM pg.public.users u
  JOIN memory.main.regions r USING (region_id)
 GROUP BY u.email, r.region_name
 ORDER BY n DESC
 LIMIT 10;
```

The Postgres scan happens on the remote side; the join and aggregation run
in the engine.

## 3. Verify pushdown

Trex's planner pushes `WHERE` filters and `SELECT` projections into the
remote scan when it can. Inspect the plan:

```sql
EXPLAIN
SELECT email FROM pg.public.users WHERE region_id = 1;
```

The plan should show a `POSTGRES_SCAN` node with `Filters: region_id = 1` and
`Projections: email` — confirming the filter and projection were sent to
Postgres rather than streamed in full.

## 4. Keep the password out of the connection string

`duckdb_databases()` shows every attached catalog's path to every SQL user, so
a password inlined in the `ATTACH` string is visible to anyone who can run SQL.
Put it in a DuckDB secret instead and name the secret in the `ATTACH` — the
same pattern trex itself uses when it attaches its `_config` database
(`src/main.rs`):

```sql
CREATE SECRET prod_pg (
  TYPE postgres,
  HOST 'prod-db.internal',
  PORT 5432,
  DATABASE 'app',
  USER 'readonly',
  PASSWORD '…'
);

ATTACH '' AS prod (TYPE postgres, SECRET prod_pg);

-- the attached catalog keeps its connection; drop the secret so it cannot be
-- reused to send the password to another host
DROP SECRET prod_pg;
```

Trex also has a database registry (`trexdb.database` plus encrypted
`trexdb.database_credential` rows), managed from the admin UI's **Databases**
page or the MCP tools `database-create` (`id`, `host`, `port`,
`databaseName`, `dialect`) and `database-credential-save` (`databaseId`,
`username`, `password`). Registered databases are attached automatically
(as `<id>__srcdb`) only in D2E compatibility mode (`D2E_COMPAT=true`); in a
plain deployment the registry stores the connection details but does not
attach anything.

## What just happened

Trex used DuckDB's Postgres scanner extension (loaded automatically) to
register `pg` as a remote catalog. Every reference to `pg.<schema>.<table>`
issues a `SELECT` against the remote Postgres at execution time. The pgwire
session that ran your `ATTACH` was promoted to a persistent session (see
[Concepts → Connection Pool](../concepts/connection-pool)), so the attach
survives across statements.

For a deeper explanation of what gets pushed down vs. streamed, see
[Concepts → Query Pipeline → Federation](../concepts/query-pipeline).

## Next steps

- **Other sources**: the same `ATTACH ... TYPE <kind>` pattern works for
  MySQL, SQLite, BigQuery, Snowflake, ClickHouse ([SQL Reference → chdb](../sql-reference/chdb)),
  SAP HANA ([SQL Reference → hana](../sql-reference/hana)), and S3/HTTP.
- **CDC into Trex**: continuously replicate a Postgres into Trex with
  [SQL Reference → etl](../sql-reference/etl).
- **Distributed**: scale these federated joins across multiple nodes —
  [Quickstart: Run a distributed cluster](distributed-cluster).
