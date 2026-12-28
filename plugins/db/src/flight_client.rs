use std::sync::{Arc, Once, RwLock};

use arrow::array::RecordBatch;
use arrow::datatypes::SchemaRef;
use arrow_flight::decode::FlightRecordBatchStream;
use arrow_flight::flight_service_client::FlightServiceClient;
use arrow_flight::{Action, Ticket};
use futures::TryStreamExt;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Identity};

use crate::logging::SwarmLogger;

/// rustls 0.23+ requires a CryptoProvider be installed before any TLS handshake.
/// Both `ring` and `aws-lc-rs` features can be linked transitively, so the
/// auto-selection panics with "Could not automatically determine the
/// process-level CryptoProvider". We install `ring` explicitly. Mirrors the
/// pattern in plugins/etl/src/etl_start.rs.
static CRYPTO_INIT: Once = Once::new();

fn ensure_crypto_provider() {
    CRYPTO_INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// TLS material this node presents when dialing peer Flight servers.
///
/// PEM bytes are read once at startup (`client_tls_from_cluster`) so a bad
/// path fails loudly at boot instead of on every query.
#[derive(Clone)]
pub struct ClientTlsSettings {
    ca_pem: Vec<u8>,
    /// (cert PEM, key PEM) for mutual TLS. `None` = server-auth only.
    identity: Option<(Vec<u8>, Vec<u8>)>,
}

impl std::fmt::Debug for ClientTlsSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientTlsSettings")
            .field("has_identity", &self.identity.is_some())
            .finish()
    }
}

impl ClientTlsSettings {
    /// Load the CA used to verify peers and, optionally, this node's client
    /// certificate/key pair. Files are read in cert, key, CA order.
    pub fn from_files(ca_cert_path: &str, identity: Option<(&str, &str)>) -> Result<Self, String> {
        let identity = match identity {
            Some((cert_path, key_path)) => {
                let cert = std::fs::read(cert_path)
                    .map_err(|e| format!("Failed to read client certificate {cert_path}: {e}"))?;
                let key = std::fs::read(key_path)
                    .map_err(|e| format!("Failed to read client key {key_path}: {e}"))?;
                Some((cert, key))
            }
            None => None,
        };
        let ca_pem = std::fs::read(ca_cert_path)
            .map_err(|e| format!("Failed to read CA certificate {ca_cert_path}: {e}"))?;
        Ok(Self { ca_pem, identity })
    }

    pub fn has_identity(&self) -> bool {
        self.identity.is_some()
    }

    fn tonic_config(&self) -> ClientTlsConfig {
        let mut cfg = ClientTlsConfig::new().ca_certificate(Certificate::from_pem(&self.ca_pem));
        if let Some((cert, key)) = &self.identity {
            cfg = cfg.identity(Identity::from_pem(cert, key));
        }
        cfg
    }
}

/// Process-wide client TLS config for node-to-node Flight traffic. Set once at
/// extension init from SWARM_CONFIG; `None` means plaintext (the default).
static CLIENT_TLS: RwLock<Option<Arc<ClientTlsSettings>>> = RwLock::new(None);

pub fn set_client_tls(settings: Option<ClientTlsSettings>) {
    let mut guard = CLIENT_TLS.write().unwrap_or_else(|e| e.into_inner());
    *guard = settings.map(Arc::new);
}

pub fn client_tls() -> Option<Arc<ClientTlsSettings>> {
    CLIENT_TLS.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// File paths for the client TLS config, resolved from SWARM_CONFIG.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientTlsPaths {
    pub ca_cert: String,
    pub cert: Option<String>,
    pub key: Option<String>,
}

/// Decide whether (and with which files) this node dials peers over TLS.
///
/// - CA: cluster `tls.ca_cert`, else this node's flight service `ca_cert_path`.
/// - Identity: node `tls.cert`/`tls.key`, else the flight service
///   `cert_path`/`key_path` (the server certificate doubles as the client
///   certificate, so if it carries an extendedKeyUsage it must include
///   clientAuth).
///
/// Client TLS is on iff a CA is found. Empty strings count as unset.
pub fn resolve_client_tls_paths(
    cluster: &crate::config::ClusterConfig,
    node: &crate::config::NodeConfig,
) -> Option<ClientTlsPaths> {
    fn non_empty(s: Option<&str>) -> Option<String> {
        s.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    }
    let flight = node
        .extensions
        .iter()
        .find(|e| e.name == "flight")
        .and_then(|e| e.config.as_ref());
    let flight_str = |k: &str| non_empty(flight.and_then(|c| c.get(k)).and_then(|v| v.as_str()));

    let ca_cert = non_empty(cluster.tls.as_ref().map(|t| t.ca_cert.as_str()))
        .or_else(|| flight_str("ca_cert_path"))?;

    let (cert, key) = match node.tls.as_ref() {
        Some(t) if non_empty(Some(&t.cert)).is_some() => {
            (non_empty(Some(&t.cert)), non_empty(Some(&t.key)))
        }
        _ => (flight_str("cert_path"), flight_str("key_path")),
    };
    Some(ClientTlsPaths { ca_cert, cert, key })
}

/// Resolve and load the client TLS config for `node`. `Ok(None)` = plaintext.
pub fn client_tls_from_cluster(
    cluster: &crate::config::ClusterConfig,
    node: &crate::config::NodeConfig,
) -> Result<Option<ClientTlsSettings>, String> {
    let Some(paths) = resolve_client_tls_paths(cluster, node) else {
        return Ok(None);
    };
    let identity = match (&paths.cert, &paths.key) {
        (Some(c), Some(k)) => Some((c.as_str(), k.as_str())),
        (None, None) => None,
        _ => return Err("client TLS needs both a certificate and a key".to_string()),
    };
    ClientTlsSettings::from_files(&paths.ca_cert, identity).map(Some)
}

/// Peers advertise `http://host:port`; with TLS on, dial `https://` instead.
pub(crate) fn endpoint_for_tls(endpoint: &str, tls: bool) -> String {
    match endpoint.strip_prefix("http://") {
        Some(rest) if tls => format!("https://{rest}"),
        _ => endpoint.to_string(),
    }
}

/// Open a gRPC channel to a peer Flight server, over TLS when `tls` is set.
/// Errors carry only the cause; callers add the endpoint context.
pub(crate) async fn connect_channel(
    endpoint: &str,
    tls: Option<&ClientTlsSettings>,
) -> Result<Channel, String> {
    ensure_crypto_provider();
    let target = endpoint_for_tls(endpoint, tls.is_some());
    let mut ep = Endpoint::from_shared(target).map_err(|e| format!("invalid URI: {e}"))?;
    if let Some(settings) = tls {
        ep = ep
            .tls_config(settings.tonic_config())
            .map_err(|e| format!("Failed to configure TLS: {e}"))?;
    }
    ep.connect().await.map_err(|e| {
        if tls.is_some() {
            format!("{e} (with TLS)")
        } else {
            e.to_string()
        }
    })
}

/// Channel to a peer using the process-wide client TLS config.
pub(crate) async fn connect_peer_channel(endpoint: &str) -> Result<Channel, String> {
    let tls = client_tls();
    connect_channel(endpoint, tls.as_deref()).await
}

/// Arrow Flight gRPC client for executing SQL queries via DoGet.
#[derive(Debug)]
pub struct FlightClient {
    endpoint: String,
    client: FlightServiceClient<Channel>,
    session_token: Option<String>,
}

impl FlightClient {
    /// Connect to a peer, over TLS iff the node's client TLS config is set
    /// (see [`set_client_tls`]); plaintext otherwise.
    pub async fn connect(endpoint: &str) -> Result<Self, String> {
        let tls = client_tls();
        Self::connect_using(endpoint, tls.as_deref()).await
    }

    /// Connect with an explicit TLS choice (`None` = plaintext). An
    /// `http://` endpoint is dialed as `https://` when TLS is used.
    pub async fn connect_using(
        endpoint: &str,
        tls: Option<&ClientTlsSettings>,
    ) -> Result<Self, String> {
        SwarmLogger::debug(
            "flight-client",
            &format!(
                "Connecting to Flight server at {endpoint}{}",
                if tls.is_some() { " with TLS" } else { "" }
            ),
        );

        let channel = connect_channel(endpoint, tls)
            .await
            .map_err(|e| format!("Failed to connect to {endpoint}: {e}"))?;

        SwarmLogger::debug(
            "flight-client",
            &format!("Connected to Flight server at {endpoint}"),
        );

        Ok(Self {
            endpoint: endpoint.to_string(),
            client: FlightServiceClient::new(channel),
            session_token: None,
        })
    }

    /// Connect with mutual TLS (mTLS) using explicit file paths.
    pub async fn connect_with_tls(
        endpoint: &str,
        cert_path: &str,
        key_path: &str,
        ca_cert_path: &str,
    ) -> Result<Self, String> {
        let settings = ClientTlsSettings::from_files(ca_cert_path, Some((cert_path, key_path)))?;
        Self::connect_using(endpoint, Some(&settings)).await
    }

    /// Bind subsequent requests to a server-side session token.
    pub fn with_session(mut self, token: String) -> Self {
        self.session_token = Some(token);
        self
    }

    /// Insert the `x-trex-session` metadata header into a tonic request.
    /// Silent no-op if the token cannot be encoded as a metadata value.
    pub(crate) fn attach_session_token<T>(req: &mut tonic::Request<T>, token: &str) {
        if let Ok(v) = token.parse::<tonic::metadata::MetadataValue<tonic::metadata::Ascii>>() {
            req.metadata_mut().insert("x-trex-session", v);
        }
    }

    /// Apply the bound session token (if any) to an outgoing request.
    fn attach_if_session<T>(&self, req: &mut tonic::Request<T>) {
        if let Some(tok) = &self.session_token {
            Self::attach_session_token(req, tok);
        }
    }

    /// Execute SQL via DoGet with a JSON ticket `{"query": "<sql>"}`.
    pub async fn execute_query(
        &mut self,
        sql: &str,
    ) -> Result<(SchemaRef, Vec<RecordBatch>), String> {
        self.execute_query_params(sql, &[]).await
    }

    /// Execute parameterised SQL via DoGet with a JSON ticket
    /// `{"query": "<sql>", "params": ["<p1>", ...]}`. Params are positional and
    /// transported as strings, mirroring the local pool's string binding.
    pub async fn execute_query_params(
        &mut self,
        sql: &str,
        params: &[String],
    ) -> Result<(SchemaRef, Vec<RecordBatch>), String> {
        let flight_stream = self.query_stream(sql, params).await?;
        let mut batches: Vec<RecordBatch> = Vec::new();

        futures::pin_mut!(flight_stream);

        while let Some(batch) = flight_stream.try_next().await.map_err(|e| {
            format!(
                "Failed to decode Flight response from {}: {e}",
                self.endpoint
            )
        })? {
            batches.push(batch);
        }

        // The stream parses the schema from the first Flight message
        // (even for 0-row results where no RecordBatch is yielded).
        let schema = flight_stream
            .schema()
            .cloned()
            .or_else(|| batches.first().map(|b| b.schema()))
            .unwrap_or_else(|| std::sync::Arc::new(arrow::datatypes::Schema::empty()));

        SwarmLogger::debug(
            "flight-client",
            &format!(
                "Query on {} returned {} batch(es), {} total row(s)",
                self.endpoint,
                batches.len(),
                batches.iter().map(|b| b.num_rows()).sum::<usize>(),
            ),
        );

        Ok((schema, batches))
    }

    pub(crate) async fn query_stream(
        &mut self,
        sql: &str,
        params: &[String],
    ) -> Result<FlightRecordBatchStream, String> {
        SwarmLogger::debug(
            "flight-client",
            &format!(
                "Executing query on {} ({} param(s)): {sql}",
                self.endpoint,
                params.len()
            ),
        );

        let ticket_payload = if params.is_empty() {
            serde_json::json!({ "query": sql }).to_string()
        } else {
            serde_json::json!({ "query": sql, "params": params }).to_string()
        };
        let ticket = Ticket::new(ticket_payload.into_bytes());

        let mut request = tonic::Request::new(ticket);
        self.attach_if_session(&mut request);

        let response = self
            .client
            .do_get(request)
            .await
            .map_err(|e| format!("Flight query failed on {}: {e}", self.endpoint))?;

        Ok(FlightRecordBatchStream::new_from_flight_data(
            response
                .into_inner()
                .map_err(|e| arrow_flight::error::FlightError::Tonic(Box::new(e))),
        ))
    }

    /// Execute a Flight action (e.g. DDL/DML via "query") and return the response body.
    pub async fn do_action(&mut self, action_type: &str, body: &str) -> Result<String, String> {
        SwarmLogger::debug(
            "flight-client",
            &format!("DoAction '{}' on {}: {body}", action_type, self.endpoint),
        );

        let action = Action {
            r#type: action_type.to_string(),
            body: body.as_bytes().to_vec().into(),
        };

        let mut request = tonic::Request::new(action);
        self.attach_if_session(&mut request);

        let mut response = self
            .client
            .do_action(request)
            .await
            .map_err(|e| format!("DoAction '{}' failed on {}: {e}", action_type, self.endpoint))?
            .into_inner();

        let result_body = if let Some(result) = response
            .message()
            .await
            .map_err(|e| format!("Failed to read DoAction response from {}: {e}", self.endpoint))?
        {
            String::from_utf8(result.body.to_vec())
                .unwrap_or_else(|_| "<non-utf8 response>".to_string())
        } else {
            String::new()
        };

        SwarmLogger::debug(
            "flight-client",
            &format!("DoAction '{}' on {} succeeded", action_type, self.endpoint),
        );

        Ok(result_body)
    }
}

/// One-shot: connect, execute SQL remotely via DoAction("query"). Must be called within tokio.
pub async fn execute_remote_sql(endpoint: &str, sql: &str) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?;
    let body = serde_json::json!({ "query": sql }).to_string();
    client.do_action("query", &body).await?;
    Ok(())
}

/// One-shot: trigger catalog refresh on a remote node.
pub async fn refresh_remote_catalog(endpoint: &str) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?;
    client.do_action("refresh_catalog", "{}").await?;
    Ok(())
}

/// One-shot: connect, execute, return batches. Must be called within tokio.
pub async fn query_node(endpoint: &str, sql: &str) -> Result<Vec<RecordBatch>, String> {
    let mut client = FlightClient::connect(endpoint).await?;
    let (_schema, batches) = client.execute_query(sql).await?;
    Ok(batches)
}

/// One-shot: connect, execute, return schema and batches.
pub async fn query_node_with_schema(
    endpoint: &str,
    sql: &str,
) -> Result<(SchemaRef, Vec<RecordBatch>), String> {
    let mut client = FlightClient::connect(endpoint).await?;
    client.execute_query(sql).await
}

/// One-shot create_session call. Idempotent on the server (server checks first).
pub async fn create_session_on(endpoint: &str, token: &str) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    client.do_action("create_session", "{}").await?;
    Ok(())
}

/// Restart the idle time of a session. A data node of an older version answers
/// with an error, which callers can ignore.
pub async fn keep_session_on(endpoint: &str, token: &str) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    client.do_action("keep_session", "{}").await?;
    Ok(())
}

/// One-shot destroy_session call. Server returns Ok even if the session was already gone.
pub async fn destroy_session_on(endpoint: &str, token: &str) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    client.do_action("destroy_session", "{}").await?;
    Ok(())
}

/// Session-bound version of `query_node_with_schema`.
pub async fn query_node_with_session(
    endpoint: &str,
    token: &str,
    sql: &str,
) -> Result<(SchemaRef, Vec<RecordBatch>), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    client.execute_query(sql).await
}

/// Session-bound, parameterised version of `query_node_with_schema`.
pub async fn query_node_with_session_params(
    endpoint: &str,
    token: &str,
    sql: &str,
    params: &[String],
) -> Result<(SchemaRef, Vec<RecordBatch>), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    client.execute_query_params(sql, params).await
}

/// Session-bound DDL/DML — mirrors execute_remote_sql but pins to a session.
pub async fn execute_remote_sql_with_session(
    endpoint: &str,
    token: &str,
    sql: &str,
) -> Result<(), String> {
    let mut client = FlightClient::connect(endpoint).await?.with_session(token.to_string());
    let body = serde_json::json!({"query": sql}).to_string();
    client.do_action("query", &body).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn connect_to_invalid_endpoint_fails() {
        let result = FlightClient::connect("http://127.0.0.1:1").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.starts_with("Failed to connect to http://127.0.0.1:1:"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn connect_to_malformed_uri_fails() {
        let result = FlightClient::connect("not a uri").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to connect to not a uri"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn query_node_connection_error() {
        let result = query_node("http://127.0.0.1:1", "SELECT 1").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to connect to http://127.0.0.1:1"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn with_session_attaches_header_metadata() {
        let metadata_value = "test-token-123";
        let mut req = tonic::Request::new(arrow_flight::Ticket::new(vec![]));
        FlightClient::attach_session_token(&mut req, metadata_value);
        let got = req.metadata().get("x-trex-session").unwrap().to_str().unwrap();
        assert_eq!(got, metadata_value);
    }

    #[tokio::test]
    async fn create_session_on_returns_err_for_invalid_endpoint() {
        let res = create_session_on("http://127.0.0.1:1", "tok").await;
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn destroy_session_on_returns_err_for_invalid_endpoint() {
        let res = destroy_session_on("http://127.0.0.1:1", "tok").await;
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn query_node_with_schema_connection_error() {
        let result = query_node_with_schema("http://127.0.0.1:1", "SELECT 1").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to connect to http://127.0.0.1:1"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn query_node_with_malformed_uri() {
        let result = query_node("totally not a url", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn execute_remote_sql_connection_error() {
        let result = execute_remote_sql("http://127.0.0.1:1", "CREATE TABLE t(x INT)").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to connect to http://127.0.0.1:1"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn execute_remote_sql_malformed_uri() {
        let result = execute_remote_sql("::not-a-uri::", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn refresh_remote_catalog_connection_error() {
        let result = refresh_remote_catalog("http://127.0.0.1:1").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to connect to http://127.0.0.1:1"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn refresh_remote_catalog_malformed_uri() {
        let result = refresh_remote_catalog("not://valid").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn connect_with_tls_missing_cert_file() {
        let result = FlightClient::connect_with_tls(
            "https://127.0.0.1:1",
            "/nonexistent/client_cert.pem",
            "/nonexistent/client_key.pem",
            "/nonexistent/ca.pem",
        )
        .await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to read client certificate"),
            "unexpected error: {err}"
        );
    }

    fn write_temp_pem(label: &str, body: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "trex-db-test-{}-{}-{}.pem",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&path, body).unwrap();
        path
    }

    #[tokio::test]
    async fn connect_with_tls_missing_key_file() {
        let cert_path = write_temp_pem(
            "cert-key",
            "-----BEGIN CERTIFICATE-----\nfoo\n-----END CERTIFICATE-----\n",
        );
        let result = FlightClient::connect_with_tls(
            "https://127.0.0.1:1",
            cert_path.to_str().unwrap(),
            "/nonexistent/client_key.pem",
            "/nonexistent/ca.pem",
        )
        .await;
        let _ = std::fs::remove_file(&cert_path);
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to read client key"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn connect_with_tls_missing_ca_file() {
        let cert_path = write_temp_pem(
            "cert-ca",
            "-----BEGIN CERTIFICATE-----\nfoo\n-----END CERTIFICATE-----\n",
        );
        let key_path = write_temp_pem(
            "key-ca",
            "-----BEGIN PRIVATE KEY-----\nbar\n-----END PRIVATE KEY-----\n",
        );
        let result = FlightClient::connect_with_tls(
            "https://127.0.0.1:1",
            cert_path.to_str().unwrap(),
            key_path.to_str().unwrap(),
            "/nonexistent/ca.pem",
        )
        .await;
        let _ = std::fs::remove_file(&cert_path);
        let _ = std::fs::remove_file(&key_path);
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to read CA certificate"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn ensure_crypto_provider_is_idempotent_client() {
        ensure_crypto_provider();
        ensure_crypto_provider();
    }

    #[test]
    fn flight_client_debug_format_works() {
        // Just verify Debug derive compiles and produces something; we can't
        // construct a real FlightClient without a connection, but we can
        // confirm the trait is wired up via type system.
        fn assert_debug<T: std::fmt::Debug>() {}
        assert_debug::<FlightClient>();
    }

    // ---------- bucket-8: additional coverage ----------

    #[tokio::test]
    async fn connect_empty_endpoint_fails() {
        let result = FlightClient::connect("").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn connect_with_unknown_scheme_fails() {
        let result = FlightClient::connect("foobar://localhost:1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn connect_with_tls_to_invalid_host_fails() {
        // All certs exist as valid PEM-ish strings, connect to dead host.
        let cert_path = write_temp_pem(
            "tlscert",
            "-----BEGIN CERTIFICATE-----\nfoo\n-----END CERTIFICATE-----\n",
        );
        let key_path = write_temp_pem(
            "tlskey",
            "-----BEGIN PRIVATE KEY-----\nbar\n-----END PRIVATE KEY-----\n",
        );
        let ca_path = write_temp_pem(
            "tlsca",
            "-----BEGIN CERTIFICATE-----\nbaz\n-----END CERTIFICATE-----\n",
        );
        let result = FlightClient::connect_with_tls(
            "https://127.0.0.1:1",
            cert_path.to_str().unwrap(),
            key_path.to_str().unwrap(),
            ca_path.to_str().unwrap(),
        )
        .await;
        let _ = std::fs::remove_file(&cert_path);
        let _ = std::fs::remove_file(&key_path);
        let _ = std::fs::remove_file(&ca_path);
        assert!(result.is_err());
        let err = result.unwrap_err();
        // Either fails configuring TLS (bad PEM) or connecting.
        assert!(
            err.contains("Failed to configure TLS")
                || err.contains("Failed to connect")
                || err.contains("with TLS"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn query_node_with_schema_empty_endpoint() {
        let result = query_node_with_schema("", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn execute_remote_sql_empty_endpoint() {
        let result = execute_remote_sql("", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn refresh_remote_catalog_empty_endpoint() {
        let result = refresh_remote_catalog("").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn query_node_empty_endpoint() {
        let result = query_node("", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn connect_with_tls_uri_invalid_scheme() {
        // Even with valid file paths, URI parsing comes first if files load.
        let cert_path = write_temp_pem(
            "tlsbadscheme-cert",
            "-----BEGIN CERTIFICATE-----\nfoo\n-----END CERTIFICATE-----\n",
        );
        let key_path = write_temp_pem(
            "tlsbadscheme-key",
            "-----BEGIN PRIVATE KEY-----\nbar\n-----END PRIVATE KEY-----\n",
        );
        let ca_path = write_temp_pem(
            "tlsbadscheme-ca",
            "-----BEGIN CERTIFICATE-----\nbaz\n-----END CERTIFICATE-----\n",
        );
        let result = FlightClient::connect_with_tls(
            "not a uri",
            cert_path.to_str().unwrap(),
            key_path.to_str().unwrap(),
            ca_path.to_str().unwrap(),
        )
        .await;
        let _ = std::fs::remove_file(&cert_path);
        let _ = std::fs::remove_file(&key_path);
        let _ = std::fs::remove_file(&ca_path);
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn query_node_with_schema_malformed_uri() {
        let result = query_node_with_schema("::not-a-uri::", "SELECT 1").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn refresh_remote_catalog_unsupported_scheme() {
        let result = refresh_remote_catalog("ftp://example.com").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn execute_remote_sql_unsupported_scheme() {
        let result =
            execute_remote_sql("ssh://example.com", "DROP TABLE x").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn query_node_localhost_unreachable_port() {
        // Use port 1 (privileged, never listening for our tests).
        let result = query_node("http://127.0.0.1:1", "SELECT 1").await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("Failed to connect"), "got: {err}");
    }

    #[test]
    fn ensure_crypto_provider_can_be_called_repeatedly_sync() {
        // The Once ensures only one install; the call should be idempotent.
        ensure_crypto_provider();
        ensure_crypto_provider();
        ensure_crypto_provider();
    }
}

/// Node-to-node client TLS: config resolution, scheme selection, and a real
/// mTLS round trip against a TLS-only Flight server.
#[cfg(test)]
mod client_tls_tests {
    use super::*;
    use crate::config::ClusterConfig;
    use arrow_flight::flight_service_server::{FlightService, FlightServiceServer};
    use arrow_flight::{
        ActionType, Criteria, FlightData, FlightDescriptor, FlightInfo, HandshakeRequest,
        HandshakeResponse, PollInfo, PutResult, SchemaResult,
    };
    use futures::stream::{self, BoxStream, StreamExt};
    use tonic::transport::{Server, ServerTlsConfig};
    use tonic::{Request, Response, Status, Streaming};

    fn cluster(json: &str) -> ClusterConfig {
        ClusterConfig::from_json(json).expect("valid cluster config")
    }

    #[test]
    fn endpoint_scheme_follows_tls() {
        assert_eq!(endpoint_for_tls("http://n1:8815", true), "https://n1:8815");
        assert_eq!(endpoint_for_tls("https://n1:8815", true), "https://n1:8815");
        assert_eq!(endpoint_for_tls("http://n1:8815", false), "http://n1:8815");
    }

    #[test]
    fn no_tls_configured_resolves_to_none() {
        let cfg = cluster(
            r#"{"cluster_id":"c","nodes":{"n1":{"gossip_addr":"10.0.0.1:4200",
                "extensions":[{"name":"flight","config":{"host":"0.0.0.0","port":8815}}]}}}"#,
        );
        let node = &cfg.nodes["n1"];
        assert!(resolve_client_tls_paths(&cfg, node).is_none());
    }

    #[test]
    fn flight_service_tls_config_is_reused_for_clients() {
        let cfg = cluster(
            r#"{"cluster_id":"c","nodes":{"n1":{"gossip_addr":"10.0.0.1:4200",
                "extensions":[{"name":"flight","config":{"host":"0.0.0.0","port":8815,
                  "cert_path":"/s/n1.pem","key_path":"/s/n1.key","ca_cert_path":"/s/ca.pem"}}]}}}"#,
        );
        let paths = resolve_client_tls_paths(&cfg, &cfg.nodes["n1"]).expect("tls paths");
        assert_eq!(paths.ca_cert, "/s/ca.pem");
        assert_eq!(paths.cert.as_deref(), Some("/s/n1.pem"));
        assert_eq!(paths.key.as_deref(), Some("/s/n1.key"));
    }

    #[test]
    fn cluster_tls_keys_take_precedence_and_enable_tls_without_local_flight() {
        let cfg = cluster(
            r#"{"cluster_id":"c","tls":{"ca_cert":"/c/ca.pem"},"nodes":{
                "n1":{"gossip_addr":"10.0.0.1:4200","tls":{"cert":"/c/n1.pem","key":"/c/n1.key"},
                  "extensions":[{"name":"flight","config":{"cert_path":"/s/n1.pem",
                    "key_path":"/s/n1.key","ca_cert_path":"/s/ca.pem"}}]},
                "coord":{"gossip_addr":"10.0.0.2:4200","data_node":false}}}"#,
        );
        let n1 = resolve_client_tls_paths(&cfg, &cfg.nodes["n1"]).expect("n1 tls");
        assert_eq!(n1.ca_cert, "/c/ca.pem");
        assert_eq!(n1.cert.as_deref(), Some("/c/n1.pem"));
        assert_eq!(n1.key.as_deref(), Some("/c/n1.key"));

        // A node with no Flight service of its own still dials TLS peers.
        let coord = resolve_client_tls_paths(&cfg, &cfg.nodes["coord"]).expect("coord tls");
        assert_eq!(coord.ca_cert, "/c/ca.pem");
        assert!(coord.cert.is_none() && coord.key.is_none());
    }

    #[test]
    fn empty_flight_cert_paths_do_not_enable_client_tls() {
        let cfg = cluster(
            r#"{"cluster_id":"c","nodes":{"n1":{"gossip_addr":"10.0.0.1:4200",
                "extensions":[{"name":"flight","config":{"cert_path":"","ca_cert_path":""}}]}}}"#,
        );
        assert!(resolve_client_tls_paths(&cfg, &cfg.nodes["n1"]).is_none());
    }

    // ---------- real mTLS round trip ----------

    struct TestPki {
        _dir: tempfile::TempDir,
        ca: String,
        server_cert: String,
        server_key: String,
        client_cert: String,
        client_key: String,
    }

    fn make_pki() -> TestPki {
        use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair, KeyUsagePurpose};
        let ca_key = KeyPair::generate().unwrap();
        let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();

        let leaf = |sans: Vec<String>| {
            let key = KeyPair::generate().unwrap();
            let cert = CertificateParams::new(sans)
                .unwrap()
                .signed_by(&key, &ca_cert, &ca_key)
                .unwrap();
            (cert.pem(), key.serialize_pem())
        };
        let (server_pem, server_key) = leaf(vec!["localhost".into(), "127.0.0.1".into()]);
        let (client_pem, client_key) = leaf(vec!["node-b".into()]);

        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, body: &str| {
            let p = dir.path().join(name);
            std::fs::write(&p, body).unwrap();
            p.to_string_lossy().into_owned()
        };
        TestPki {
            ca: write("ca.pem", &ca_cert.pem()),
            server_cert: write("server.pem", &server_pem),
            server_key: write("server.key", &server_key),
            client_cert: write("client.pem", &client_pem),
            client_key: write("client.key", &client_key),
            _dir: dir,
        }
    }

    /// Minimal Flight service: answers DoAction("ping") with "pong".
    struct PingService;

    #[tonic::async_trait]
    impl FlightService for PingService {
        type HandshakeStream = BoxStream<'static, Result<HandshakeResponse, Status>>;
        type ListFlightsStream = BoxStream<'static, Result<FlightInfo, Status>>;
        type DoGetStream = BoxStream<'static, Result<FlightData, Status>>;
        type DoPutStream = BoxStream<'static, Result<PutResult, Status>>;
        type DoActionStream = BoxStream<'static, Result<arrow_flight::Result, Status>>;
        type ListActionsStream = BoxStream<'static, Result<ActionType, Status>>;
        type DoExchangeStream = BoxStream<'static, Result<FlightData, Status>>;

        async fn handshake(
            &self,
            _r: Request<Streaming<HandshakeRequest>>,
        ) -> Result<Response<Self::HandshakeStream>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn list_flights(
            &self,
            _r: Request<Criteria>,
        ) -> Result<Response<Self::ListFlightsStream>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn get_flight_info(
            &self,
            _r: Request<FlightDescriptor>,
        ) -> Result<Response<FlightInfo>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn poll_flight_info(
            &self,
            _r: Request<FlightDescriptor>,
        ) -> Result<Response<PollInfo>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn get_schema(
            &self,
            _r: Request<FlightDescriptor>,
        ) -> Result<Response<SchemaResult>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn do_get(&self, _r: Request<Ticket>) -> Result<Response<Self::DoGetStream>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn do_put(
            &self,
            _r: Request<Streaming<FlightData>>,
        ) -> Result<Response<Self::DoPutStream>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn do_action(
            &self,
            _r: Request<Action>,
        ) -> Result<Response<Self::DoActionStream>, Status> {
            let out = arrow_flight::Result { body: "pong".as_bytes().to_vec().into() };
            Ok(Response::new(stream::once(async { Ok(out) }).boxed()))
        }
        async fn list_actions(
            &self,
            _r: Request<arrow_flight::Empty>,
        ) -> Result<Response<Self::ListActionsStream>, Status> {
            Err(Status::unimplemented(""))
        }
        async fn do_exchange(
            &self,
            _r: Request<Streaming<FlightData>>,
        ) -> Result<Response<Self::DoExchangeStream>, Status> {
            Err(Status::unimplemented(""))
        }
    }

    /// Start a TLS-only Flight server that requires client certs signed by the
    /// test CA (the same config `start_flight_server_with_tls` builds).
    async fn start_mtls_server(pki: &TestPki) -> (u16, tokio::sync::oneshot::Sender<()>) {
        ensure_crypto_provider();
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = probe.local_addr().unwrap();
        drop(probe);
        let tls = ServerTlsConfig::new()
            .identity(Identity::from_pem(
                std::fs::read(&pki.server_cert).unwrap(),
                std::fs::read(&pki.server_key).unwrap(),
            ))
            .client_ca_root(Certificate::from_pem(std::fs::read(&pki.ca).unwrap()));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            Server::builder()
                .tls_config(tls)
                .unwrap()
                .add_service(FlightServiceServer::new(PingService))
                .serve_with_shutdown(addr, async {
                    let _ = rx.await;
                })
                .await
                .unwrap();
        });
        // Wait until the listener accepts connections.
        for _ in 0..100 {
            if tokio::net::TcpStream::connect(addr).await.is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        (addr.port(), tx)
    }

    #[tokio::test]
    async fn client_path_uses_mtls_against_tls_server() {
        let pki = make_pki();
        let (port, stop) = start_mtls_server(&pki).await;
        // Peers advertise plain `http://host:port`; the TLS-configured client
        // must upgrade it and present its certificate.
        let endpoint = format!("http://localhost:{port}");

        let settings =
            ClientTlsSettings::from_files(&pki.ca, Some((&pki.client_cert, &pki.client_key)))
                .expect("load client tls");
        let mut client = FlightClient::connect_using(&endpoint, Some(&settings))
            .await
            .expect("mTLS connect");
        let body = client.do_action("ping", "{}").await.expect("ping over mTLS");
        assert_eq!(body, "pong");

        // Plaintext client (today's behaviour) cannot talk to the TLS server.
        let plain = async {
            let mut c = FlightClient::connect_using(&endpoint, None).await?;
            c.do_action("ping", "{}").await
        }
        .await;
        assert!(plain.is_err(), "plaintext client unexpectedly succeeded");

        // Server-auth-only client is rejected: the server demands a client cert.
        let ca_only = ClientTlsSettings::from_files(&pki.ca, None).unwrap();
        let no_identity = async {
            let mut c = FlightClient::connect_using(&endpoint, Some(&ca_only)).await?;
            c.do_action("ping", "{}").await
        }
        .await;
        assert!(no_identity.is_err(), "client without cert unexpectedly accepted");

        let _ = stop.send(());
    }

    /// The production entry points (`FlightClient::connect`, the one-shot
    /// helpers) pick up the process-wide client TLS config set at startup.
    #[tokio::test]
    #[serial_test::serial]
    async fn global_client_tls_is_used_by_one_shot_helpers() {
        let pki = make_pki();
        let (port, stop) = start_mtls_server(&pki).await;
        let endpoint = format!("http://localhost:{port}");

        set_client_tls(None);
        assert!(client_tls().is_none());
        assert!(refresh_remote_catalog(&endpoint).await.is_err(), "plain must fail");

        set_client_tls(Some(
            ClientTlsSettings::from_files(&pki.ca, Some((&pki.client_cert, &pki.client_key)))
                .unwrap(),
        ));
        let res = refresh_remote_catalog(&endpoint).await;
        set_client_tls(None);
        assert!(res.is_ok(), "global TLS not applied: {res:?}");
        let _ = stop.send(());
    }

    #[tokio::test]
    async fn tls_client_rejects_host_not_in_server_cert_san() {
        let pki = make_pki();
        let (port, stop) = start_mtls_server(&pki).await;
        let settings =
            ClientTlsSettings::from_files(&pki.ca, Some((&pki.client_cert, &pki.client_key)))
                .unwrap();
        // 127.0.0.2 routes to loopback but is not a SAN on the server cert.
        let res = async {
            let mut c =
                FlightClient::connect_using(&format!("http://127.0.0.2:{port}"), Some(&settings))
                    .await?;
            c.do_action("ping", "{}").await
        }
        .await;
        assert!(res.is_err(), "SAN mismatch must fail verification");
        let _ = stop.send(());
    }

    #[test]
    fn client_tls_from_cluster_loads_flight_service_files() {
        let pki = make_pki();
        let json = serde_json::json!({
            "cluster_id": "c",
            "nodes": {"n1": {"gossip_addr": "127.0.0.1:4200", "extensions": [
                {"name": "flight", "config": {"host": "0.0.0.0", "port": 8815,
                  "cert_path": pki.client_cert, "key_path": pki.client_key,
                  "ca_cert_path": pki.ca}}]}}
        })
        .to_string();
        let cfg = cluster(&json);
        let settings = client_tls_from_cluster(&cfg, &cfg.nodes["n1"])
            .expect("load ok")
            .expect("tls enabled");
        assert!(settings.has_identity());

        let missing = cluster(
            r#"{"cluster_id":"c","tls":{"ca_cert":"/nonexistent/ca.pem"},
                "nodes":{"n1":{"gossip_addr":"127.0.0.1:4200"}}}"#,
        );
        let err = client_tls_from_cluster(&missing, &missing.nodes["n1"]).unwrap_err();
        assert!(err.contains("/nonexistent/ca.pem"), "got: {err}");
    }
}
