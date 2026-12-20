use axum::http::HeaderMap;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{auth::middleware, error::AppError};

/// Resolve the authenticated user id from the presenting credential: the
/// `Authorization: Bearer` token when the header is present (session or
/// personal API token), otherwise the `__Host-pd_session` cookie (the
/// unprefixed `pd_session` name only in the explicit `COOKIE_SECURE=false`
/// LAN mode) resolved as a SESSION only (endurecimiento S5, D2; round 3, S3).
///
/// Sessions take priority over API tokens in the header path; a matched API
/// token gets its `last_used_at` touched (see
/// `middleware::resolve_token_user_id`). The cookie path never accepts an API
/// token: the browser cookie is minted by `/api/login` as a session and stays
/// one.
///
/// Returns `AppError::Auth` (401) when the header/cookie is missing, malformed
/// or does not resolve to an active, unexpired, unrevoked credential. Database
/// failures map to `AppError::Internal` so infrastructure problems are never
/// confused with bad credentials. Never leaks whether a token ever existed.
pub async fn require_user_id(headers: &HeaderMap, pool: &PgPool) -> Result<Uuid, AppError> {
    if middleware::has_authorization_header(headers) {
        let token = middleware::extract_bearer(headers).ok_or(AppError::Auth)?;
        return middleware::resolve_token_user_id(pool, &token).await;
    }
    let token = middleware::extract_cookie_session(headers).ok_or(AppError::Auth)?;
    middleware::resolve_session_token_user_id(pool, &token).await
}

/// Resolve the authenticated user id from a SESSION credential ONLY: the
/// session `Authorization: Bearer` token or the session cookie
/// (`__Host-pd_session`; `pd_session` only in the LAN opt-out mode). Personal
/// API tokens (`api_tokens`) are rejected with 401: sessions create
/// credentials, API tokens never mint new ones, so a leaked API token cannot be
/// used to issue fresh credentials around a revocation. Same 401/500 mapping
/// contract as [`require_user_id`].
pub async fn require_session_user_id(
    headers: &HeaderMap,
    pool: &PgPool,
) -> Result<Uuid, AppError> {
    let token = middleware::extract_bearer(headers).ok_or(AppError::Auth)?;
    middleware::resolve_session_token_user_id(pool, &token).await
}

/// Instance owner lookup: the earliest-created user account, with `id` as the
/// deterministic tie-break when two rows share `created_at`.
const INSTANCE_OWNER_SQL: &str = "SELECT id FROM users ORDER BY created_at ASC, id ASC LIMIT 1";

/// Whether `user_id` is the instance owner (earliest-created account). Shared
/// global catalog writes are gated on this; database failures map to
/// `AppError::Internal` so they fail closed.
pub async fn is_instance_owner(pool: &PgPool, user_id: Uuid) -> Result<bool, AppError> {
    let owner: Option<Uuid> = sqlx::query_scalar(INSTANCE_OWNER_SQL)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(owner == Some(user_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, HeaderValue};
    use axum::response::IntoResponse;

    /// Lazy pool that never connects — safe for tests that must fail
    /// before touching the database (missing/malformed headers).
    fn lazy_pool() -> PgPool {
        PgPool::connect_lazy("postgres://localhost:1/unused")
            .expect("lazy pool construction must succeed")
    }

    fn headers_with(auth: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(auth).unwrap(),
        );
        h
    }

    /// Real pool from `DATABASE_URL`, or `None` when no database is
    /// available (local unit runs). DB-backed tests skip honestly instead
    /// of failing without infrastructure.
    fn test_pool() -> Option<PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    fn assert_unauthorized(err: AppError) {
        let resp = err.into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn instance_owner_sql_orders_by_created_at_then_id_and_limits_one() {
        assert!(INSTANCE_OWNER_SQL.contains("ORDER BY created_at ASC, id ASC LIMIT 1"));
    }

    #[tokio::test]
    async fn missing_header_is_401() {
        let pool = lazy_pool();
        let err = require_user_id(&HeaderMap::new(), &pool).await.unwrap_err();
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn wrong_scheme_is_401() {
        let pool = lazy_pool();
        let err = require_user_id(&headers_with("Basic abc123"), &pool)
            .await
            .unwrap_err();
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn empty_bearer_token_is_401() {
        let pool = lazy_pool();
        let err = require_user_id(&headers_with("Bearer "), &pool)
            .await
            .unwrap_err();
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn unknown_token_is_401() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP unknown_token_is_401: no DATABASE_URL");
            return;
        };
        let err = require_user_id(&headers_with("Bearer does-not-exist"), &pool)
            .await
            .unwrap_err();
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn expired_session_is_401() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP expired_session_is_401: no DATABASE_URL");
            return;
        };
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-expired-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() - interval '1 hour')",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed expired session");
        let err = require_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .unwrap_err();
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn valid_session_returns_user_id() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP valid_session_returns_user_id: no DATABASE_URL");
            return;
        };
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-valid-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed valid session");
        let got = require_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .expect("valid session resolves");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_eq!(got, user_id);
    }

    // -- A4: users.is_active is enforced on session and API-token lookups --

    async fn seed_deactivated_user_with_session(pool: &PgPool) -> (Uuid, String) {
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-deactivated-session-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(pool)
        .await
        .expect("seed valid session");
        sqlx::query("UPDATE users SET is_active = false WHERE id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("deactivate user");
        (user_id, raw)
    }

    #[tokio::test]
    async fn deactivated_session_is_401() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP deactivated_session_is_401: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_deactivated_user_with_session(&pool).await;
        let err = require_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .unwrap_err();
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn deactivated_session_is_401_for_require_session_user_id() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP deactivated_session_is_401_for_require_session_user_id: no DATABASE_URL"
            );
            return;
        };
        let (user_id, raw) = seed_deactivated_user_with_session(&pool).await;
        let err = require_session_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .unwrap_err();
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn deactivated_api_token_is_401() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP deactivated_api_token_is_401: no DATABASE_URL");
            return;
        };
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-deactivated-token-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, revoked_at) VALUES ($1, $2, $3, $4, NULL, NULL)",
        )
        .bind(user_id)
        .bind("helper deactivated token")
        .bind(&hash)
        .bind("pd_test")
        .execute(&pool)
        .await
        .expect("seed api token");
        sqlx::query("UPDATE users SET is_active = false WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("deactivate user");
        let err = require_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .unwrap_err();
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
    }

    // -- Endurecimiento S5 (D2): cookie-authenticated sessions --

    fn cookie_headers(raw: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::COOKIE,
            HeaderValue::from_str(&format!("{}={raw}", middleware::SESSION_COOKIE_NAME)).unwrap(),
        );
        h
    }

    async fn seed_session(pool: &PgPool, label: &str) -> (Uuid, String) {
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-cookie-{label}-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper cookie test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(crate::auth::tokens::hash_token(&raw))
        .execute(pool)
        .await
        .expect("seed session");
        (user_id, raw)
    }

    #[tokio::test]
    async fn cookie_only_session_resolves_the_user() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP cookie_only_session_resolves_the_user: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_session(&pool, "resolve").await;
        let got = require_user_id(&cookie_headers(&raw), &pool)
            .await
            .expect("a valid session cookie must authenticate");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_eq!(got, user_id);
    }

    #[tokio::test]
    async fn cookie_only_session_resolves_for_require_session_user_id() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP cookie_only_session_resolves_for_require_session_user_id: no DATABASE_URL"
            );
            return;
        };
        let (user_id, raw) = seed_session(&pool, "session-only").await;
        let got = require_session_user_id(&cookie_headers(&raw), &pool)
            .await
            .expect("the session-only helper must accept the cookie");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_eq!(got, user_id);
    }

    #[tokio::test]
    async fn authorization_wins_over_the_cookie() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP authorization_wins_over_the_cookie: no DATABASE_URL");
            return;
        };
        let (cookie_user, cookie_token) = seed_session(&pool, "cookie-user").await;
        let (bearer_user, bearer_token) = seed_session(&pool, "bearer-user").await;
        let mut headers = cookie_headers(&cookie_token);
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {bearer_token}")).unwrap(),
        );
        let got = require_user_id(&headers, &pool)
            .await
            .expect("the header credential must resolve");
        sqlx::query("DELETE FROM users WHERE id = ANY($1)")
            .bind(&[cookie_user, bearer_user][..])
            .execute(&pool)
            .await
            .expect("cleanup users");
        assert_eq!(got, bearer_user, "Authorization must beat the cookie");
    }

    #[tokio::test]
    async fn unknown_authorization_does_not_fall_back_to_a_valid_cookie() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP unknown_authorization_does_not_fall_back_to_a_valid_cookie: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_session(&pool, "no-fallback").await;
        let mut headers = cookie_headers(&raw);
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer does-not-exist"),
        );
        let err = require_user_id(&headers, &pool)
            .await
            .expect_err("an unknown bearer token must not fall back to the cookie");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
    }

    #[tokio::test]
    async fn an_api_token_in_the_cookie_is_not_a_session() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP an_api_token_in_the_cookie_is_not_a_session: no DATABASE_URL");
            return;
        };
        let (user_id, _) = seed_session(&pool, "api-cookie").await;
        let raw = crate::auth::tokens::generate_token();
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at) VALUES ($1,'cookie api token',$2,'pd_ckie', now() + interval '30 days')",
        )
        .bind(user_id)
        .bind(crate::auth::tokens::hash_token(&raw))
        .execute(&pool)
        .await
        .expect("seed api token");
        let err = require_user_id(&cookie_headers(&raw), &pool)
            .await
            .expect_err("the cookie is a session credential only");
        let err_session = require_session_user_id(&cookie_headers(&raw), &pool)
            .await
            .expect_err("the session-only helper must reject it too");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_unauthorized(err);
        assert_unauthorized(err_session);
    }

    #[tokio::test]
    async fn malformed_cookie_is_401_without_touching_the_database() {
        let pool = lazy_pool();
        let empty_value = format!("{}=", middleware::SESSION_COOKIE_NAME);
        for cookie in [
            middleware::SESSION_COOKIE_NAME.to_string(),
            empty_value,
            "other=abc".to_string(),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(
                axum::http::header::COOKIE,
                HeaderValue::from_str(&cookie).unwrap(),
            );
            let err = require_user_id(&headers, &pool).await.unwrap_err();
            assert_unauthorized(err);
        }
    }

    #[tokio::test]
    async fn valid_api_token_returns_user_id() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP valid_api_token_returns_user_id: no DATABASE_URL");
            return;
        };
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id",
        )
        .bind(format!("helper-api-token-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("helper test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, revoked_at) VALUES ($1, $2, $3, $4, now() + interval '30 days', NULL)",
        )
        .bind(user_id)
        .bind("helper test token")
        .bind(&hash)
        .bind("pd_test")
        .execute(&pool)
        .await
        .expect("seed api token");
        let got = require_user_id(&headers_with(&format!("Bearer {raw}")), &pool)
            .await
            .expect("valid api token resolves");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_eq!(got, user_id);
    }
}
