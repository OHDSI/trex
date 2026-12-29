# Federated resource access

Set TREX_FEDERATION_RESOURCES to a JSON object keyed by enabled provider ID. Access is disabled by default.

```json
{"example":{"issuer":"https://id.example.org","endpoint":"https://api.example.org/me/groups","tokenEndpoint":"https://id.example.org/token"}}
```

Use only trusted JSON endpoints that never echo credentials. The issuer must exactly match the registered provider. HTTPS is required except for the local Docker mock on host.docker.internal port 8000.

Send a service-role authenticated POST to /trex/admin/federation/resource with `{"providerId":"example","userId":"<local user ID>","query":"page=1"}`. Trex performs a GET with the linked account's bearer token and follows no redirects. It can refresh expired credentials once. The backend receives the upstream JSON as `{"status":200,"data":...}` or `{"status":404,"data":null}`. Treat HTTP errors as unavailable data. The caller handles pagination and access decisions.
