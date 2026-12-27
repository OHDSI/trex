---
sidebar_position: 5
---

# Run a distributed cluster

This walkthrough builds a cluster of two data nodes. The default deployment is
already a two-node cluster, but only one of its nodes holds data (`trex-data`);
the other (`trex-server`) serves HTTP and pgwire and opens remote sessions on
it. Here both nodes hold data, so a table can be partitioned across them. The
nodes form a gossip cluster for membership, expose Arrow Flight endpoints for
data transport, and run distributed queries through `trex_db_query`.

:::caution
Distributed mode is opt-in and the integration-test tiers (`test_tier1` →
`test_tier8`) are still maturing. Treat this as a development walkthrough —
production guidance lives in [Deployment → Distributed Mode](../deployment/distributed).
:::

## 1. Plan the topology

Two Trex nodes plus one Postgres metadata DB:

```
node-1: trexas, pgwire, flight — data node, scheduler + executor
node-2: flight                 — data node, executor
postgres: shared metadata DB
```

Both nodes share `DATABASE_URL` (so they see the same plugin config and auth
state) and the same `./secrets` (so they derive the same keys), but each has its
own Trex catalog.

## 2. Compose file

Add a password for the pgwire endpoint to `.env` in the repository root as
`PGWIRE_PASSWORD=...`, then create `docker-compose.cluster.yml` there:

```yaml
x-swarm-config: &swarm-config
  SWARM_CONFIG: >-
    {"cluster_id":"trex-cluster","nodes":{
      "node-1":{
        "gossip_addr":"node-1:4200","data_node":true,
        "roles":["scheduler","executor"],
        "extensions":[
          {"name":"flight","config":{"host":"0.0.0.0","port":50051}},
          {"name":"trexas","config":{"host":"0.0.0.0","port":8001,"main_service_path":"/usr/src/core/server/index.eszip","event_worker_path":"/usr/src/core/event/index.eszip"}},
          {"name":"pgwire","config":{"host":"0.0.0.0","port":5432,"password":"${PGWIRE_PASSWORD}"}}
        ]},
      "node-2":{
        "gossip_addr":"node-2:4200","data_node":true,
        "extensions":[
          {"name":"flight","config":{"host":"0.0.0.0","port":50051}}
        ]}
    }}

volumes:
  cluster-pgdata:

services:
  trex-init:
    image: ghcr.io/ohdsi/trexsql:latest
    entrypoint: /usr/local/bin/trex-init
    environment:
      TREX_SECRETS_DIR: /shared
    volumes:
      - ./secrets:/shared
    restart: "no"

  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: mypass
      POSTGRES_DB: testdb
    volumes:
      - cluster-pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s

  node-1:
    image: ghcr.io/ohdsi/trexsql:latest
    ports:
      - 8001:8001
      - 5433:5432
    depends_on:
      trex-init:
        condition: service_completed_successfully
      postgres:
        condition: service_healthy
    env_file:
      - path: ./secrets/root.env
        required: false
      - path: ./secrets/derived.env
        required: false
    environment:
      <<: *swarm-config
      SWARM_NODE: node-1
      DATABASE_URL: postgres://postgres:mypass@postgres:5432/testdb
      BASE_PATH: /trex
      TREX_IDP_ENABLED: "true"

  node-2:
    image: ghcr.io/ohdsi/trexsql:latest
    depends_on:
      trex-init:
        condition: service_completed_successfully
      postgres:
        condition: service_healthy
    env_file:
      - path: ./secrets/root.env
        required: false
      - path: ./secrets/derived.env
        required: false
    environment:
      <<: *swarm-config
      SWARM_NODE: node-2
      DATABASE_URL: postgres://postgres:mypass@postgres:5432/testdb
```

Both Trex services get the same `SWARM_CONFIG` (via the `x-swarm-config`
anchor) and pick their identity with `SWARM_NODE`. There is no seed list:
every node uses the other nodes' `gossip_addr` as seeds, so each `gossip_addr`
must be unique and resolvable by its peers (`node-1:4200`, not `0.0.0.0:4200`).
`SCHEMA_DIR` comes from the image (`/usr/src/core/schema`), and every data node
runs the migrations against the shared database. Flight and gossip stay on the
compose network; only node-1's HTTP and pgwire ports are published.

## 3. Start the cluster

```bash
docker compose -f docker-compose.cluster.yml up -d
docker compose -f docker-compose.cluster.yml ps
```

Wait until both `node-1` and `node-2` are running and node-1's logs show the
HTTP server listening:

```bash
docker compose -f docker-compose.cluster.yml logs -f node-1
```

## 4. Verify the cluster

Connect to node-1's pgwire endpoint (the password is the one in its `pgwire`
config; the user name is not checked) and inspect the cluster:

```bash
PGPASSWORD='<PGWIRE_PASSWORD>' psql -h localhost -p 5433 -U trex -d main \
  -c "SELECT * FROM trex_db_nodes();"
```

Expected output (something like):

```
 node_id | node_name | gossip_addr  | data_node | status
---------+-----------+--------------+-----------+--------
 ...     | node-1    | node-1:4200  | true      | alive
 ...     | node-2    | node-2:4200  | true      | alive
```

## 5. Partition a table

Create and fill a table on node-1, then hash-partition it across the data
nodes. `trex_db_partition_table` moves the rows that are already in the local
table, so load the data first:

```sql
CREATE TABLE events AS
SELECT i AS event_id, i % 100 AS user_id, NOW() AS ts, '{"sample":true}'::JSON AS payload
  FROM range(0, 100000) t(i);

SELECT trex_db_partition_table(
  'events',
  '{"strategy":"hash","column":"user_id","partitions":2}'
);
```

The result names the row count and where the partitions went. Verify the
placement:

```sql
SELECT * FROM trex_db_partitions();
```

## 6. Run a distributed query

Turn on the distributed engine on node-1 — it succeeds only on a node with the
`scheduler` role:

```sql
SELECT trex_db_set_distributed(true);
```

Then run the aggregation through `trex_db_query`, which plans it across the
partitions:

```sql
SELECT * FROM trex_db_query('
  SELECT user_id, COUNT(*) AS n
    FROM events
   GROUP BY user_id
   ORDER BY n DESC
   LIMIT 10
');
```

Internally, node-1 sends fragments to each node over Arrow Flight and merges
the partial results. See
[Concepts → Query Pipeline → A distributed query](../concepts/query-pipeline)
for the sequence diagram.

## 7. Tear down

```bash
docker compose -f docker-compose.cluster.yml down -v
```

## What just happened

`SWARM_CONFIG` told each node which services to start and, through the other
nodes' `gossip_addr`, whom to gossip with. Once gossip converged, the `db`
extension knew both data nodes and their Flight endpoints, could place
partitions on them, and could plan cross-node aggregates through Arrow
Flight. The shared Postgres metadata DB ensured both nodes saw
the same plugin config and auth state.

## Next steps

- [SQL Reference → db](../sql-reference/db) for every distributed-query SQL
  function (partitioning, query admission, monitoring).
- [Concepts → Query Pipeline](../concepts/query-pipeline) for the planner /
  execution model.
- [Deployment → Distributed Mode](../deployment/distributed) for production
  guidance: data vs. non-data nodes, persistent catalogs per node, Flight TLS
  caveats.
