---
sidebar_position: 5
---

# Storage API

Trex bundles a fork of [Supabase Storage](https://github.com/supabase/storage)
as a plugin (`@trex/storage`). It exposes an S3-compatible object-storage
surface plus a richer "bucket / object" REST API used by the Supabase JS / CLI
clients.

The storage plugin runs as an edge-function worker. The core server proxies
`${BASE_PATH}/storage/v1/*` to the worker, rewriting paths to `/storage-api/*`
before the worker sees them.

## Endpoint

```
${BASE_PATH}/storage/v1/*
```

With the default `BASE_PATH=/trex`, that's `/trex/storage/v1/*`.

## Authentication

The storage worker verifies the JWT itself (HS256, signed with
`STORAGE_JWT_SECRET`, which defaults to `PGRST_JWT_SECRET`) and applies its own
row-level security model on the storage tables (`storage.buckets`,
`storage.objects`). Pass the access token as a Bearer header, or as an
`apikey` header, which the worker promotes to `Authorization: Bearer` when no
`Authorization` header is present:

```
Authorization: Bearer <jwt>
```

Anon and service-role keys work the same way (see [APIs → Auth](auth)).
New-format `sb_publishable_` / `sb_secret_` keys are swapped for the legacy
anon / service-role JWT by the core proxy before the worker sees them. Public
bucket downloads and signed-URL requests need no token.

## Buckets

| Method | Path | Description |
|--------|------|-------------|
| GET | `/bucket` | List buckets the caller can see. |
| POST | `/bucket` | Create a bucket. Body: `{ name, id?, public?, file_size_limit?, allowed_mime_types? }`. |
| GET | `/bucket/:bucket_id` | Get bucket metadata. |
| PUT | `/bucket/:bucket_id` | Update bucket settings (public flag, size limits, allowed mime types). |
| DELETE | `/bucket/:bucket_id` | Delete a bucket (it must be empty). |
| POST | `/bucket/:bucket_id/empty` | Remove every object in the bucket. |

## Objects

| Method | Path | Description |
|--------|------|-------------|
| POST | `/object/:bucket/*` | Upload an object. Body is the raw object content; `Content-Type` sets the stored MIME. |
| PUT | `/object/:bucket/*` | Replace an existing object. |
| GET | `/object/:bucket/*` | Download an object (auth required). |
| GET | `/object/authenticated/:bucket/*` | Download with auth required, regardless of bucket public flag. |
| GET | `/object/public/:bucket/*` | Download from a public bucket (no auth). |
| HEAD | `/object/:bucket/*`, `/object/authenticated/:bucket/*`, `/object/public/:bucket/*` | Object headers without the body. |
| GET | `/object/info/:bucket/*` | Object metadata (also `/object/info/authenticated/...` and `/object/info/public/...`). |
| DELETE | `/object/:bucket/*` | Delete an object. |
| DELETE | `/object/:bucket` | Delete several objects. Body: `{ prefixes: [...] }`. |
| POST | `/object/copy` | Copy an object. Body: `{ bucketId, sourceKey, destinationKey, destinationBucket?, metadata?, copyMetadata? }`. |
| POST | `/object/move` | Move an object. Body: `{ bucketId, sourceKey, destinationKey, destinationBucket? }`. |
| POST | `/object/list/:bucket` | List objects in a bucket. Body: `{ prefix, limit?, offset?, search?, sortBy? }`. |
| POST | `/object/list-v2/:bucket` | Search objects under a prefix (cursor-based listing). |

The core proxy fills in `{ "prefix": "", "limit": 100, "offset": 0 }` when the
Supabase CLI sends `POST /object/list/...` with an empty body.

### Signed URLs

| Method | Path | Description |
|--------|------|-------------|
| POST | `/object/sign/:bucket/*` | Create a time-limited signed download URL. Body: `{ expiresIn }` (seconds). |
| POST | `/object/sign/:bucket` | Create signed URLs for several objects. Body: `{ expiresIn, paths: [...] }`. |
| GET | `/object/sign/:bucket/*?token=…` | Download through a signed URL. |
| POST | `/object/upload/sign/:bucket/*` | Create a signed *upload* URL. |
| PUT | `/object/upload/sign/:bucket/*?token=…` | Upload through a signed upload URL. |

## S3-compatible API

Trex Storage exposes an S3-compatible surface at:

```
${BASE_PATH}/storage/v1/s3
```

It supports bucket operations (`ListBuckets`, `CreateBucket`, `HeadBucket`,
`GetBucket*`, `DeleteBucket`) and `PutObject`, `GetObject`, `HeadObject`,
`DeleteObject`, `ListObjects`/`ListObjectsV2`, `CopyObject`, and multipart
upload (`CreateMultipartUpload`, `UploadPart`, `UploadPartCopy`,
`CompleteMultipartUpload`, `AbortMultipartUpload`, `ListMultipartUploads`,
`ListParts`).

Requests are SigV4-signed. The plugin does not pass static S3 access keys to
the worker, so use session-token mode: access key ID = the tenant id
(`STORAGE_TENANT_ID`, default `storage-single-tenant`), secret key = the
worker's anon key (set to the storage JWT secret by the plugin's env), session
token = a user JWT, region = `STORAGE_S3_REGION` (default `local`).

## TUS resumable uploads

For chunked uploads of large files, Trex Storage implements the
[TUS protocol](https://tus.io/) at:

```
${BASE_PATH}/storage/v1/upload/resumable
```

Use a TUS-compatible client (e.g. `tus-js-client`).

## Image transformation

Not available. The plugin sets `ENABLE_IMAGE_TRANSFORMATION=false` in the
worker env, so the `/render/image/*` routes are not registered. The
Supabase-CLI-compatible `GET /v1/projects/:ref/config/storage` endpoint always
reports `imageTransformation.enabled: false`; `PATCH`/`PUT` echo the requested
value back but do not change the worker.

## Health check

```
GET ${BASE_PATH}/storage/v1/status
GET ${BASE_PATH}/storage/v1/health
```

`/status` returns an empty `200`. `/health` is answered by the worker shell
without starting the storage app: `{"status":"ok","runtime":"deno-edge","initialized":<bool>}`.
If the plugin isn't loaded, every `/storage/v1/*` route returns `503`.

## Configuration

The worker only sees the env vars declared in the plugin's `package.json`. The
container variables it maps through:

| Variable | Default | Description |
|----------|---------|-------------|
| `STORAGE_BACKEND` | `file` | Where objects are kept: `file` (local disk) or `s3`. |
| `STORAGE_FILE_BACKEND_PATH` | `/tmp/storage` | Disk path for the file backend. The compose files set it to `/usr/src/data/storage`, on the `storage-data` volume. |
| `STORAGE_FILE_SIZE_LIMIT` | `52428800` (50 MiB) | Per-object byte cap. The core proxy uses the same value as its request-body limit. |
| `STORAGE_JWT_SECRET` | `PGRST_JWT_SECRET` | Secret used to verify JWTs. |
| `STORAGE_S3_BUCKET` | `local` | S3 bucket that holds all objects. For the file backend, the top-level directory under the backend path. |
| `STORAGE_S3_REGION` | `local` | Region of the S3 bucket, and the region clients sign requests to `/s3` with. |
| `STORAGE_S3_ENDPOINT` | AWS | Endpoint of another S3-compatible service. |
| `STORAGE_S3_FORCE_PATH_STYLE` | `false` | Set to `true` for services that need path-style bucket URLs. |
| `STORAGE_TENANT_ID` | `storage-single-tenant` | Single-tenant id. |

With `STORAGE_BACKEND=s3`, credentials come from `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` (plus `AWS_SESSION_TOKEN`), or from the container's IAM
role when those are unset. The role needs `s3:GetObject`, `s3:PutObject`,
`s3:DeleteObject`, `s3:ListBucket`, `s3:AbortMultipartUpload` and
`s3:ListMultipartUploadParts`. Changing the backend does not move existing
objects.

Storage runs its own migrations into the `storage` schema when the worker
first starts, then grants the API roles access to it. `service_role` can read
and write every table; `anon` and `authenticated` reach only the rows that your
row-level security policies allow.

## Compatibility

The plugin is API-compatible with upstream Supabase Storage at the wire level.
The Supabase JS client (`@supabase/supabase-js` → `.storage.from(...)`)
works unmodified against a Trex deployment.

## Next steps

- [APIs → Edge Functions](functions) — invoke edge functions that read or
  write storage objects.
- [APIs → Auth](auth) — the JWT model that storage authorization runs on.
