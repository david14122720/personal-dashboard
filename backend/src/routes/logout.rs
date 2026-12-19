use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

use crate::{
    auth::{middleware, security_events},
    error::AppError,
    state::AppState,
};

/// Cleared cookies for both accepted session names. The current-mode name is
/// emitted first so single-header readers and browsers in that mode see the
/// expected deletion, and the other accepted name is cleared too so a dual
/// cookie jar (LAN mode with a leftover `__Host-` cookie, or a mode switch)
/// cannot retain a live session after logout (round 11, F-c5c32e3a04).
fn cleared_session_cookies(secure: bool) -> Vec<HeaderValue> {
    vec![
        middleware::session_cookie_header("", 0, secure),
        middleware::session_cookie_header("", 0, !secure),
    ]
}

/// Attach every cookie deletion to an already-built response.
fn with_cleared_cookies(mut response: Response, cookies: &[HeaderValue]) -> Response {
    let headers = response.headers_mut();
    headers.remove(header::SET_COOKIE);
    for cookie in cookies {
        headers.append(header::SET_COOKIE, cookie.clone());
    }
    response
}

/// The one 401 logout returns: the shared `AppError::Auth` status and body,
/// plus the session-cookie deletions so a rejected client still sheds every
/// credential it can no longer use.
fn unauthorized_with_cleared_cookies(cookies: &[HeaderValue]) -> Response {
    with_cleared_cookies(AppError::Auth.into_response(), cookies)
}

/// A 500 that still sheds the browser credentials: the revoke could not be
/// confirmed, but the client asked to log out and must not keep presenting a
/// token this process can no longer act on.
fn internal_error_with_cleared_cookies(cookies: &[HeaderValue]) -> Response {
    with_cleared_cookies(AppError::Internal.into_response(), cookies)
}

pub async fn logout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    // S5 (round 3): every answer this handler can produce carries the cookie
    // deletion, including the generic 401s that used to return before
    // `Set-Cookie` was written (a deactivated user would otherwise keep a
    // cookie the server rejects forever). The clear is computed before any
    // work, so no early return can skip it — not even an internal error. A
    // revoke that could not be confirmed leaves the session row to expire (or
    // to be revoked elsewhere), while the browser stops presenting the token.
    //
    // Round 3 (S3): the name follows the same mode as login
    // (`__Host-pd_session` by default, `pd_session` under the LAN opt-out), so
    // the clear always targets the cookie the browser actually stores. An
    // unreadable cookie mode fails closed to the Secure default, the same way
    // every other consumer does.
    let secure = crate::config::cookie_secure_from_env().unwrap_or(true);
    let cleared_cookies = cleared_session_cookies(secure);

    // Round 11 (F-c5c32e3a04): collect EVERY session credential the request
    // presents. With an Authorization header only that bearer token is the
    // credential (D2); otherwise all accepted cookie sessions are revoked, so
    // a LAN browser carrying both pd_session and __Host-pd_session cannot
    // leave one live by presenting one before the other.
    let tokens: Vec<String> = if middleware::has_authorization_header(&headers) {
        middleware::authorization_token(&headers).into_iter().collect()
    } else {
        middleware::extract_cookie_sessions(&headers)
    };
    if tokens.is_empty() {
        return unauthorized_with_cleared_cookies(&cleared_cookies);
    }

    let mut outcomes: Vec<(uuid::Uuid, bool)> = Vec::new();
    for token in tokens {
        let hash = middleware::bearer_hash(&token);
        // A4: the revoking UPDATE requires an active owner, so a deactivated
        // user's logout is the same generic 401 as every other authed route
        // and no session row is written.
        //
        // S3: the `RETURNING user_id` clause attributes the audit event to the
        // owner on the happy path without a second query; the token itself
        // never leaves this function.
        let revoked_user: Option<uuid::Uuid> = match sqlx::query_scalar(
            "UPDATE sessions s SET revoked_at = now() \
             WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() \
               AND EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id AND u.is_active) \
             RETURNING user_id",
        )
        .bind(&hash)
        .fetch_optional(&state.pool)
        .await
        {
            Ok(revoked_user) => revoked_user,
            Err(_) => return internal_error_with_cleared_cookies(&cleared_cookies),
        };

        if let Some(user_id) = revoked_user {
            outcomes.push((user_id, true));
        } else {
            // Check if an active-owner session exists at all -> 401 generic,
            // else treat as success (idempotent but spec says revoke).
            let existing: Option<uuid::Uuid> = match sqlx::query_scalar(
                "SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id \
                 WHERE s.token_hash = $1 AND u.is_active",
            )
            .bind(&hash)
            .fetch_optional(&state.pool)
            .await
            {
                Ok(existing) => existing,
                Err(_) => return internal_error_with_cleared_cookies(&cleared_cookies),
            };
            if let Some(user_id) = existing {
                // The session was already revoked or expired: still a real
                // logout of a real owner, so it is recorded as such.
                outcomes.push((user_id, false));
            }
        }
    }

    // An unattributed rejection is not an audit fact about a user.
    if outcomes.is_empty() {
        return unauthorized_with_cleared_cookies(&cleared_cookies);
    }
    for (user_id, revoked) in outcomes {
        security_events::persist_logout(&state.pool, user_id, revoked).await;
    }

    // S5 (D3): the browser credential is the cookie, so logout clears every
    // accepted cookie name with Max-Age=0. The session rows are revoked (or
    // were already dead) at this point.
    with_cleared_cookies(StatusCode::NO_CONTENT.into_response(), &cleared_cookies)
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

    async fn cleanup_security_events_for_user(pool: &sqlx::PgPool, user_id: Uuid) {
        sqlx::query("DELETE FROM security_events WHERE user_id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup security events for user");
    }

    #[tokio::test]
    // The cookie mode is process-wide, so the env lock must span the handler
    // call; holding a std guard across an await only waits for the other
    // cookie tests, it never deadlocks this single-threaded runtime.
    #[allow(clippy::await_holding_lock)]
    async fn deactivated_user_logout_is_401_and_revokes_nothing() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP deactivated_user_logout_is_401_and_revokes_nothing: no DATABASE_URL");
            return;
        };
        // Pin the Secure default so the assertion below names the cookie the
        // default mode sets (`__Host-pd_session`), never the LAN opt-out one.
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let (user_id, raw) = seed_user_and_session(&pool, false).await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .into_response();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "logout must use the same 401 envelope as every authed route"
        );
        assert!(
            !session_revoked(&pool, &raw).await,
            "a deactivated user's logout must not revoke the session row"
        );
        assert_cleared_cookie(&set_cookie(&res));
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
            .await;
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

    /// Asserts the Secure-default cleared cookie. Callers must hold
    /// `cookie_env_test_lock`: the emitted name and `Secure` attribute follow
    /// the process-wide `COOKIE_SECURE`, which other tests flip.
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
    // The cleared cookie's name and `Secure` attribute follow the process-wide
    // `COOKIE_SECURE`, which other tests flip under the shared lock, so the lock
    // must span the handler call for these assertions to be deterministic.
    #[allow(clippy::await_holding_lock)]
    async fn logout_clears_the_session_cookie() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP logout_clears_the_session_cookie: no DATABASE_URL");
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_cleared_cookie(&set_cookie(&res));
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    // Same process-wide cookie mode as above: without the lock another test can
    // switch the clear to the LAN name/attributes mid-assertion.
    #[allow(clippy::await_holding_lock)]
    async fn logout_accepts_the_session_cookie_and_clears_it() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP logout_accepts_the_session_cookie_and_clears_it: no DATABASE_URL");
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        let mut cookie_headers = HeaderMap::new();
        cookie_headers.insert(
            axum::http::header::COOKIE,
            format!("{}={raw}", middleware::SESSION_COOKIE_NAME).parse().unwrap(),
        );
        let res = logout_handler(State(state(pool.clone())), cookie_headers)
            .await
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
            .await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await;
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

    /// A pool that can never connect, with a short acquire timeout so the
    /// internal-error path fails fast instead of waiting the 30s default.
    fn unreachable_state() -> AppState {
        AppState {
            pool: sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(std::time::Duration::from_millis(100))
                .connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: std::sync::Arc::new(LoginRateLimiter::new()),
        }
    }

    #[tokio::test]
    async fn logout_without_a_credential_emits_no_event() {
        crate::auth::security_events::clear_events();
        let res = logout_handler(State(lazy_state()), HeaderMap::new())
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert!(
            crate::auth::security_events::take_events().is_empty(),
            "an unattributed request must not fabricate an audit event"
        );
    }

    /// S5 (round 3): every 401 this handler can return must still delete the
    /// browser credential, otherwise a deactivated or expired client keeps a
    /// cookie it can never shed. The status and the body envelope stay the
    /// generic `AppError::Auth` answer.
    #[tokio::test]
    // The cookie mode is process-wide, so the env lock must span the handler
    // call; this test runs on a single-threaded runtime, where holding a std
    // guard across an await cannot deadlock the worker.
    #[allow(clippy::await_holding_lock)]
    async fn logout_without_a_credential_still_clears_the_session_cookie() {
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let res = logout_handler(State(lazy_state()), HeaderMap::new())
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_cleared_cookie(&set_cookie(&res));

        // Status and body semantics are unchanged: the same generic envelope
        // `AppError::Auth` renders for every other authed route.
        let expected = AppError::Auth.into_response();
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .expect("read the 401 body");
        let expected_body = axum::body::to_bytes(expected.into_body(), usize::MAX)
            .await
            .expect("read the reference 401 body");
        assert_eq!(body, expected_body, "the 401 body must stay unchanged");
    }

    #[tokio::test]
    // Same process-wide cookie mode as above: the lock must span the handler
    // call so the asserted cookie name cannot be flipped mid-test.
    #[allow(clippy::await_holding_lock)]
    async fn logout_internal_error_still_clears_the_session_cookie() {
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let res = logout_handler(State(unreachable_state()), headers("any-token"))
            .await
            .into_response();
        assert_eq!(
            res.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "a failed revoke stays an internal error"
        );
        assert_cleared_cookie(&set_cookie(&res));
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
            .await;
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

    // -- S5 (round 10): durable security event for logout --

    #[tokio::test]
    async fn logout_persists_a_security_event_without_the_session_token() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP logout_persists_a_security_event_without_the_session_token: no DATABASE_URL"
            );
            return;
        };
        type StoredEvent = (
            String,
            Option<Uuid>,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
            serde_json::Value,
        );
        let (user_id, raw) = seed_user_and_session(&pool, true).await;
        cleanup_security_events_for_user(&pool, user_id).await;
        let res = logout_handler(State(state(pool.clone())), headers(&raw))
            .await
            .into_response();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);

        let rows: Vec<StoredEvent> = sqlx::query_as(
            "SELECT event, user_id, account_ref, ip, user_agent, success, detail \
             FROM security_events WHERE user_id = $1 ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read persisted logout security event");
        assert_eq!(rows.len(), 1, "one logout row expected: {rows:?}");
        let (event, user, account_ref, ip, user_agent, success, detail) = &rows[0];
        assert_eq!(event, "logout");
        assert_eq!(*user, Some(user_id));
        assert_eq!(*account_ref, None);
        assert_eq!(*ip, None);
        assert_eq!(*user_agent, None);
        assert!(*success);
        assert_eq!(*detail, serde_json::json!({"revoked": true}));

        let rendered = format!("{rows:?}");
        for forbidden in [raw.as_str(), middleware::bearer_hash(&raw).as_str()] {
            assert!(
                !rendered.contains(forbidden),
                "persisted logout event leaked {forbidden:?}: {rendered}"
            );
        }
        cleanup_security_events_for_user(&pool, user_id).await;
        cleanup(&pool, user_id).await;
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn lan_logout_revokes_and_clears_both_accepted_cookie_sessions_db() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP lan_logout_revokes_and_clears_both_accepted_cookie_sessions_db: no DATABASE_URL"
            );
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("false"));
        for order in 0..2 {
            let (lane_user, lane_token) = seed_user_and_session(&pool, true).await;
            let (host_user, host_token) = seed_user_and_session(&pool, true).await;
            let cookie = if order == 0 {
                format!("pd_session={lane_token}; __Host-pd_session={host_token}")
            } else {
                format!("__Host-pd_session={host_token}; pd_session={lane_token}")
            };
            let mut cookie_headers = HeaderMap::new();
            cookie_headers.insert(
                axum::http::header::COOKIE,
                cookie.parse().unwrap(),
            );
            let res = logout_handler(State(state(pool.clone())), cookie_headers)
                .await
                .into_response();
            assert_eq!(res.status(), StatusCode::NO_CONTENT, "order {order}");
            assert!(
                session_revoked(&pool, &lane_token).await,
                "pd_session must be revoked (order {order})"
            );
            assert!(
                session_revoked(&pool, &host_token).await,
                "__Host-pd_session must be revoked (order {order})"
            );
            let set_cookies: Vec<String> = res
                .headers()
                .get_all(axum::http::header::SET_COOKIE)
                .iter()
                .map(|value| value.to_str().expect("ASCII Set-Cookie").to_string())
                .collect();
            assert!(
                set_cookies
                    .iter()
                    .any(|cookie| cookie.starts_with("pd_session=;")),
                "logout must clear pd_session (order {order}): {set_cookies:?}"
            );
            let host_clear = set_cookies
                .iter()
                .find(|cookie| cookie.starts_with("__Host-pd_session=;"));
            let host_clear = host_clear.unwrap_or_else(|| {
                panic!("logout must clear __Host-pd_session (order {order}): {set_cookies:?}")
            });
            assert!(
                host_clear.contains("; Secure"),
                "the cleared __Host- cookie must keep Secure (order {order}): {host_clear}"
            );
            cleanup_security_events_for_user(&pool, lane_user).await;
            cleanup_security_events_for_user(&pool, host_user).await;
            cleanup(&pool, lane_user).await;
            cleanup(&pool, host_user).await;
        }
    }
}
