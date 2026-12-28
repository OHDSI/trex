---
sidebar_position: 1
---

# Deploy in 5 minutes

This walkthrough takes you from zero to a running Trex stack with an admin
account, a working GraphQL endpoint, and a SQL session into the analytical
engine. It assumes you have **Docker** and **`psql`** (or any Postgres client)
installed.

## 1. Clone and start the stack

```bash
git clone https://github.com/OHDSI/trex.git
cd trex
docker compose up -d
```

The first run pulls the images and starts several services — the one-shot
key generator (`trex-init`, which writes `./secrets/root.env` and
`./secrets/derived.env` and exits), Postgres 16, the data node (`trex-data`),
the API/GraphQL/MCP/pgwire server (`trex-server`, which also serves the REST API
and Realtime in-process), and the Studio sidecar. The server's healthcheck
allows up to a minute of start-up before it reports healthy.

```bash
docker compose ps
```

You should see `postgres`, `trex-data`, `trex-server` and `studio` in
`running (healthy)` state, and `trex-init` exited with code 0.

## 2. Log in as the admin user

Self-registration is **disabled by default**. A default admin account is
seeded on first boot (`core/schema/V2__seed_default_admin.sql`):

- **Email:** `admin@trex.local`
- **Password:** `password`

Open the admin UI:

```
http://localhost:8001/plugins/trex/web/
```

(`http://localhost:8001/` redirects there.) Log in with those credentials.
**Change the default password** on your **Profile** page right away — the
seeded credentials are well-known.

Native email/password login only works because the compose file sets
`TREX_IDP_ENABLED: "true"` on `trex-server`; without it every native login
endpoint answers `403`.

:::tip
To let other users sign up themselves, set `auth.selfRegistration` to `true`
(admin UI: **Admin → Auth → Settings**, or `disable_signup: false` through the
management API's auth config). It's off by default so a fresh deployment isn't
open to public registration.
:::

## 3. Try the GraphQL endpoint

Enable GraphiQL by setting `ENABLE_GRAPHIQL=true` under the `trex-server`
service's `environment:` block in `docker-compose.yml`, then recreate it:

```yaml
# docker-compose.yml
services:
  trex-server:
    environment:
      ENABLE_GRAPHIQL: 'true'
```

```bash
docker compose up -d trex-server
```

Then open:

```
http://localhost:8001/trex/graphiql
```

Try a simple query against the auto-generated schema:

```graphql
query {
  allUsers(first: 5) {
    nodes {
      id
      email
      role
      createdAt
    }
  }
}
```

GraphiQL runs as whoever the request authenticates as — the session cookie
from the web UI login works — so as the admin you should see your admin user.

## 4. Connect to the analytical engine via psql

The pgwire endpoint is published on host port `5433`, but pgwire refuses to
start without a password and the shipped `SWARM_CONFIG` sets none. Choose one,
set it as `PGWIRE_PASSWORD` in `.env`, and refer to it in
the `pgwire` entry of the `server` node in `docker-compose.yml`:

```json
{"name":"pgwire","config":{"host":"0.0.0.0","port":5432,"password":"${PGWIRE_PASSWORD}"}}
```

and recreate both nodes (they share the `x-swarm-config` anchor):

```bash
docker compose up -d trex-data trex-server
```

Then connect — the password is the one you set; the user name is not checked:

```bash
PGPASSWORD='<PGWIRE_PASSWORD>' psql -h localhost -p 5433 -U trex -d main
```

Once connected, try a federated query:

```sql
-- attach a remote Postgres; the engine runs inside the compose network,
-- so the metadata Postgres is reachable as postgres:5432
ATTACH 'postgresql://postgres:mypass@postgres:5432/testdb' AS pg (TYPE postgres);

-- query across both Trex storage and the attached Postgres
SELECT * FROM pg.public.<some_table> LIMIT 10;
```

For a deeper federation example, see
[Quickstart: Federate a Postgres database](federate-postgres).

## 5. Issue an API key for code access

Back in the admin UI, open your **Profile** page and its **API Keys** tab
(shown to admins) and create a key. Copy the `trex_…` value — it is only shown
once, and you'll need it for MCP or any server-to-server integration. (The CLI
uses a separate `sbp_…` access token — see
[Quickstart: Connect with the CLI](connect-with-cli).)

```bash
# example: hit the MCP server with the new key
curl -X POST http://localhost:8001/trex/mcp \
  -H "Authorization: Bearer trex_…" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

## What just happened

The compose file started several services: `trex-init` (generated the root
key and its derived secrets), Postgres (auth + plugin metadata), the
`trex-data` node (the analytical engine + Arrow Flight transport; it also ran
the schema migrations), the `trex-server` node (everything else — GraphQL,
auth, MCP, pgwire, the in-process REST API and Realtime, the edge-function
runtime, and the plugin loader), plus Studio. Inside the Trex nodes, the Rust
binary loaded every SQL extension out of `EXTENSION_DIR`, the `db` extension
started the services listed for that node in `SWARM_CONFIG`, and the `trexas`
HTTP server brought up the Deno-based core management application. See
[Concepts → Architecture](../concepts/architecture) for the full picture.

## Next steps

- **Explore data**: [Quickstart: Federate a Postgres database](federate-postgres).
- **Build something**: [Tutorial: Build a plugin](../tutorials/build-a-plugin).
- **Use the CLI**: [Quickstart: Connect with the CLI](connect-with-cli).
- **Scale out**: [Quickstart: Run a distributed cluster](distributed-cluster).
- **Production deploy**: [Deployment → Docker Compose](../deployment/docker)
  and [Deployment → Environment](../deployment/environment).
