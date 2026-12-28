use axum::body::Body;
use axum::extract::State;
use axum::http::{Request, Response};
use axum::middleware::Next;
use axum::response::IntoResponse;
use std::sync::Arc;

use crate::error::AppError;
use crate::state::AppState;

pub const API_KEY_ENV: &str = "FHIR__API_KEY";

/// Separate from `Authorization`, which callers use to forward their user's token.
pub const API_KEY_HEADER: &str = "x-fhir-api-key";

#[derive(Clone)]
pub struct ApiKeys {
    current: String,
    rotation: Option<(String, u64)>,
}

fn now() -> Result<u64, String> {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|t| t.as_secs()).map_err(|_| "Invalid system time".to_string())
}

impl ApiKeys {
    fn configure(current: &str, next: &str, deadline: &str, required: &str, time: u64) -> Result<Option<Self>, String> {
        let required = match required.trim() {
            "true" | "1" => true,
            "" | "false" | "0" => false,
            _ => return Err("Invalid FHIR__API_KEY_REQUIRED".into()),
        };
        let Some(current) = parse_api_key(current) else {
            return if required || !next.trim().is_empty() || !deadline.trim().is_empty() {
                Err("FHIR__API_KEY is required".into())
            } else {
                Ok(None)
            };
        };
        let rotation = match parse_api_key(next) {
            None if deadline.trim().is_empty() => None,
            None => return Err("Missing FHIR__API_KEY_NEXT".into()),
            Some(next) => {
                let cutoff = deadline.trim().parse::<u64>()
                    .map_err(|_| "Set FHIR__API_KEY_CUTOVER to Unix seconds".to_string())?;
                if next == current || cutoff == 0 || cutoff > time.saturating_add(86400) {
                    return Err("Use distinct FHIR keys and a cutover within 24 hours".into());
                }
                Some((next, cutoff))
            }
        };
        Ok(Some(Self { current, rotation }))
    }

    fn accepts(&self, given: &[u8], time: u64) -> bool {
        let current = constant_time_eq(given, self.current.as_bytes());
        match &self.rotation {
            Some((next, cutoff)) => constant_time_eq(given, next.as_bytes()) | (current && time < *cutoff),
            None => current,
        }
    }
}

pub fn api_key_from_env() -> Result<Option<ApiKeys>, String> {
    fn read(name: &str) -> Result<String, String> {
        match std::env::var(name) {
            Ok(value) => Ok(value),
            Err(std::env::VarError::NotPresent) => Ok(String::new()),
            Err(_) => Err(format!("{name} is not valid UTF-8")),
        }
    }
    ApiKeys::configure(&read(API_KEY_ENV)?, &read("FHIR__API_KEY_NEXT")?,
        &read("FHIR__API_KEY_CUTOVER")?, &read("FHIR__API_KEY_REQUIRED")?, now()?)
}

fn parse_api_key(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// Require the shared key on every route except `/health` when one is configured.
pub async fn api_key_middleware(
    State(state): State<Arc<AppState>>,
    request: Request<Body>,
    next: Next,
) -> Response<Body> {
    if let Some(expected) = &state.api_key {
        let authorized = request
            .headers()
            .get_all(API_KEY_HEADER);
        let mut values = authorized.iter();
        let authorized = values.next().is_some_and(|given| {
            values.next().is_none() && now().is_ok_and(|time| expected.accepts(given.as_bytes(), time))
        });
        if !authorized && request.uri().path() != "/health" {
            return AppError::Unauthorized(format!("Missing or invalid {API_KEY_HEADER} header"))
                .into_response();
        }
    }
    next.run(request).await
}

/// Compares without stopping at the first difference; only the length is not hidden.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && std::hint::black_box(a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y))) == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fhir::resource_registry::ResourceRegistry;
    use crate::fhir::search_parameter::SearchParamRegistry;
    use crate::router::build_router;
    use axum::http::StatusCode;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[test]
    fn absolute_cutover_survives_restart_and_bad_settings_fail_closed() {
        let load = |time| ApiKeys::configure("old", "new", "200", "true", time).unwrap().unwrap();
        let keys = load(100);
        assert!(keys.accepts(b"old", 199) && keys.accepts(b"new", 199));
        assert!(!keys.accepts(b"old", 200));
        assert!(keys.accepts(b"new", 200));
        assert!(!load(300).accepts(b"old", 300));
        assert!(!keys.accepts(b"other", 100));
        for (current, next, deadline, required) in [
            ("", "", "", "true"), ("", "new", "200", ""), ("old", "", "200", ""),
            ("old", "new", "", ""), ("old", "old", "200", ""), ("old", "new", "86501", ""),
            ("", "", "", "typo"),
        ] {
            assert!(ApiKeys::configure(current, next, deadline, required, 100).is_err());
        }
    }

    async fn get(api_key: Option<&str>, path: &str, headers: &[(&str, &str)]) -> (StatusCode, String) {
        let search_params =
            SearchParamRegistry::load_from_json(r#"{"resourceType":"Bundle","entry":[]}"#).unwrap();
        let state = AppState::new(
            Arc::new(ResourceRegistry::new()),
            Arc::new(search_params),
            "memory".to_string(),
        )
        .with_api_key(ApiKeys::configure(api_key.unwrap_or(""), "", "", "", 0).unwrap());
        let mut request = Request::builder().uri(path);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = build_router(Arc::new(state))
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, String::from_utf8_lossy(&body).to_string())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn configured_key_is_required_on_every_route_except_health() {
        // Unknown routes are covered too.
        for path in ["/metrics", "/ds1/Patient", "/no/such/route/at/all/here"] {
            let (status, body) = get(Some("k-123"), path, &[]).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
            assert!(body.contains("OperationOutcome") && !body.contains("k-123"), "{body}");
        }
        // Without a database the health check answers 503, but it does answer.
        assert_ne!(get(Some("k-123"), "/health", &[]).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn matching_header_is_accepted_and_authorization_is_not_consulted() {
        let user = ("authorization", "Bearer user-token");
        assert_eq!(get(Some("k-123"), "/metrics", &[("X-FHIR-API-Key", "k-123"), user]).await.0, StatusCode::OK);
        assert_eq!(get(Some("k-123"), "/ds1/Patient", &[("X-FHIR-API-Key", "k-123")]).await.0, StatusCode::BAD_REQUEST);
        for header in [("X-FHIR-API-Key", "k-124"), ("X-FHIR-API-Key", "k-12"), ("X-FHIR-API-Key", ""), ("authorization", "Bearer k-123")] {
            assert_eq!(get(Some("k-123"), "/metrics", &[header]).await.0, StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn no_key_leaves_routes_open() {
        assert_eq!(get(None, "/metrics", &[]).await.0, StatusCode::OK);
        assert_eq!(get(None, "/metrics", &[("X-FHIR-API-Key", "anything")]).await.0, StatusCode::OK);
    }

    #[test]
    fn blank_values_mean_no_key() {
        assert_eq!(parse_api_key(" \n"), None);
        assert_eq!(parse_api_key(" k \n"), Some("k".to_string()));
    }
}
