---
sidebar_position: 3
---

# Distributed Mode

Distributed deployment runs Trex across multiple nodes for horizontal scale.
Membership uses a gossip protocol; data movement uses Arrow Flight SQL. This
page covers production guidance — for a hands-on walkthrough see
[Quickstart: Run a distributed cluster](../quickstarts/distributed-cluster).

:::info
The default `docker-compose.yml` is already a two-node cluster: a data node
(`trex-data`, Flight only) and a non-data node (`trex-server`, `trexas` +
`pgwire`) whose connection pool opens remote sessions on the data node. Spreading
*data* over several nodes (partitioned tables, distributed queries) is opt-in,
and the planner / shuffle / partitioning subsystem is still maturing; validate
it on representative workloads before committing.
:::

## Topology

A typical production topology:

```mermaid
flowchart TD
    LB["Load balancer (HTTPS)"] --> Coord1["Coordinator (Node 1)<br/>trexas + pgwire + flight"]
    LB --> Coord2["Coordinator (Node 2)<br/>trexas + pgwire + flight"]

    Coord1 -.->|gossip| Coord2
    Coord1 -.->|gossip| Worker1
    Coord1 -.->|gossip| Worker2
    Coord2 -.->|gossip| Worker1
    Coord2 -.->|gossip| Worker2

    Coord1 <-->|Flight| Worker1["Worker (Node 3)<br/>flight + engine"]
    Coord1 <-->|Flight| Worker2["Worker (Node 4)<br/>flight + engine"]
    Coord2 <-->|Flight| Worker1
    Coord2 <-->|Flight| Worker2

    Coord1 --> PG[("Shared Postgres<br/>auth + plugin metadata")]
    Coord2 --> PG
```

Roles:

- **Coordinators** run `trexas` (the HTTP server) and `pgwire`. They accept
  client connections, plan queries, and dispatch fragments to workers via
  Flight. A coordinator with `"data_node": false` holds no data itself: its
  connection pool opens remote sessions on the data nodes, and it skips the
  core schema migrations.
- **Workers** are data nodes (`"data_node": true`, the default) running `flight`
  and the engine. They hold partitions, execute scan / filter /
  partial-aggregate fragments, and stream Arrow batches back to the
  coordinator.
- **Distributed-engine roles** are separate from the above: each node's `roles`
  (default `["executor"]`) may include `scheduler`, and
  `trex_db_set_distributed(true)` only succeeds on a node that has it.
- **Shared Postgres** stores auth, plugin metadata, and configuration. Every
  coordinator points at the same `DATABASE_URL`.

Small clusters (2-4 nodes) often colocate coordinator + worker on every node.
Larger clusters split them so coordinators scale with HTTP / pgwire traffic
and workers scale with data volume.

## SWARM_CONFIG

Each node receives the *same* `SWARM_CONFIG` JSON describing the whole
cluster, plus a per-node `SWARM_NODE` env var that picks its identity:

```json
{
  "cluster_id": "prod",
  "nodes": {
    "coord-1": {
      "gossip_addr": "coord-1.internal:4200",
      "data_node": false,
      "roles": ["scheduler"],
      "extensions": [
        {"name":"trexas","config":{"host":"0.0.0.0","port":8001, "...": "..."}},
        {"name":"pgwire","config":{"host":"0.0.0.0","port":5432,"password":"<from your secret store>"}}
      ]
    },
    "coord-2": { "...": "same shape, gossip_addr coord-2.internal:4200" },
    "worker-1": {
      "gossip_addr": "worker-1.internal:4200",
      "extensions": [
        {"name":"flight","config":{"host":"0.0.0.0","port":50051}}
      ]
    }
  }
}
```

A node keeps this configuration to itself: peers and `trex_db_services()` see
only [selected fields](../sql-reference/db#trex_db_services) of each service,
not passwords, tokens or connection strings. During a rolling upgrade, nodes
that still run an earlier version publish the whole service config until they
are upgraded.

There is no per-node seed list. Every node uses the `gossip_addr` of every
*other* node in the map as its seeds, so:

- each `gossip_addr` must be unique (the config is rejected otherwise), and
- its host must be resolvable and reachable by the peers — services bound to
  `0.0.0.0` are advertised to the cluster under the node's gossip host, so a
  `gossip_addr` of `0.0.0.0:4200` would make peers dial themselves.

Nodes can start in any order; gossip converges once peers come up. The full
set of keys and service configs is listed in
[Environment → Cluster](environment#cluster-swarm_config).

:::note
Flight binds `50051` in the repo's compose files (the orchestrator's default,
if `port` is omitted, is `8815`). Most stacks use gossip port `4200`;
`docker-compose.pg-trex.yml` is the exception and uses `7946`.
:::

## TLS for Flight

Setting `cert_path`, `key_path` and `ca_cert_path` in a `flight` entry starts
that node's Flight server with **mutual** TLS: it presents `cert_path` /
`key_path` and only accepts clients whose certificate chains to `ca_cert_path`.

:::warning
trex's own inter-node Flight client does not yet connect with TLS (the mTLS
connect path in `plugins/db/src/flight_client.rs` is only exercised by tests),
and the cluster-level `tls` / per-node `tls` keys in `SWARM_CONFIG` are parsed
but not used. Enabling TLS on a node that other trex nodes query will
therefore break those queries. Until that lands, keep Flight and gossip on a
private network (a compose / VPC network, or a service mesh that provides
mTLS) rather than relying on Flight TLS.
:::

## Persistent catalogs

Set `DATABASE_PATH` on each worker so its partition state survives restarts:

```yaml
environment:
  DATABASE_PATH: /data/trex.db
volumes:
  - worker-1-data:/data
```

A worker's catalog is its identity from the planner's perspective — restarting
a worker with a fresh catalog effectively wipes its partitions, and
`trex_db_query` fails for the affected tables until they are loaded and
partitioned again.
Make `/data` durable.

## Rolling restarts

Gossip (chitchat, 500 ms gossip interval, default failure detector) handles
transient node loss. For low-impact rolling restarts:

1. **Coordinators** can be cycled freely as long as the load balancer drains
   in-flight HTTP connections before SIGTERM. pgwire connections are not
   gracefully drained — clients will see a connection drop and must
   reconnect.
2. **Workers** holding partitions: drain by setting `data_node = false` on
   the worker before stopping it. That publishes `data_node = false` to gossip
   and withdraws the node's tables from the cluster catalog:

   ```sql
   -- on the worker's pgwire endpoint
   SELECT trex_db_set('data_node', 'false');
   ```

   Wait for `trex_db_query_status()` to show no in-flight queries on that
   node, then stop it. After restart the node publishes the `data_node` value
   from its `SWARM_CONFIG` entry again.

## Observability

Three SQL functions cover the distributed surface:

- `trex_db_nodes()` — gossip view of the cluster.
- `trex_db_cluster_status()` — aggregate query / memory / queue stats.
- `trex_db_metrics()` — per-metric values for Prometheus-style scraping.

Plumb these through a periodic job into your metrics store. The admin UI's
**Services** page reads the first two through the GraphQL `trexNodes` /
`trexClusterStatus` queries. `SWARM_LOG_LEVEL` (`ERROR` … `TRACE`, default
`INFO`) controls the `db` extension's own logging.

## Sizing guidance

These are starting points, not load-tested guarantees:

| Workload | Coordinators | Workers | Notes |
|----------|--------------|---------|-------|
| < 100 GB, < 10 QPS | 1 (colocated) | 0 | Single-node; distributed not needed. |
| 100 GB - 1 TB, < 50 QPS | 1 | 2-3 | Split coord/worker; partition by ingestion key. |
| 1 - 10 TB, mixed | 2 (HA) | 4-8 | Private network for Flight; consider per-AZ workers. |
| 10+ TB | 2-3 | 8+ | Custom sizing; reach out / file a tracking issue. |

Memory rules of thumb: workers should have 4-8x the partition's typical
working-set size. Coordinators are mostly idle (planner + gossip) until
queries fan out — 4-8 GB is plenty for small clusters.

## Production checklist

- [ ] Shared Postgres is HA (RDS Multi-AZ, Cloud SQL HA, or self-managed Patroni).
- [ ] Persistent volumes for every worker's `DATABASE_PATH`.
- [ ] Flight and gossip ports reachable only on a private network (see
      [TLS for Flight](#tls-for-flight)).
- [ ] A `password` on every `pgwire` service entry (pgwire will not start
      without one).
- [ ] HTTPS load balancer in front of coordinators.
- [ ] Backup strategy: `trex` catalogs aren't currently backed up by `pg_dump`
      — back up the worker volumes directly, or replicate critical data into
      Postgres with the `etl` extension.
- [ ] Metrics scraping: `trex_db_metrics()` polled into Prometheus / cloud
      monitoring.
- [ ] Alerts on `trex_db_nodes()` showing nodes with `status != 'alive'`.

## Next steps

- [Quickstart: Run a distributed cluster](../quickstarts/distributed-cluster) for
  a working two-node compose file.
- [SQL Reference → db](../sql-reference/db) for every distributed-query
  function.
- [Concepts → Query Pipeline](../concepts/query-pipeline) for how queries
  flow across nodes.
