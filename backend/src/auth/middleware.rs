use axum::http::{header, HeaderMap, HeaderValue};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{auth::tokens::hash_token, error::AppError};

/// Name of the browser session cookie (endurecimiento S5, D3).
pub const SESSION_COOKIE_NAME: &str = "pd_session";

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

/// Raw `pd_session` value from the `Cookie` header, or `None` when the cookie
/// is absent, empty or malformed (callers map `None` to the same generic 401).
pub fn extract_cookie_session(headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in cookie.split(';') {
        let Some((name, value)) = pair.split_once('=') else {
            continue;
        };
        if name.trim() != SESSION_COOKIE_NAME {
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

/// The credential the request presents (S5 / D2): the `Authorization` header
/// when present, otherwise the `pd_session` cookie.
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
/// D3 attributes: `HttpOnly; SameSite=Strict; Path=/`, `Max-Age` equal to the
/// session TTL, and `Secure` only when `COOKIE_SECURE` is true.
pub fn session_cookie_header(
    raw_token: &str,
    max_age_seconds: i64,
    secure: bool,
) -> HeaderValue {
    let mut cookie = format!(
        "{SESSION_COOKIE_NAME}={raw_token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age_seconds}"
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

/// Active session lookup: unrevoked, unexpired and owned by an active user
/// (A4: deactivation stops existing sessions on their next request).
const SESSION_LOOKUP_SQL: &str = "SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.is_active";
/// Active API-token lookup: unrevoked, unexpired and owned by an active user.
///
/// F-13: `expires_at` is mandatory here. Legacy rows were inserted without an
/// expiry (`expires_at IS NULL`), and the old `IS NULL OR expires_at > now()`
/// predicate kept them valid forever; migration `0019_api_token_expiry.sql`
/// backfills them to `created_at + 90 days`, so a NULL row is now simply a
/// non-authenticating row.
const API_TOKEN_LOOKUP_SQL: &str = "SELECT t.user_id FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND u.is_active";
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
    let row: Option<(Uuid,)> = sqlx::query_as(SESSION_LOOKUP_SQL)
        .bind(&hash)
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
        let h = headers_with_cookie("theme=dark; pd_session=abc123; other=1");
        assert_eq!(
            extract_bearer(&h).as_deref(),
            Some("abc123"),
            "the pd_session cookie must be read when no Authorization header is present"
        );
    }

    #[test]
    fn authorization_header_wins_over_the_cookie() {
        let mut h = headers_with_cookie("pd_session=cookie-token");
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
        for value in ["Basic abc", "Bearer ", "bearer abc"] {
            let mut h = headers_with_cookie("pd_session=valid-looking");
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
        for cookie in ["", "pd_session", "pd_session=", "other=abc123", "=abc"] {
            assert!(
                extract_bearer(&headers_with_cookie(cookie)).is_none(),
                "cookie {cookie:?} must not yield a credential"
            );
        }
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
}
