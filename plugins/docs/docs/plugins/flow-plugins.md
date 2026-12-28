---
sidebar_position: 5
---

# Flow Plugins

Flow plugins deploy workflow definitions to a [Prefect](https://www.prefect.io/) server. Each flow is registered as a Prefect deployment with Docker-based execution, concurrency limits, and tagging. Registration runs in the background during the plugin scan — server boot does not wait for Prefect.

:::note
No bundled plugin currently ships a `trex.flow` block — the examples below are
illustrative of the supported configuration.
:::

## Prerequisites

- A running Prefect server (set `PREFECT_API_URL`)
- A configured work pool (default: `default`, set with `PREFECT_POOL`)
- Docker images containing your flow code

## Configuration

```json
{
  "trex": {
    "flow": {
      "workQueue": "etl",
      "flows": [
        {
          "name": "etl-daily",
          "entrypoint": "flows/etl.py:daily_sync",
          "image": "my-registry.io/my-etl:1.2.0",
          "tags": ["etl", "daily"],
          "concurrencyLimitOptions": [
            { "tag": "etl-limit", "limit": "ETL_CONCURRENCY" }
          ]
        }
      ]
    }
  }
}
```

## Plugin-Level Fields

| Field | Type | Description |
|-------|------|-------------|
| `image` | string | Image *repository* for every flow in the plugin. When set, it **overrides** each flow's own `image`: the deployment uses `<image>:<PLUGINS_IMAGE_TAG>`, after the optional registry rewrite from `PLUGINS_FLOW_CUSTOM_REPO_IMAGE_CONFIG`. |
| `workQueue` | string | Prefect work queue for the plugin's deployments (default `default`). |
| `flows` | object[] | Flow definitions (below). |

## Flow Definition

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Flow and deployment name in Prefect |
| `entrypoint` | string | Python entrypoint (`path/to/file.py:function`) |
| `image` | string | Full image reference, used as-is (no tag appended). Only used when the plugin has no top-level `image`. |
| `workQueue` | string | Work queue for this deployment; overrides the plugin-level `workQueue` |
| `command` | string | Command for the Docker worker to run instead of the image's default `CMD` (set as `job_variables.command`) |
| `tags` | string[] | Prefect tags for filtering and organization |
| `concurrencyLimitOptions` | object[] | Tag concurrency limits to create/update |
| `parameter_openapi_schema` | object | OpenAPI schema for flow parameters |
| `concurrencyLimitName` | string | Deployment concurrency limit name (sent as `concurrency_options` with collision strategy `ENQUEUE`) |
| `concurrencyLimit` | number | Must be `> 0` for `concurrencyLimitName` to be applied |

Every deployment is created on the `PREFECT_POOL` work pool with
`enforce_parameter_schema: false` and Docker job variables for image, pull
policy, volumes and network.

### Concurrency Limit Options

Each entry in `concurrencyLimitOptions` creates or updates a Prefect concurrency limit:

| Field | Description |
|-------|-------------|
| `tag` | Concurrency limit tag name |
| `limit` | An environment variable name to read the limit from; if no such variable is set, the value itself is parsed as a number (falling back to `1`) |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PREFECT_API_URL` | *(required)* | Prefect server API URL. Flow plugins are skipped if unset |
| `PREFECT_HEALTH_CHECK` | `${PREFECT_API_URL}/health` | Health check endpoint to wait for before deployment |
| `PREFECT_POOL` | `default` | Worker pool name |
| `PLUGINS_IMAGE_TAG` | `latest` | Docker image tag appended to the plugin-level `image` |
| `PLUGINS_PULL_POLICY` | `IfNotPresent` | Docker image pull policy |
| `PREFECT_DOCKER_VOLUMES` | `[]` | JSON array of Docker volume mounts |
| `PREFECT_DOCKER_NETWORK` | *(empty)* | Docker network for flow containers |
| `PLUGINS_FLOW_CUSTOM_REPO_IMAGE_CONFIG` | `{}` | JSON with `current` and `new` keys; replaces `current` with `new` in the plugin-level `image` |

## Deployment Sequence

```mermaid
sequenceDiagram
    participant S as trexsql Server
    participant P as Prefect API

    S->>P: Wait for /health (poll every 3s)
    loop Until the pool exists
        S->>P: GET /work_pools/{pool}
    end

    loop Each flow
        S->>P: POST /flows/ {name}
        P-->>S: flow_id

        opt concurrencyLimitOptions
            S->>P: Create/update concurrency limits
        end

        S->>P: POST /deployments/ {flow_id, work_pool_name, work_queue_name, entrypoint, job_variables, tags}
        P-->>S: deployment_id
    end
```

## Querying Registered Flows

After deployment, successfully registered flows are available via GraphQL
(`image` is the resolved image reference):

```graphql
query {
  registeredFlows {
    name
    entrypoint
    image
    tags
  }
}
```

## Complete Example

```json
{
  "name": "@trex/my-workflows",
  "version": "1.0.0",
  "trex": {
    "flow": {
      "image": "ghcr.io/myorg/workflows",
      "flows": [
        {
          "name": "data-sync",
          "entrypoint": "flows/sync.py:run",
          "tags": ["sync", "scheduled"],
          "concurrencyLimitOptions": [
            { "tag": "sync-limit", "limit": "3" }
          ]
        },
        {
          "name": "report-generator",
          "entrypoint": "flows/reports.py:generate",
          "tags": ["reports"]
        }
      ]
    }
  }
}
```
