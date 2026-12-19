//! Endurecimiento S5 (D1): CSRF protection for cookie-authenticated unsafe
//! requests.
//!
//! ## Placement
//!
//! This is a `from_fn` middleware over the whole `/api` subtree, installed in
//! **one place**: `main.rs::assemble`, inside the `nest("/api")` layer stack.
//! Rationale for choosing that placement over doing the check inside the
//! credential-extraction path:
//!
//! - Every mutating handler lives under `/api`, so a single layer covers all of
//!   them (current and future); a per-handler check is exactly the kind of
//!   wiring that gets forgotten by the next route.
//! - It runs before the handler, its extractors and any database access, so a
//!   forged request costs nothing and can never produce a side effect.
//! - It never runs for `/health`, `/ready` or the static files, which are
//!   outside the nest and need no CSRF story.
//! - The extraction path is shared by GET and unsafe methods and by the MCP
//!   server's API tokens; embedding an origin policy there would mix two
//!   concerns and make `apiFetch`'s credential resolution origin-aware.
//!
//! ## Rule
//!
//! A request that authenticates with the session cookie (no
//! `Authorization` header, D2) and uses an unsafe method (POST, PUT, PATCH,
//! DELETE) must prove its origin with either
//!
//! - `Sec-Fetch-Site: same-origin`, or
//! - an `Origin` header whose scheme and host are the request's own (the host
//!   as the server sees it in `Host`; the scheme as `X-Forwarded-Proto` reports
//!   it when that header is present, otherwise `http` or `https`).
//!
//! Anything else is `403` with a JSON error body. Safe methods (GET, HEAD,
//! OPTIONS) are never blocked here, and requests carrying `Authorization`
//! (personal API tokens `pd_...`, the MCP server, CLIs) are untouched.

use axum::{
    extract::Request,
    http::{header, HeaderMap, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

use crate::auth::middleware;

/// Error code of the CSRF rejection (same envelope shape as `AppError`).
pub const CSRF_ERROR_CODE: &str = "CSRF_FORBIDDEN";

/// Methods a browser can use to change state. `GET`/`HEAD`/`OPTIONS` are never
/// blocked by the CSRF check.
pub fn is_unsafe_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

/// D1/D2 predicate: the request relies on the ambient cookie credential, i.e.
/// it has no `Authorization` header and does present a session cookie
/// (`__Host-pd_session`, or the unprefixed LAN name under
/// `COOKIE_SECURE=false`).
pub fn is_cookie_authenticated(headers: &HeaderMap) -> bool {
    !middleware::has_authorization_header(headers)
        && middleware::extract_cookie_session(headers).is_some()
}

/// Whether the request carries acceptable same-origin evidence.
pub fn has_same_origin_evidence(headers: &HeaderMap) -> bool {
    if let Some(site) = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
    {
        if site.trim().eq_ignore_ascii_case("same-origin") {
            return true;
        }
    }
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    origin_matches_request(origin, headers)
}

/// Whether an unsafe browser request to `/api/login` has same-origin
/// evidence (round 10, S4). Unlike [`has_same_origin_evidence`], a request
/// with NO browser evidence at all is allowed (non-browser clients: curl,
/// scripts). Any evidence that IS present must prove same-origin:
/// `Sec-Fetch-Site` must be `same-origin` (or absent), and `Origin` must
/// match the request's scheme and `Host` per [`origin_matches_request`].
pub fn login_same_origin_evidence(headers: &HeaderMap) -> bool {
    if let Some(site) = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
    {
        if !site.trim().eq_ignore_ascii_case("same-origin") {
            return false;
        }
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let Ok(origin) = origin.to_str() else {
            return false;
        };
        if !origin_matches_request(origin, headers) {
            return false;
        }
    }
    true
}

/// Route-level login CSRF gate (round 10, S4): mounted only on `/api/login`,
/// before the body extractor and handler. Rejects cross-origin browser
/// evidence with the same 403 envelope as the cookie CSRF middleware.
pub async fn login_csrf_middleware(request: Request, next: Next) -> Response {
    if !login_same_origin_evidence(request.headers()) {
        return forbidden();
    }
    next.run(request).await
}

/// Compare an `Origin` value against the request's own scheme and host.
///
/// The scheme must be `http` or `https` and, when `X-Forwarded-Proto` is
/// present (the only TLS-termination signal the app has), it must agree with
/// the Origin. The host must equal the `Host` header the server received,
/// case-insensitively. A missing `Host` fails closed.
fn origin_matches_request(origin: &str, headers: &HeaderMap) -> bool {
    let Some((scheme, host)) = origin.split_once("://") else {
        return false;
    };
    let scheme = scheme.trim().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    if let Some(forwarded) = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
    {
        if !forwarded.trim().eq_ignore_ascii_case(&scheme) {
            return false;
        }
    }
    let host = host.trim().trim_end_matches('/');
    let Some(request_host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    !host.is_empty() && host.eq_ignore_ascii_case(request_host.trim())
}

fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": {
                "code": CSRF_ERROR_CODE,
                "message": "Cross-origin request rejected"
            }
        })),
    )
        .into_response()
}

/// The `/api` layer (see the module docs for the placement decision).
pub async fn csrf_middleware(request: Request, next: Next) -> Response {
    if is_unsafe_method(request.method())
        && is_cookie_authenticated(request.headers())
        && !has_same_origin_evidence(request.headers())
    {
        return forbidden();
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    #[test]
    fn unsafe_methods_are_exactly_the_mutating_ones() {
        for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
            assert!(is_unsafe_method(&method), "{method} must be checked");
        }
        for method in [Method::GET, Method::HEAD, Method::OPTIONS] {
            assert!(!is_unsafe_method(&method), "{method} must never be blocked");
        }
    }

    #[test]
    fn a_present_authorization_header_removes_the_cookie_from_the_check() {
        let cookie = format!("{}={}", middleware::SESSION_COOKIE_NAME, "abc");
        let with_cookie = headers(&[("cookie", cookie.as_str())]);
        assert!(is_cookie_authenticated(&with_cookie));
        let mut with_bearer = with_cookie.clone();
        with_bearer.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer pd_token"),
        );
        assert!(
            !is_cookie_authenticated(&with_bearer),
            "Authorization requests are not subject to the CSRF check (D1)"
        );
    }

    #[test]
    fn the_origin_must_match_the_request_host_and_scheme() {
        let local = headers(&[("host", "dashboard.example")]);
        assert!(has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("origin", "http://dashboard.example"),
        ])));
        assert!(has_same_origin_evidence(&headers(&[
            ("host", "Dashboard.Example"),
            ("origin", "https://dashboard.example"),
        ])));
        assert!(has_same_origin_evidence(&headers(&[
            ("host", "localhost:3000"),
            ("origin", "http://localhost:3000"),
        ])));
        assert!(!has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("origin", "http://evil.example"),
        ])));
        assert!(!has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("origin", "dashboard.example"),
        ])));
        assert!(!has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("origin", "null"),
        ])));
        // A missing Host can never be proven same-origin.
        assert!(!has_same_origin_evidence(&headers(&[(
            "origin",
            "http://dashboard.example"
        )])));
        // No evidence at all fails closed.
        assert!(!has_same_origin_evidence(&local));
    }

    #[test]
    fn forwarded_proto_must_agree_with_the_origin_scheme() {
        assert!(has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://dashboard.example"),
        ])));
        assert!(!has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("x-forwarded-proto", "https"),
            ("origin", "http://dashboard.example"),
        ])));
        assert!(!has_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("x-forwarded-proto", "ftp"),
            ("origin", "ftp://dashboard.example"),
        ])));
    }

    #[test]
    fn sec_fetch_site_same_origin_is_enough_and_other_values_are_not() {
        assert!(has_same_origin_evidence(&headers(&[
            ("sec-fetch-site", "same-origin"),
        ])));
        for value in ["same-site", "cross-site", "none"] {
            assert!(
                !has_same_origin_evidence(&headers(&[
                    ("sec-fetch-site", value),
                    ("host", "dashboard.example"),
                ])),
                "sec-fetch-site {value} must not satisfy the check"
            );
        }
    }

    #[test]
    fn login_csrf_rejects_cross_origin_evidence_and_allows_plain_clients() {
        // No browser headers: a curl/script login keeps working.
        assert!(login_same_origin_evidence(&headers(&[])));
        assert!(login_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
        ])));
        // Same-origin browser fetch: Sec-Fetch-Site and/or Origin prove it.
        assert!(login_same_origin_evidence(&headers(&[
            ("host", "dashboard.example"),
            ("sec-fetch-site", "same-origin"),
            ("origin", "https://dashboard.example"),
            ("x-forwarded-proto", "https"),
        ])));
        assert!(login_same_origin_evidence(&headers(&[
            ("sec-fetch-site", "same-origin"),
        ])));
        // Cross-origin attempts are rejected.
        for pairs in [
            vec![
                ("host", "dashboard.example"),
                ("origin", "https://evil.example"),
            ],
            vec![
                ("host", "dashboard.example"),
                ("sec-fetch-site", "cross-site"),
            ],
            vec![
                ("host", "dashboard.example"),
                ("sec-fetch-site", "same-site"),
            ],
            vec![("host", "dashboard.example"), ("origin", "null")],
            vec![
                ("host", "dashboard.example"),
                ("x-forwarded-proto", "https"),
                ("origin", "http://dashboard.example"),
            ],
        ] {
            assert!(
                !login_same_origin_evidence(&headers(&pairs)),
                "must reject login CSRF evidence: {pairs:?}"
            );
        }
    }
}
