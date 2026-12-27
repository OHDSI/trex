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

/// Read the shared key from the environment, so that it never passes through SQL text.
/// Surrounding whitespace is ignored and an empty value means no key.
pub fn api_key_from_env() -> Result<Option<String>, String> {
    match std::env::var(API_KEY_ENV) {
        Ok(value) => Ok(parse_api_key(&value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{API_KEY_ENV} is not valid UTF-8")),
    }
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
            .get(API_KEY_HEADER)
            .is_some_and(|given| constant_time_eq(given.as_bytes(), expected.as_bytes()));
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

    async fn get(api_key: Option<&str>, path: &str, headers: &[(&str, &str)]) -> (StatusCode, String) {
        let search_params =
            SearchParamRegistry::load_from_json(r#"{"resourceType":"Bundle","entry":[]}"#).unwrap();
        let state = AppState::new(
            Arc::new(ResourceRegistry::new()),
            Arc::new(search_params),
            "memory".to_string(),
        )
        .with_api_key(api_key.map(String::from));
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
