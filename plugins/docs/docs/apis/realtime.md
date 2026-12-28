---
sidebar_position: 7
---

# Realtime API

Trex ships a native, in-process Realtime server that speaks the
Phoenix-channels protocol used by Supabase Realtime. It runs inside the core
server — there is no separate Realtime container. Clients get three
capabilities:

- **Broadcast** — low-latency pub/sub messaging between clients on a topic.
- **Presence** — track who is currently subscribed to a topic.
- **Postgres changes** — subscribe to `INSERT` / `UPDATE` / `DELETE` on a table
  via logical replication.

The `@supabase/supabase-js` client (`.channel(...)`) works unmodified against a
Trex deployment.

## Endpoints

With the default `BASE_PATH=/trex`:

| Method | Path | Description |
|--------|------|-------------|
| WS | `/trex/realtime/v1/websocket` | Phoenix-channels WebSocket. |
| POST | `/trex/realtime/v1/api/broadcast` | Inject a broadcast over HTTP. |
| GET | `/trex/realtime/v1/health` | Health check (`{"status":"ok"}`, or `503` when disabled). |

Set `TREX_REALTIME_DISABLED=true` to turn the whole subsystem off — the
WebSocket endpoint is not served, the replication pipeline is not started, and
the HTTP endpoints return `503`.

## Authentication

Realtime uses the same JWT access tokens as the rest of the platform
(see [APIs → Auth](auth)).

- **WebSocket:** pass the token as a query parameter — `?apikey=<jwt>` or
  `?token=<jwt>`. A missing or invalid token fails the upgrade with
  `403 Forbidden`. New-format `sb_publishable_` / `sb_secret_` keys are
  accepted too. A `phx_join` may carry a newer token in `access_token`, as
  `supabase-js` does for a signed-in user. You can refresh the token on a live
  connection by sending an `access_token` message; an invalid token closes that
  channel.
- **HTTP broadcast:** pass `Authorization: Bearer <jwt>` or an `apikey` header;
  a missing or invalid credential returns `401`.

Clients must send a `phoenix` `heartbeat` at least every 90 seconds or the
socket is closed. A client that falls more than 4 MB behind is disconnected.

The token belongs to the connection, so a new one applies to every channel on it:
private channels are authorized again and those no longer allowed are closed.
When the token expires, all channels are closed; the socket stays open so the
client can send a new token and join again. A channel closed by the server gets a
`system` message with the reason, then `phx_close`.

### Private channels

A channel is private when joined with `config.private: true`. Private and public
channels of the same name are separate: messages and presence of one never reach
the other, so every sender has to use the same setting as the receivers.

Access is decided by the row-level security policies on `realtime.messages`,
which has RLS enabled and no policies at first, so **private channels are denied
until you add some**. The check impersonates the token's role, which must be
`authenticated`, `anon`, or `service_role`; any other role is denied. A role with
`BYPASSRLS`, which Trex gives `service_role`, is always allowed.

| Action | Policy | `extension` |
|--------|--------|-------------|
| Join and receive broadcasts | `SELECT` | `broadcast` |
| Send broadcasts (WebSocket or HTTP) | `INSERT` | `broadcast` |
| See presence | `SELECT` | `presence` |
| `track` presence | `INSERT` | `presence` |

In a policy, `realtime.topic()` is the channel name and
`current_setting('request.jwt.claims', true)::jsonb` holds the token's claims:

```sql
-- Signed-in users may use the "lobby" channel, including presence.
CREATE POLICY "lobby read" ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() = 'lobby');
CREATE POLICY "lobby write" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (realtime.topic() = 'lobby');

-- Each user may listen on their own "user:<id>" channel, but not send.
CREATE POLICY "own channel read" ON realtime.messages
  FOR SELECT TO authenticated
  USING (
    extension = 'broadcast'
    AND realtime.topic() =
      'user:' || (current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
  );
```

If you create partitions or child tables of `realtime.messages` yourself, enable
RLS on them too.

## Features

### Broadcast

Send ephemeral messages to everyone subscribed to a topic. Honors
`broadcast.self` (echo to sender) and `broadcast.ack` (reply with an
acknowledgement). Messages can also be injected over the HTTP endpoint (set
`"private": true` on a message to require WRITE permission on its topic;
unauthorized messages are dropped silently) or from the database, by inserting a
row with `extension = 'broadcast'` into `realtime.messages`, which is streamed out
over logical replication:

```sql
SELECT realtime.send('{"x": 1}'::jsonb, 'cursor', 'room1', false); -- public channel
SELECT realtime.send('{"x": 1}'::jsonb, 'cursor', 'room1');        -- private channel
```

The row's `private` column selects the channel. It defaults to `true` in
`realtime.send` / `realtime.send_binary` and to `false` in a plain `INSERT`.

Both functions run with the caller's rights. The table owner and roles with
`BYPASSRLS` can always send. `anon` and `authenticated` need an `INSERT` policy,
for public messages as well; without one the message is dropped with a warning and
the calling statement continues. To send from a trigger that fires for those
roles, make the trigger function `SECURITY DEFINER`, or allow it explicitly:

```sql
CREATE POLICY "public sends" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (private = false);
```

Rows in `realtime.messages` older than three days are
deleted at startup.

### Presence

Track membership of a topic in memory. Joining a channel returns the current
`presence_state`; `track` / `untrack` produce `presence_diff` events. The
presence key is `config.presence.key` if set, otherwise the token's `sub`, or a
random id. On a private channel, `track` without permission is answered with an
error reply.

:::note
Presence state is per-process and in-memory. In a multi-instance deployment,
presence is not shared across instances.
:::

### Postgres changes

Subscribe to row changes on a specific table via logical replication:

```js
channel.on(
  "postgres_changes",
  { event: "INSERT", schema: "public", table: "todos", filter: "user_id=eq.1" },
  (payload) => console.log(payload.new),
);
```

- You must name a concrete `table` — **schema-wide subscriptions (`table: "*"`)
  are not supported** and are rejected at join time.
- `event` may be `INSERT`, `UPDATE`, `DELETE`, or `*`.
- `filter` supports the `column=op.value` form (e.g. `id=eq.1`).
- Changes are read from the logical replication slot `trex_realtime` on the
  `supabase_realtime` publication, which is created empty. Add a table to it
  before subscribing:

  ```sql
  ALTER PUBLICATION supabase_realtime ADD TABLE public.todos;
  ```

## Client example

```js
import { createClient } from "@supabase/supabase-js";

// URL host serves /trex/realtime/v1/websocket
const supabase = createClient(URL, ANON_KEY);

const channel = supabase
  .channel("room1", { config: { broadcast: { self: true } } })
  .on("broadcast", { event: "cursor" }, ({ payload }) => console.log(payload))
  .on("presence", { event: "sync" }, () => console.log(channel.presenceState()))
  .on(
    "postgres_changes",
    { event: "INSERT", schema: "public", table: "todos" },
    (p) => console.log(p.new),
  )
  .subscribe(async (status) => {
    if (status === "SUBSCRIBED") {
      await channel.track({ online_at: new Date().toISOString() });
      channel.send({ type: "broadcast", event: "cursor", payload: { x: 1, y: 2 } });
    }
  });
```

Broadcast over HTTP (no WebSocket needed):

```bash
curl -X POST "$HOST/trex/realtime/v1/api/broadcast" \
  -H "apikey: $JWT" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"topic":"room1","event":"cursor","payload":{"x":1}}]}'
# -> 202 {}
```

## Compatibility notes

- JSON frames only (no binary/msgpack).
- Presence is single-process (in-memory).
- Schema-wide `postgres_changes` subscriptions are not supported; name the table.

## Next steps

- [APIs → Auth](auth) — the JWT model Realtime authorizes against.
- [APIs → REST](rest) — the data API that postgres_changes reflects.
