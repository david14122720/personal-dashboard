use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
};

use crate::{
    auth::{middleware, security_events},
    error::AppError,
    state::AppState,
};

pub async fn logout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, AppError> {
    let token = middleware::extract_bearer(&headers).ok_or(AppError::Auth)?;
    let hash = middleware::bearer_hash(&token);

    // A4: the revoking UPDATE requires an active owner, so a deactivated
    // user's logout is the same generic 401 as every other authed route and
    // no session row is written.
    //
    // S3: the `RETURNING user_id` clause attributes the audit event to the
    // owner on the happy path without a second query; the token itself never
    // leaves this function.
    let revoked_user: Option<uuid::Uuid> = sqlx::query_scalar(
        "UPDATE sessions s SET revoked_at = now() \
         WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() \
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.is_active) \
         RETURNING user_id",
    )
    .bind(&hash)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| AppError::Internal)?;

    match revoked_user {
        Some(user_id) => security_events::logout(user_id, true),
        None => {
            // Check if an active-owner session exists at all -> 401 generic,
            // else treat as success (idempotent but spec says revoke).
            let existing: Option<uuid::Uuid> = sqlx::query_scalar(
                "SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id \
                 WHERE s.token_hash = $1 AND u.is_active",
            )
            .bind(&hash)
            .fetch_optional(&state.pool)
            .await
            .map_err(|_| AppError::Internal)?;
            match existing {
                // The session was already revoked or expired: still a real
                // logout of a real owner, so it is recorded as such.
                Some(user_id) => security_events::logout(user_id, false),
                // An unattributed rejection is not an audit fact about a user.
                None => return Err(AppError::Auth),
            }
        }
    }
    // S5 (D3): the browser credential is the cookie, so logout clears it with
    // the same attributes it was set with (Max-Age=0). The session row is
    // already revoked above; clearing without a successful revoke would hide
    // a live session behind a deleted cookie, so it is only done here.
    // Round 3 (S3): the name follows the same mode as login
    // (`__Host-pd_session` by default, `pd_session` under the LAN opt-out), so
    // the clear always targets the cookie the browser actually stores.
    let secure = crate::config::cookie_secure_from_env().map_err(|_| AppError::Internal)?;
    let mut response_headers = HeaderMap::new();
    response_headers.insert(
        header::SET_COOKIE,
        middleware::session_cookie_header("", 0, secure),
    );
    Ok((response_headers, StatusCode::NO_CONTENT))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::rate_limit::LoginRateLimiter;
    use std::sync::Arc;
    use uuid::Uuid;

    fn test_pool() -> Option<sqlx::PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    fn state(pool: sqlx::PgPool) -> AppState {
        AppState {
            pool,
            session_ttl_hours: 24,
            rate_limiter: Arc::new(LoginRateLimiter::new()),
        }
    }

    fn headers(raw: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {raw}").parse().unwrap(),
        );
        h
    }

    async fn seed_user_and_session(pool: &sqlx::PgPool, active: bool) -> (Uuid, String) {
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name, is_active) VALUES ($1,$2,$3,$4) RETURNING id",
        )
        .bind(format!("logout-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("logout test")
        .bind(active)
        .fetch_one(pool)
        .await
        .expect("seed user");
        let raw = crate::auth::tokens::generate_token();
        let hash = crate::auth::tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(pool)
        .await
        .expect("seed session");
        (user_id, raw)
    }

    async fn session_revoked(pool: &sqlx::PgPool, raw: &str) -> bool {
        let hash = middleware::bearer_hash(raw);
        let revoked: Option<chrono::DateTime<chrono::Utc>> =
            sqlx::query_scalar("SELECT revoked_at FROM sessions WHERE token_hash = $1")
                .bind(&hash)
                .fetch_one(pool)
                .await
                .expect("read revoked_at");
        revoked.is_some()
    }

    async fn cleanup(pool: &sqlx::PgPool, user_id: Uuid) {
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    #[tokio::test]
    async fn deactivated_user_logout_is_401_and_revokes_nothing() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP deactivated_user_logout_is_401_and_revokes_nothing: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, false).await;
        let err = match logout_handler(State(state(pool.clone())), headers(&raw)).await {
            Ok(_) => panic!("a deactivated user's logout must be 401"),
            Err(err) => err,
        };
        assert_eq!(
            err.into_response().status(),
            StatusCode::UNAUTHORIZED,
            "logout must use the same 401 envelope as every authed route"
        );
        assert!(
            !session_revoked(&pool, &raw).await,
            "a deactivated user's logout must not revoke the session row"
        );
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    async fn active_user_logout_is_204_and_revokes() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP active_user_logout_is_204_and_revokes: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .expect("an active session must log out");
        assert_eq!(res.into_response().status(), StatusCode::NO_CONTENT);
        assert!(session_revoked(&pool, &raw).await);
        cleanup(&pool, user_id).await;
    }

    // -- S5 (D3) RED: logout clears the session cookie --

    fn set_cookie(res: &axum::http::Response<axum::body::Body>) -> String {
        res.headers()
            .get(axum::http::header::SET_COOKIE)
            .expect("logout must clear the session cookie")
            .to_str()
            .expect("a Set-Cookie value is ASCII")
            .to_string()
    }

    fn assert_cleared_cookie(cookie: &str) {
        assert!(
            cookie.starts_with("__Host-pd_session=;"),
            "the cleared cookie must be the empty __Host-pd_session: {cookie}"
        );
        for attribute in [
            "; HttpOnly",
            "; SameSite=Strict",
            "; Path=/",
            "; Max-Age=0",
            "; Secure",
        ] {
            assert!(
                cookie.contains(attribute),
                "the cleared cookie must keep {attribute}: {cookie}"
            );
        }
        assert!(
            !cookie.to_ascii_lowercase().contains("domain"),
            "the __Host- prefix forbids a Domain attribute: {cookie}"
        );
    }

    #[tokio::test]
    async fn logout_clears_the_session_cookie() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP logout_clears_the_session_cookie: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .expect("an active session must log out")
            .into_response();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_cleared_cookie(&set_cookie(&res));
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    async fn logout_accepts_the_session_cookie_and_clears_it() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP logout_accepts_the_session_cookie_and_clears_it: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let mut cookie_headers = HeaderMap::new();
        cookie_headers.insert(
            axum::http::header::COOKIE,
            format!("{}={raw}", middleware::SESSION_COOKIE_NAME).parse().unwrap(),
        );
        let res = logout_handler(State(state(pool.clone())), cookie_headers)
            .await
            .expect("a cookie session must log out")
            .into_response();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert!(
            session_revoked(&pool, &raw).await,
            "logout must revoke the session the cookie carried"
        );
        assert_cleared_cookie(&set_cookie(&res));
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    // The cookie mode is process-wide, so the env lock must span the handler
    // call; these tests run on their own single-threaded runtime, where holding
    // a std guard across an await cannot deadlock the worker.
    #[allow(clippy::await_holding_lock)]
    async fn the_lan_opt_out_clears_the_unprefixed_cookie_it_set() {
        // The cookie name follows the mode, so a LAN session must be cleared
        // under the unprefixed name: clearing `__Host-pd_session` here would
        // leave the live `pd_session` cookie in the browser after logout.
        let Some(pool) = test_pool() else {
            eprintln!("SKIP the_lan_opt_out_clears_the_unprefixed_cookie_it_set: no DATABASE_URL");
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("false"));
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let mut cookie_headers = HeaderMap::new();
        cookie_headers.insert(
            axum::http::header::COOKIE,
            format!("pd_session={raw}").parse().unwrap(),
        );
        let res = logout_handler(State(state(pool.clone())), cookie_headers)
            .await
            .expect("a LAN cookie session must log out")
            .into_response();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        let cookie = set_cookie(&res);
        assert!(
            cookie.starts_with("pd_session=;"),
            "the LAN opt-out must clear the cookie it set: {cookie}"
        );
        assert!(
            !cookie.contains("__Host-") && !cookie.contains("; Secure"),
            "the LAN clear must stay unprefixed and non-Secure: {cookie}"
        );
        for attribute in ["; HttpOnly", "; SameSite=Strict", "; Path=/", "; Max-Age=0"] {
            assert!(
                cookie.contains(attribute),
                "the cleared LAN cookie must keep {attribute}: {cookie}"
            );
        }
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    async fn second_logout_is_idempotent_204() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP second_logout_is_idempotent_204: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let _ = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .expect("first logout");
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .expect("second logout stays idempotent");
        assert_eq!(res.into_response().status(), StatusCode::NO_CONTENT);
        cleanup(&pool, user_id).await;
    }

    // -- S3: logout emits a structured security event --

    fn lazy_state() -> AppState {
        AppState {
            pool: sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: std::sync::Arc::new(LoginRateLimiter::new()),
        }
    }

    #[tokio::test]
    async fn logout_without_a_credential_emits_no_event() {
        crate::auth::security_events::clear_events();
        let err = match logout_handler(State(lazy_state()), HeaderMap::new()).await {
            Ok(_) => panic!("no credential must be 401"),
            Err(err) => err,
        };
        assert_eq!(err.into_response().status(), StatusCode::UNAUTHORIZED);
        assert!(
            crate::auth::security_events::take_events().is_empty(),
            "an unattributed request must not fabricate an audit event"
        );
    }

    #[tokio::test]
    async fn logout_emits_an_event_without_the_session_token() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP logout_emits_an_event_without_the_session_token: no DATABASE_URL");
            return;
        };
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        crate::auth::security_events::clear_events();
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .expect("an active session must log out");
        assert_eq!(res.into_response().status(), StatusCode::NO_CONTENT);

        let events = crate::auth::security_events::take_events();
        assert_eq!(events.len(), 1, "got {events:?}");
        match &events[0] {
            crate::auth::security_events::SecurityEvent::Logout {
                user_id: id,
                revoked,
            } => {
                assert_eq!(*id, user_id);
                assert!(*revoked, "a real revoke must be recorded as such");
            }
            other => panic!("unexpected event: {other:?}"),
        }
        let rendered = format!("{events:?}");
        for forbidden in [raw.clone(), middleware::bearer_hash(&raw)] {
            assert!(
                !rendered.contains(&forbidden),
                "the event must never carry the token or its hash"
            );
        }
        cleanup(&pool, user_id).await;
    }
}
