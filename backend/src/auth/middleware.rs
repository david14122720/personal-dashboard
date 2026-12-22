use std::time::Duration;

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{auth::tokens::hash_token, error::AppError, state::AppState};

/// Name of the browser session cookie in the Secure default (round 3, S3).
///
/// The `__Host-` prefix is only valid together with `Secure`, no `Domain` and
/// `Path=/` (RFC 6265bis 4.1.3.2); [`session_cookie_header`] emits that exact
/// combination and the tests pin it, so the prefix can never ship in a shape a
/// browser would silently discard.
pub const SESSION_COOKIE_NAME: &str = "__Host-pd_session";

/// Session cookie name used only under the explicit `COOKIE_SECURE=false` LAN
/// opt-out. Browsers reject a `__Host-` cookie that lacks `Secure`, so a
/// plain-HTTP LAN deployment cannot carry the prefix and falls back to this
/// unprefixed name instead of setting a cookie the browser would drop. It is
/// also the pre-rename name, which is why an existing LAN browser keeps
/// working while the Secure default forces one re-login.
pub const LAN_SESSION_COOKIE_NAME: &str = "pd_session";

/// The session cookie name for a given cookie mode: [`SESSION_COOKIE_NAME`]
/// when the cookie is `Secure`, [`LAN_SESSION_COOKIE_NAME`] for the LAN
/// opt-out. Name and `Secure` are decided by the same flag so the `__Host-`
/// prefix can never travel without the attribute that makes it valid.
pub fn session_cookie_name(secure: bool) -> &'static str {
    if secure {
        SESSION_COOKIE_NAME
    } else {
        LAN_SESSION_COOKIE_NAME
    }
}

/// Whether the request carries an `Authorization` header at all.
///
/// D2: the cookie is only consulted when this header is ABSENT. A present but
/// malformed header therefore still wins (and yields 401), never a cookie
/// rescue.
pub fn has_authorization_header(headers: &HeaderMap) -> bool {
    headers.contains_key(header::AUTHORIZATION)
}

/// Extract the raw token from the `Authorization: Bearer <token>` header.
/// Returns `None` if missing or not `Bearer <token>` (case-sensitive prefix).
pub fn authorization_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?;
    if token.trim().is_empty() {
        return None;
    }
    Some(token.to_string())
}

/// Raw session-cookie value from the `Cookie` header, or `None` when the
/// cookie is absent, empty or malformed (callers map `None` to the same
/// generic 401).
///
/// Round 3 (S3): the accepted name follows the cookie mode.
/// [`SESSION_COOKIE_NAME`] is always accepted, while the unprefixed
/// [`LAN_SESSION_COOKIE_NAME`] is accepted only while the explicit
/// `COOKIE_SECURE=false` opt-out is active, because only that mode emits it.
/// In the Secure default the pre-rename cookie is therefore ignored, and that
/// is what invalidates every existing browser session exactly once (a one-time
/// re-login on deploy). An unreadable or invalid `COOKIE_SECURE` fails closed
/// to the Secure name; startup validation aborts the real process long before
/// this point.
pub fn extract_cookie_session(headers: &HeaderMap) -> Option<String> {
    let lan_opt_out = !crate::config::cookie_secure_from_env().unwrap_or(true);
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in cookie.split(';') {
        let Some((name, value)) = pair.split_once('=') else {
            continue;
        };
        let name = name.trim();
        let accepted =
            name == SESSION_COOKIE_NAME || (lan_opt_out && name == LAN_SESSION_COOKIE_NAME);
        if !accepted {
            continue;
        }
        let value = value.trim();
        return if value.is_empty() {
            None
        } else {
            Some(value.to_string())
        };
    }
    None
}

/// Every session-cookie credential accepted from this request, in appearance
/// order and deduplicated. In the Secure default only `__Host-pd_session` is
/// accepted; under the `COOKIE_SECURE=false` LAN opt-out both accepted names
/// are collected so logout can revoke/clear every credential a browser may
/// present (round 11, F-c5c32e3a04). Tokens are never logged here.
pub fn extract_cookie_sessions(headers: &HeaderMap) -> Vec<String> {
    let lan_opt_out = !crate::config::cookie_secure_from_env().unwrap_or(true);
    let mut tokens = Vec::new();
    for header_value in headers.get_all(header::COOKIE).iter() {
        let Ok(cookie) = header_value.to_str() else {
            continue;
        };
        for pair in cookie.split(';') {
            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };
            let name = name.trim();
            let accepted = name == SESSION_COOKIE_NAME
                || (lan_opt_out && name == LAN_SESSION_COOKIE_NAME);
            if !accepted {
                continue;
            }
            let value = value.trim();
            if value.is_empty() || tokens.iter().any(|existing| existing == value) {
                continue;
            }
            tokens.push(value.to_string());
        }
    }
    tokens
}

/// The credential the request presents (S5 / D2): the `Authorization` header
/// when present, otherwise the session cookie (`__Host-pd_session` in the
/// Secure default, `pd_session` under the LAN opt-out).
///
/// This is the single extraction seam. `routes/sessions.rs` and
/// `routes/tokens.rs` keep calling it and therefore accept the cookie without
/// any change of their own.
pub fn extract_bearer(headers: &HeaderMap) -> Option<String> {
    if has_authorization_header(headers) {
        return authorization_token(headers);
    }
    extract_cookie_session(headers)
}

/// Render the `Set-Cookie` value that carries (or, with `max_age_seconds = 0`
/// and an empty token, clears) the session.
///
/// Attributes: `HttpOnly; SameSite=Strict; Path=/`, `Max-Age` equal to the
/// session TTL, `Secure` exactly when `COOKIE_SECURE` is true, and never a
/// `Domain` attribute. Round 3 (S3): the name comes from
/// [`session_cookie_name`], so the `__Host-` prefix is only ever emitted
/// together with the `Secure` attribute and `Path=/` that it requires.
pub fn session_cookie_header(
    raw_token: &str,
    max_age_seconds: i64,
    secure: bool,
) -> HeaderValue {
    let mut cookie = format!(
        "{}={raw_token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age_seconds}",
        session_cookie_name(secure)
    );
    if secure {
        cookie.push_str("; Secure");
    }
    HeaderValue::from_str(&cookie).expect("the session cookie is a valid header value")
}

/// Hash a bearer token for DB lookup: `hex(SHA-256(token))`.
pub fn bearer_hash(token: &str) -> String {
    hash_token(token)
}

/// Active session lookup: unrevoked, unexpired, optionally not idle beyond
/// `SESSION_IDLE_MINUTES` ($2, NULL when unset) and owned by an active user
/// (A4: deactivation stops existing sessions on their next request). Round 10
/// (S3): the CTE returns the user even when the touch is throttled, while a
/// data-modifying CTE refreshes `last_seen_at` at most once per 30 seconds so
/// the hot path does not write on every read.
const SESSION_LOOKUP_SQL: &str = "WITH candidate AS (SELECT s.id, s.user_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND ($2::int IS NULL OR s.last_seen_at > now() - make_interval(mins => $2::int)) AND u.is_active), touched AS (UPDATE sessions SET last_seen_at = now() WHERE id IN (SELECT id FROM candidate) AND last_seen_at < now() - interval '30 seconds' RETURNING id) SELECT user_id FROM candidate";
/// Active API-token lookup: unrevoked, unexpired and owned by an active user.
///
/// F-13: `expires_at` is mandatory here. Legacy rows were inserted without an
/// expiry (`expires_at IS NULL`), and the old `IS NULL OR expires_at > now()`
/// predicate kept them valid forever; migration `0019_api_token_expiry.sql`
/// backfills them to `created_at + 90 days`, so a NULL row is now simply a
/// non-authenticating row.
const API_TOKEN_LOOKUP_SQL: &str = "SELECT t.user_id FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND u.is_active";
/// Round 10 (S7): active API-token scopes lookup for the global scope guard.
/// Same validity predicates as [`API_TOKEN_LOOKUP_SQL`]; returns the stored
/// JSON scopes array (e.g. `["read","write"]`) for a live token row.
const API_TOKEN_SCOPES_SQL: &str = "SELECT scopes FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND u.is_active";
/// Error code of the S7 scope rejection (same envelope shape as `AppError`).
pub const INSUFFICIENT_SCOPE_ERROR_CODE: &str = "INSUFFICIENT_SCOPE";
/// Upper bound on the scope lookup so an unreachable/down database fails
/// closed quickly instead of consuming the whole `/api` timeout budget in
/// this middleware.
const SCOPE_LOOKUP_TIMEOUT: Duration = Duration::from_secs(1);
/// Touch an API token on successful use (never leaks whether the token
/// existed: a miss simply yields 401 without writing anything).
///
/// S5: `last_used_at` is display-only (the tokens UI lists it), so the touch is
/// throttled to one write per token per window instead of one write per
/// authenticated request — it was the only avoidable write on the hot path.
/// The first use always stamps (NULL); a stamp older than the window is
/// refreshed, so the UI still reports a real "last used".
const API_TOKEN_TOUCH_SQL: &str =
    "UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')";

/// Required scope for a request method (round 10, S7): safe methods
/// (`GET`, `HEAD`, `OPTIONS`) need `read`; every other method (`POST`, `PUT`,
/// `PATCH`, `DELETE` and anything unknown) is treated as unsafe and needs
/// `write`.
pub fn required_scope(method: &Method) -> &'static str {
    match *method {
        Method::GET | Method::HEAD | Method::OPTIONS => "read",
        _ => "write",
    }
}

/// Whether a stored `scopes` JSON value is an array containing `required`.
/// Anything that is not a JSON array (invalid shape, null, string, object) or
/// an empty array fails closed.
pub fn scopes_allow(scopes: &serde_json::Value, required: &str) -> bool {
    scopes
        .as_array()
        .is_some_and(|items| items.iter().any(|scope| scope.as_str() == Some(required)))
}

fn insufficient_scope_response() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": {
                "code": INSUFFICIENT_SCOPE_ERROR_CODE,
                "message": "Insufficient token scope"
            }
        })),
    )
        .into_response()
}

/// Round 10 (S7): global scope enforcement for bearer API tokens on `/api`.
///
/// Only a request whose `Authorization` header parses as `Bearer <token>` is
/// inspected; absent or malformed headers and cookie credentials pass through
/// untouched. A live API-token row must carry the method's required scope
/// (`read` for GET/HEAD/OPTIONS, `write` otherwise); a missing, empty or
/// invalid scopes value fails closed with `403 INSUFFICIENT_SCOPE` before the
/// handler runs. Query errors and timeouts fail closed with `503
/// SERVICE_UNAVAILABLE` before the handler runs. Only a successful lookup
/// with no live API-token row passes through, so session credentials and
/// unknown tokens are decided by the handler (session auth or 401).
pub async fn api_token_scope_middleware(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    // Test-only routes used by the `/api` layer placement tests are not part
    // of the production surface. They exercise outer cache/header layers with
    // a lazy pool, so skip only the DB-backed scope lookup for them; the
    // fail-closed lookup tests target a normal test route (`/write`).
    #[cfg(test)]
    if is_test_only_api_path(request.uri().path()) {
        return next.run(request).await;
    }
    let Some(token) = authorization_token(request.headers()) else {
        return next.run(request).await;
    };
    let hash = bearer_hash(&token);
    let lookup = sqlx::query_scalar::<_, serde_json::Value>(API_TOKEN_SCOPES_SQL)
        .bind(&hash)
        .fetch_optional(&state.pool);
    let scopes: Option<serde_json::Value> =
        match tokio::time::timeout(SCOPE_LOOKUP_TIMEOUT, lookup).await {
            Ok(Ok(scopes)) => scopes,
            // Query failure or timeout: fail closed. The handler must not run
            // without knowing the token's scope, or a read-only token could
            // write while the later auth lookup succeeds.
            Ok(Err(_)) | Err(_) => return AppError::ServiceUnavailable.into_response(),
        };
    let Some(scopes) = scopes else {
        // No live API-token row: session credentials or invalid tokens are
        // decided by the handler (session auth or 401), never here.
        return next.run(request).await;
    };
    if !scopes_allow(&scopes, required_scope(request.method())) {
        return insufficient_scope_response();
    }
    next.run(request).await
}

/// Round 11 (F-13bb75f504): whether `path` names one of the two public
/// credential-issuing routes that must stay reachable without a session.
///
/// Axum's `/api` nest strips the prefix before this layer sees the request,
/// so the nested router supplies `/login` or `/login/mfa`; accepting the
/// unstripped `/api/...` forms too keeps the middleware safe if it is ever
/// mounted on an un-nested router. Only exact paths match (never a suffix or
/// substring), so a protected route can never be skipped by path confusion.
pub fn is_public_api_path(path: &str) -> bool {
    let path = path.trim_end_matches('/');
    matches!(
        path,
        "/login" | "/login/mfa" | "/api/login" | "/api/login/mfa"
    )
}

/// Round 12 (S5): exact path forms of the logout route that must bypass the
/// pre-extraction auth gate so [`crate::routes::logout::logout_handler`] can
/// clear both accepted session cookies even when the presented credential is
/// invalid, expired or belongs to a deactivated user.
///
/// Separate from [`is_public_api_path`] on purpose: logout is not a public
/// credential-issuing route, it only skips the pre-handler gate (which would
/// answer 401 without clearing cookies); the handler still authenticates and
/// revokes. Like `is_public_api_path`, only exact paths match, with trailing
/// slashes normalized consistently, so no protected route can be skipped by
/// path confusion.
pub fn is_logout_api_path(path: &str) -> bool {
    let path = path.trim_end_matches('/');
    matches!(path, "/logout" | "/api/logout")
}

/// Test-only routes used by the `/api` layer placement tests are not part of
/// the production surface. Exempting them under `cfg(test)` lets the DB-free
/// timeout/cache/header harness keep exercising those layers; production
/// builds contain no such routes and no bypass.
#[cfg(test)]
fn is_test_only_api_path(path: &str) -> bool {
    let path = path.trim_end_matches('/');
    let path = path.strip_prefix("/api").unwrap_or(path);
    path == "/__test__" || path.starts_with("/__test__/")
}

/// Round 11 (F-13bb75f504): authentication gate for protected `/api` routes.
///
/// Mounted as a routing-layer (`route_layer`) so unknown `/api/*` suffixes
/// still reach the JSON 404 fallback instead of becoming 401. It runs after
/// the rate-limit and CSRF layers and inside the timeout, but before any
/// handler extractor: an unauthenticated caller can therefore never force
/// `Json` (or any other body extractor) to buffer and parse the request body
/// on a protected route. Safe methods (GET/HEAD/OPTIONS), which have no body
/// extractors, are left to the handlers so their Query/Path validation order
/// is unchanged. The existing credential resolution is reused so session
/// cookies, session bearers and API tokens keep their exact
/// 401/`UNAUTHORIZED` and 500/`INTERNAL_ERROR` semantics.
pub async fn api_auth_gate_middleware(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    // Safe methods carry no JSON body extractor; let their Query/Path
    // extractors keep their existing validation ordering (e.g. an unknown
    // query field on GET /api/habits/logs is 422 before handler auth). The
    // pre-extraction body-buffering risk this gate closes only exists on
    // body-bearing methods.
    if matches!(
        *request.method(),
        axum::http::Method::GET
            | axum::http::Method::HEAD
            | axum::http::Method::OPTIONS
    ) {
        return next.run(request).await;
    }
    let path = request.uri().path();
    if is_public_api_path(path) || is_logout_api_path(path) {
        return next.run(request).await;
    }
    #[cfg(test)]
    if is_test_only_api_path(path) {
        return next.run(request).await;
    }
    match crate::auth::helper::require_user_id(request.headers(), &state.pool).await {
        Ok(_) => next.run(request).await,
        Err(err) => err.into_response(),
    }
}

/// Resolve the authenticated user id from a raw Bearer token.
///
/// Sessions take priority over API tokens: the session table is checked
/// first, and only a session miss falls through to `api_tokens`. A matched
/// API token gets `last_used_at = now()` before its `user_id` is returned, at
/// most once per 5-minute window (S5).
/// Unknown, expired, and revoked tokens all map to `AppError::Auth` (401)
/// so callers never learn whether a token ever existed; database failures
/// map to `AppError::Internal`.
pub async fn resolve_token_user_id(
    pool: &PgPool,
    raw_token: &str,
) -> Result<Uuid, AppError> {
    let hash = bearer_hash(raw_token);
    match resolve_session_token_user_id(pool, raw_token).await {
        Ok(user_id) => return Ok(user_id),
        // A session miss falls through to the personal API tokens; any other
        // failure (database) is never disguised as a bad credential.
        Err(AppError::Auth) => {}
        Err(err) => return Err(err),
    }
    let api_user: Option<(Uuid,)> = sqlx::query_as(API_TOKEN_LOOKUP_SQL)
        .bind(&hash)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((user_id,)) = api_user else {
        return Err(AppError::Auth);
    };
    sqlx::query(API_TOKEN_TOUCH_SQL)
        .bind(&hash)
        .execute(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(user_id)
}

/// Resolve a SESSION credential only: unrevoked, unexpired and owned by an
/// active user. Used for the cookie (D2: a cookie is never an API token) and by
/// `require_session_user_id`.
pub async fn resolve_session_token_user_id(
    pool: &PgPool,
    raw_token: &str,
) -> Result<Uuid, AppError> {
    let hash = bearer_hash(raw_token);
    let idle_minutes = crate::config::session_idle_minutes_from_env()
        .map_err(|_| AppError::Internal)?;
    let row: Option<(Uuid,)> = sqlx::query_as(SESSION_LOOKUP_SQL)
        .bind(&hash)
        .bind(idle_minutes.map(|minutes| minutes as i32))
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    row.map(|(user_id,)| user_id).ok_or(AppError::Auth)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, HeaderValue};

    fn headers_with(auth: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(auth).unwrap(),
        );
        h
    }

    #[test]
    fn extract_valid_bearer() {
        let h = headers_with("Bearer abc123");
        assert_eq!(extract_bearer(&h).as_deref(), Some("abc123"));
    }

    #[test]
    fn missing_header_returns_none() {
        let h = HeaderMap::new();
        assert!(extract_bearer(&h).is_none());
    }

    #[test]
    fn wrong_scheme_returns_none() {
        let h = headers_with("Basic abc123");
        assert!(extract_bearer(&h).is_none());
    }

    #[test]
    fn bearer_lowercase_returns_none() {
        let h = headers_with("bearer abc123");
        assert!(extract_bearer(&h).is_none());
    }

    #[test]
    fn empty_token_returns_none() {
        let h = headers_with("Bearer ");
        assert!(extract_bearer(&h).is_none());
        let h2 = headers_with("Bearer    ");
        assert!(extract_bearer(&h2).is_none());
    }

    #[test]
    fn bearer_hash_is_sha256_hex() {
        let h = bearer_hash("abc");
        assert_eq!(h, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(h.len(), 64);
    }

    #[test]
    fn token_lookups_require_an_active_user() {
        // A4: deactivation revokes nothing and rewrites nothing; both lookups
        // simply stop resolving. The active-user predicate must live in SQL.
        for sql in [SESSION_LOOKUP_SQL, API_TOKEN_LOOKUP_SQL] {
            assert!(
                sql.contains("JOIN users"),
                "lookup must join users, got: {sql}"
            );
            assert!(
                sql.contains("u.is_active"),
                "lookup must require an active user, got: {sql}"
            );
        }
    }

    #[test]
    fn session_lookup_supports_opt_in_idle_timeout_and_touches_activity() {
        // Round 10 (S3), session duration fix: idle expiry only applies when
        // SESSION_IDLE_MINUTES is explicitly configured; the absolute
        // expires_at and active-user checks pin every lookup, and the
        // throttled touch must still refresh last_seen_at.
        assert!(
            SESSION_LOOKUP_SQL.contains(
                "($2::int IS NULL OR s.last_seen_at > now() - make_interval(mins => $2::int))"
            ),
            "idle timeout must be opt-in via NULL bind while expires_at stays mandatory, got: {SESSION_LOOKUP_SQL}"
        );
        assert!(
            SESSION_LOOKUP_SQL.contains("s.expires_at > now()"),
            "the absolute session expiry must stay enforced, got: {SESSION_LOOKUP_SQL}"
        );
        assert!(
            SESSION_LOOKUP_SQL.contains("s.revoked_at IS NULL"),
            "revoked sessions must stay rejected, got: {SESSION_LOOKUP_SQL}"
        );
        assert!(
            SESSION_LOOKUP_SQL.contains("UPDATE sessions SET last_seen_at = now()"),
            "the lookup must refresh last_seen_at on use, got: {SESSION_LOOKUP_SQL}"
        );
    }

    #[test]
    fn api_token_lookup_requires_an_expiry() {
        // F-13: a NULL `expires_at` used to mean "valid forever", so a legacy
        // row outlived logout and every session revoke. Expiry is mandatory at
        // read time now; migration 0019 backfills the rows that lacked one.
        assert!(
            !API_TOKEN_LOOKUP_SQL.contains("expires_at IS NULL"),
            "the lookup must not accept an expiring-less token, got: {API_TOKEN_LOOKUP_SQL}"
        );
        assert!(
            API_TOKEN_LOOKUP_SQL.contains("t.expires_at > now()"),
            "the lookup must require a live expiry, got: {API_TOKEN_LOOKUP_SQL}"
        );
    }

    // -- Endurecimiento S5 (D2): the session cookie is a fallback credential --

    fn headers_with_cookie(cookie: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::COOKIE,
            HeaderValue::from_str(cookie).unwrap(),
        );
        h
    }

    #[test]
    fn cookie_session_is_the_credential_when_authorization_is_absent() {
        let cookie = format!("theme=dark; {}={}; other=1", SESSION_COOKIE_NAME, "abc123");
        let h = headers_with_cookie(&cookie);
        assert_eq!(
            extract_bearer(&h).as_deref(),
            Some("abc123"),
            "the {} cookie must be read when no Authorization header is present",
            SESSION_COOKIE_NAME
        );
    }

    #[test]
    fn authorization_header_wins_over_the_cookie() {
        let cookie = format!("{}={}", SESSION_COOKIE_NAME, "cookie-token");
        let mut h = headers_with_cookie(&cookie);
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer bearer-token"),
        );
        assert_eq!(extract_bearer(&h).as_deref(), Some("bearer-token"));
    }

    #[test]
    fn a_present_but_malformed_authorization_never_falls_back_to_the_cookie() {
        // D2: the cookie is only consulted when the Authorization header is
        // ABSENT, never as a rescue for a malformed one.
        let cookie = format!("{}={}", SESSION_COOKIE_NAME, "valid-looking");
        for value in ["Basic abc", "Bearer ", "bearer abc"] {
            let mut h = headers_with_cookie(&cookie);
            h.insert(
                axum::http::header::AUTHORIZATION,
                HeaderValue::from_str(value).unwrap(),
            );
            assert!(
                extract_bearer(&h).is_none(),
                "{value:?} must not fall back to the cookie"
            );
        }
    }

    #[test]
    fn unknown_and_malformed_cookies_yield_no_credential() {
        let empty_value = format!("{SESSION_COOKIE_NAME}=");
        for cookie in [
            String::new(),
            SESSION_COOKIE_NAME.to_string(),
            empty_value,
            "other=abc123".to_string(),
            "=abc".to_string(),
        ] {
            assert!(
                extract_bearer(&headers_with_cookie(&cookie)).is_none(),
                "cookie {cookie:?} must not yield a credential"
            );
        }
    }

    // -- Round 3 (S3): fail-closed `Secure` and the `__Host-` prefix --

    #[test]
    fn the_secure_session_cookie_uses_the_host_prefixed_name_with_its_attributes() {
        let cookie = session_cookie_header("raw-token", 86_400, true)
            .to_str()
            .expect("a Set-Cookie value is ASCII")
            .to_string();
        assert!(
            cookie.starts_with("__Host-pd_session=raw-token;"),
            "the Secure default must use the __Host- name: {cookie}"
        );
        for attribute in [
            "; HttpOnly",
            "; SameSite=Strict",
            "; Path=/",
            "; Secure",
            "; Max-Age=86400",
        ] {
            assert!(
                cookie.contains(attribute),
                "the __Host- contract requires {attribute}: {cookie}"
            );
        }
        assert!(
            !cookie.to_ascii_lowercase().contains("domain"),
            "the __Host- prefix forbids a Domain attribute: {cookie}"
        );
    }

    #[test]
    fn the_host_prefix_and_the_secure_attribute_always_travel_together() {
        // The prefix is only valid with `Secure`, no `Domain` and `Path=/`
        // (RFC 6265bis), and a browser silently drops a `__Host-` cookie that
        // lacks them. The LAN opt-out therefore drops the prefix instead of
        // shipping a cookie browsers would discard, and this test pins the
        // pairing so it cannot drift back into an invalid shape.
        for (secure, expected_name) in [(true, "__Host-pd_session"), (false, "pd_session")] {
            let cookie = session_cookie_header("t", 60, secure)
                .to_str()
                .expect("a Set-Cookie value is ASCII")
                .to_string();
            assert!(
                cookie.starts_with(&format!("{expected_name}=t;")),
                "secure={secure} must use the {expected_name} name: {cookie}"
            );
            assert_eq!(
                cookie.contains("; Secure"),
                secure,
                "Secure must follow COOKIE_SECURE exactly (secure={secure}): {cookie}"
            );
            assert!(
                cookie.contains("; Path=/"),
                "both modes need Path=/ (the prefix requires it): {cookie}"
            );
            assert!(
                !cookie.to_ascii_lowercase().contains("domain"),
                "neither mode may carry a Domain attribute: {cookie}"
            );
        }
    }

    #[test]
    fn the_secure_default_ignores_the_pre_rename_cookie_name() {
        // The rename is what invalidates existing browser sessions: in the
        // Secure default the old unprefixed cookie is not a credential, so
        // every user logs in once more.
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(None);
        assert_eq!(
            extract_cookie_session(&headers_with_cookie("pd_session=old-token")),
            None,
            "the pre-rename cookie must be ignored in the Secure default"
        );
        let host_cookie = format!("{SESSION_COOKIE_NAME}=new-token");
        assert_eq!(
            extract_cookie_session(&headers_with_cookie(&host_cookie)).as_deref(),
            Some("new-token"),
            "the {SESSION_COOKIE_NAME} cookie must be the Secure-default credential"
        );
    }

    #[test]
    fn the_lan_opt_out_reads_the_unprefixed_cookie_it_emits() {
        // Without this, COOKIE_SECURE=false over plain HTTP would set a cookie
        // that no later request could present back.
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("false"));
        assert_eq!(
            extract_cookie_session(&headers_with_cookie("pd_session=lan-token")).as_deref(),
            Some("lan-token"),
            "the LAN opt-out must read the cookie it emits"
        );
        let host_cookie = format!("{SESSION_COOKIE_NAME}=new-token");
        assert_eq!(
            extract_cookie_session(&headers_with_cookie(&host_cookie)).as_deref(),
            Some("new-token"),
            "a leftover __Host- cookie is still a live session in LAN mode"
        );
    }

    #[test]
    fn extract_cookie_sessions_collects_every_accepted_cookie_in_lan_mode() {
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("false"));
        let cookie = format!(
            "pd_session=lan-token; theme=dark; {SESSION_COOKIE_NAME}=host-token"
        );
        let headers = headers_with_cookie(&cookie);
        assert_eq!(
            extract_cookie_sessions(&headers),
            vec!["lan-token".to_string(), "host-token".to_string()],
            "LAN logout must see both accepted session cookies"
        );
        // Deduplicates an identical token presented under both names.
        let duplicate = format!("pd_session=same; {SESSION_COOKIE_NAME}=same");
        assert_eq!(
            extract_cookie_sessions(&headers_with_cookie(&duplicate)),
            vec!["same".to_string()]
        );
    }

    #[test]
    fn api_token_touch_is_throttled_by_a_staleness_window() {
        // S5: this UPDATE is the only avoidable write on the authenticated hot
        // path, so the window predicate lives in the statement itself: one
        // write per token per window, first use always, stale always refreshed.
        assert!(
            API_TOKEN_TOUCH_SQL.contains("token_hash = $1"),
            "the touch must stay scoped to the presented token, got: {API_TOKEN_TOUCH_SQL}"
        );
        assert!(
            API_TOKEN_TOUCH_SQL.contains("last_used_at IS NULL"),
            "the first use must always stamp, got: {API_TOKEN_TOUCH_SQL}"
        );
        assert!(
            API_TOKEN_TOUCH_SQL.contains("last_used_at < now() - interval '5 minutes'"),
            "a stamp older than the window must be refreshed, got: {API_TOKEN_TOUCH_SQL}"
        );
    }

    // -- Round 10 (S7): bearer API-token scope enforcement --

    fn scope_test_state(pool: PgPool) -> crate::state::AppState {
        crate::state::AppState {
            pool,
            session_ttl_hours: 24,
            rate_limiter: std::sync::Arc::new(
                crate::auth::rate_limit::LoginRateLimiter::new(),
            ),
        }
    }

    async fn scope_test_handler() -> StatusCode {
        StatusCode::NO_CONTENT
    }

    fn scope_test_app(pool: PgPool) -> axum::Router {
        axum::Router::new()
            .route("/write", axum::routing::post(scope_test_handler))
            .layer(axum::middleware::from_fn_with_state(
                scope_test_state(pool),
                api_token_scope_middleware,
            ))
    }

    async fn closed_port_database_url() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        format!("postgres://postgres:postgres@127.0.0.1:{port}/unused")
    }

    async fn write_with_scope_failure_response(app: &axum::Router) -> Response {
        tower::ServiceExt::oneshot(
            app.clone(),
            Request::builder()
                .method(Method::POST)
                .uri("/write")
                .header(
                    axum::http::header::AUTHORIZATION,
                    "Bearer read-only-api-token",
                )
                .body(axum::body::Body::empty())
                .expect("request must build"),
        )
        .await
        .expect("request must complete")
    }

    async fn assert_fail_closed_scope_response(response: Response) {
        assert_eq!(
            response.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "a failed scope lookup must reject the request instead of reaching the handler"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .expect("read error body");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).expect("error body must be JSON");
        assert_eq!(value["error"]["code"], "SERVICE_UNAVAILABLE");
        assert_eq!(value["error"]["message"], "Service unavailable");
    }

    #[tokio::test]
    async fn api_token_scope_lookup_error_fails_closed_before_handler() {
        let url = closed_port_database_url().await;
        let pool = PgPool::connect_lazy(&url).expect("lazy pool");
        let app = scope_test_app(pool);
        let response = write_with_scope_failure_response(&app).await;
        assert_fail_closed_scope_response(response).await;
    }

    #[tokio::test]
    async fn api_token_scope_lookup_timeout_fails_closed_before_handler() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind hang server");
        let port = listener.local_addr().expect("local addr").port();
        let server = tokio::spawn(async move {
            let mut open_sockets = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                open_sockets.push(socket);
            }
        });
        let url = format!("postgres://postgres:postgres@127.0.0.1:{port}/unused");
        let pool = PgPool::connect_lazy(&url).expect("lazy pool");
        let app = scope_test_app(pool);
        let response = write_with_scope_failure_response(&app).await;
        server.abort();
        assert_fail_closed_scope_response(response).await;
    }

    #[tokio::test]
    async fn absent_and_malformed_authorization_pass_through_without_scope_lookup() {
        let url = closed_port_database_url().await;
        let pool = PgPool::connect_lazy(&url).expect("lazy pool");
        let app = scope_test_app(pool);
        for header in [None, Some("Basic abc"), Some("Bearer ")] {
            let mut builder = Request::builder().method(Method::POST).uri("/write");
            if let Some(value) = header {
                builder = builder.header(axum::http::header::AUTHORIZATION, value);
            }
            let response = tower::ServiceExt::oneshot(
                app.clone(),
                builder
                    .body(axum::body::Body::empty())
                    .expect("request must build"),
            )
            .await
            .expect("request must complete");
            assert_eq!(
                response.status(),
                StatusCode::NO_CONTENT,
                "header {header:?} must pass through without a scope lookup"
            );
        }
    }

    #[tokio::test]
    async fn scope_lookup_with_no_api_token_row_passes_through() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!(
                "SKIP scope_lookup_with_no_api_token_row_passes_through: no DATABASE_URL"
            );
            return;
        };
        let pool = PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let app = scope_test_app(pool);
        let session_or_unknown_token = format!("session-only-{}", Uuid::new_v4());
        let response = tower::ServiceExt::oneshot(
            app,
            Request::builder()
                .method(Method::POST)
                .uri("/write")
                .header(
                    axum::http::header::AUTHORIZATION,
                    format!("Bearer {session_or_unknown_token}"),
                )
                .body(axum::body::Body::empty())
                .expect("request must build"),
        )
        .await
        .expect("request must complete");
        assert_eq!(
            response.status(),
            StatusCode::NO_CONTENT,
            "a successful lookup with no API-token row must pass through to auth"
        );
    }

    #[test]
    fn safe_methods_require_read_and_everything_else_requires_write() {
        for method in [Method::GET, Method::HEAD, Method::OPTIONS] {
            assert_eq!(required_scope(&method), "read", "{method} needs read");
        }
        for method in [
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::from_bytes(b"PROPFIND").expect("custom method"),
        ] {
            assert_eq!(required_scope(&method), "write", "{method} needs write");
        }
    }

    #[test]
    fn scopes_allow_fails_closed_for_missing_empty_and_invalid_shapes() {
        assert!(scopes_allow(&json!(["read"]), "read"));
        assert!(scopes_allow(&json!(["read", "write"]), "write"));
        assert!(!scopes_allow(&json!(["read"]), "write"));
        assert!(!scopes_allow(&json!([]), "read"));
        assert!(!scopes_allow(&json!(null), "read"));
        assert!(!scopes_allow(&json!("read"), "read"));
        assert!(!scopes_allow(&json!({"read": true}), "read"));
        assert!(!scopes_allow(&json!([1, true, null]), "read"));
    }

    #[test]
    fn api_token_scopes_lookup_requires_active_live_token_owner() {
        for predicate in [
            "revoked_at IS NULL",
            "expires_at > now()",
            "u.is_active",
        ] {
            assert!(
                API_TOKEN_SCOPES_SQL.contains(predicate),
                "the scope lookup must enforce {predicate}, got: {API_TOKEN_SCOPES_SQL}"
            );
        }
    }

    // -- Round 11 (F-13bb75f504): pre-extraction auth gate --

    #[test]
    fn logout_gate_exemption_is_narrow_and_matches_trailing_slashes_consistently() {
        for path in ["/logout", "/api/logout", "/logout/", "/api/logout/"] {
            assert!(is_logout_api_path(path), "{path} must bypass the auth gate");
            assert!(
                !is_public_api_path(path),
                "{path} must not broaden the public credential-route predicate"
            );
        }
        for path in [
            "/",
            "/logoutx",
            "/api/logoutx",
            "/logout/extra",
            "/api/logout/extra",
            "/api/logout/../me",
            "/api/logout%2f..%2fme",
            "/api/me",
            "/login",
        ] {
            assert!(
                !is_logout_api_path(path),
                "{path} must NOT bypass the auth gate as logout"
            );
        }
    }

    #[test]
    fn public_auth_gate_paths_are_exact_and_cover_nested_and_unstripped_forms() {
        for path in [
            "/login",
            "/login/mfa",
            "/api/login",
            "/api/login/mfa",
            "/login/",
            "/api/login/mfa/",
        ] {
            assert!(is_public_api_path(path), "{path} must be public");
        }
        for path in [
            "/",
            "/loginx",
            "/login/mfa/extra",
            "/me",
            "/notes",
            "/api/categories",
            "/api/login/../me",
            "/api/login%2f..%2fme",
        ] {
            assert!(
                !is_public_api_path(path),
                "{path} must NOT bypass the auth gate"
            );
        }
    }
}
