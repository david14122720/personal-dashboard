//! Personal API tokens (long-lived `pd_` Bearer credentials), scoped by `user_id`.
//!
//! Creation (`POST /api/tokens`) requires an active *session* Bearer token:
//! a leaked API token must never mint new credentials. Listing and revoking
//! accept either a session or an API token (see
//! [`middleware::resolve_token_user_id`][crate::auth::middleware::resolve_token_user_id]).
//! The raw secret is returned exactly once in the create response; every
//! other surface (list, revoke, database) only ever carries the SHA-256 hash
//! or the display prefix.
//!
//! Registered in `main.rs` (`POST/GET /tokens`, `DELETE /tokens/{id}`);
//! [`revoke_all_tokens_handler`] belongs on that same collection route as a
//! `DELETE`. It is the control F-13 asks for: one statement closes every live
//! token of the caller, so a stolen session cannot leave a credential behind
//! that survives logout. Deliberately unbudgeted — a revoke after a
//! compromise must never be throttled.

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    auth::{helper::require_session_user_id, middleware, security_events, tokens as token_crypto},
    error::AppError,
    state::AppState,
};

/// Display prefix of every issued token (`"pd_"` + base64url randomness).
pub const TOKEN_PREFIX: &str = "pd_";
/// First 8 characters of the raw secret (e.g. `"pd_X7aQ2"`): enough to tell
/// tokens apart in the UI, useless for authentication.
pub const PREFIX_LEN: usize = 8;
/// Maximum name length, mirroring `chk_api_token_name_len` (`1..=80` chars).
pub const MAX_NAME_LEN: usize = 80;
/// Maximum lifetime accepted by `expires_in_days` (`1..=180`).
///
/// F-13: the caller used to pick up to 3650 days (~10 years), so a session
/// stolen seconds before expiring could mint a decade-long credential that
/// neither logout nor `DELETE /sessions` revokes. The ceiling is 180 days
/// (owner decision, 2026-11-15: six months for long-lived agent credentials);
/// a larger value is a 422, never a silently clamped lifetime. There is still
/// no "never expires": F-01/A6 keeps every credential bounded and revocable.
pub const MAX_EXPIRES_IN_DAYS: i64 = 180;

const CREATE_TOKEN_SQL: &str = "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, scopes) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING id, name, prefix, scopes, expires_at, created_at";
const LIST_TOKENS_SQL: &str = "SELECT id, name, prefix, scopes, expires_at, last_used_at, revoked_at, created_at FROM api_tokens WHERE user_id=$1 ORDER BY created_at DESC, id DESC";
const REVOKE_TOKEN_SQL: &str = "UPDATE api_tokens SET revoked_at=COALESCE(revoked_at, now()) WHERE id=$1 AND user_id=$2 RETURNING id, name, prefix, scopes, expires_at, last_used_at, revoked_at, created_at";
/// Revoke-all (F-13): one statement over every still-live token of the caller.
/// `revoked_at IS NULL` is what makes the call idempotent — a second pass
/// matches nothing, so it reports `revoked: 0` and moves no timestamp.
const REVOKE_ALL_TOKENS_SQL: &str = "UPDATE api_tokens SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateTokenRequest {
    pub name: String,
    /// Optional lifetime in whole days (`1..=180`); omitted applies the
    /// 180-day ceiling instead of "never expires".
    pub expires_in_days: Option<i64>,
    /// Optional scope subset (round 10, S7): omitted defaults to
    /// `["read","write"]`; when present it must be a non-empty subset of
    /// `read`/`write` with no duplicates.
    pub scopes: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct CreateTokenResponse {
    pub id: Uuid,
    pub name: String,
    /// The raw secret, returned exactly once. It is never stored and never
    /// appears in any other response.
    pub token: String,
    pub prefix: String,
    pub scopes: serde_json::Value,
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Serialize)]
pub struct ApiTokenResponse {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
    pub scopes: serde_json::Value,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct RevokeAllTokensResponse {
    /// How many tokens this call actually revoked. A second call reports `0`.
    pub revoked: u64,
}

impl
    From<(
        Uuid,
        String,
        String,
        serde_json::Value,
        Option<DateTime<Utc>>,
        Option<DateTime<Utc>>,
        Option<DateTime<Utc>>,
        DateTime<Utc>,
    )> for ApiTokenResponse
{
    fn from(
        row: (
            Uuid,
            String,
            String,
            serde_json::Value,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            DateTime<Utc>,
        ),
    ) -> Self {
        Self {
            id: row.0,
            name: row.1,
            prefix: row.2,
            scopes: row.3,
            expires_at: row.4,
            last_used_at: row.5,
            revoked_at: row.6,
            created_at: row.7,
        }
    }
}

/// Trimmed names of `1..=80` chars (mirrors the DB CHECK, but 422s before any
/// write instead of surfacing a 500 on constraint violation).
pub fn validate_token_name(raw: &str) -> Result<String, AppError> {
    let name = raw.trim().to_string();
    let len = name.chars().count();
    if name.is_empty() {
        return Err(AppError::Validation("token name must not be empty".into()));
    }
    if len > MAX_NAME_LEN {
        return Err(AppError::Validation(format!(
            "token name must be at most {MAX_NAME_LEN} characters"
        )));
    }
    Ok(name)
}

/// Whole-day lifetimes of `1..=180`; omitted means
/// [`DEFAULT_EXPIRES_IN_DAYS`], never "no expiry".
pub fn validate_expires_in_days(raw: Option<i64>) -> Result<Option<i64>, AppError> {
    match raw {
        None => Ok(None),
        Some(days) if (1..=MAX_EXPIRES_IN_DAYS).contains(&days) => Ok(Some(days)),
        Some(_) => Err(AppError::Validation(format!(
            "expires_in_days must be between 1 and {MAX_EXPIRES_IN_DAYS}"
        ))),
    }
}

/// Lifetime applied when the caller omits `expires_in_days`.
///
/// Audit F-01/A6: a credential that never expires turns one stolen session into
/// permanent access. Omitted means 180 days, and the response still reports the
/// resulting `expires_at`. Tied to the ceiling on purpose: an omission default
/// above [`MAX_EXPIRES_IN_DAYS`] would be the same F-13 hole through the other
/// door.
const DEFAULT_EXPIRES_IN_DAYS: i64 = MAX_EXPIRES_IN_DAYS;

/// Allowed API-token scopes (round 10, S7).
pub const ALLOWED_SCOPES: [&str; 2] = ["read", "write"];

/// Validate the optional `scopes` field for `POST /api/tokens` (S7):
/// `None` defaults to `["read","write"]`; `Some(list)` must be non-empty,
/// every entry exactly `"read"` or `"write"`, and duplicate-free. Order is
/// preserved. Any violation is a `422 VALIDATION_ERROR` before any write.
pub fn validate_scopes(raw: Option<Vec<String>>) -> Result<Vec<String>, AppError> {
    let Some(scopes) = raw else {
        return Ok(ALLOWED_SCOPES
            .iter()
            .map(|scope| (*scope).to_string())
            .collect());
    };
    if scopes.is_empty() {
        return Err(AppError::Validation(
            "scopes must contain at least one of read, write".into(),
        ));
    }
    let mut seen = std::collections::HashSet::new();
    for scope in &scopes {
        if !ALLOWED_SCOPES.contains(&scope.as_str()) {
            return Err(AppError::Validation(format!(
                "unknown scope '{scope}': scopes must be a subset of read, write"
            )));
        }
        if !seen.insert(scope.as_str()) {
            return Err(AppError::Validation(format!(
                "duplicate scope '{scope}': scopes must not repeat"
            )));
        }
    }
    Ok(scopes)
}

pub fn effective_lifetime_days(raw: Option<i64>) -> Result<i64, AppError> {
    Ok(validate_expires_in_days(raw)?.unwrap_or(DEFAULT_EXPIRES_IN_DAYS))
}

/// Mint a raw secret: `"pd_"` + 256-bit base64url randomness. Only its
/// SHA-256 hash is stored; the raw value is shown to the caller once.
pub fn mint_raw_token() -> String {
    format!("{TOKEN_PREFIX}{}", token_crypto::generate_token())
}

/// Display prefix: the first 8 characters of the raw secret.
pub fn token_prefix(raw: &str) -> String {
    raw.chars().take(PREFIX_LEN).collect()
}

fn map_token_db_err(e: sqlx::Error) -> AppError {
    if let sqlx::Error::Database(db) = &e {
        if db.code().as_deref() == Some("23505") {
            return AppError::Conflict("a token with this name already exists".into());
        }
    }
    AppError::Internal
}

pub async fn create_token_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateTokenRequest>,
) -> Result<(StatusCode, HeaderMap, Json<CreateTokenResponse>), AppError> {
    // Session-only (JD-A-001/JD-B-001): API tokens must never mint new credentials.
    let user_id = require_session_user_id(&headers, &state.pool).await?;
    let name = validate_token_name(&body.name)?;
    let lifetime_days = effective_lifetime_days(body.expires_in_days)?;
    let scopes = validate_scopes(body.scopes)?;
    // T6/J-01: per-user mint budget (10 successful mints/hour, in-process
    // like the login limiter). The slot is reserved atomically with the
    // budget check, before the awaited insert, so concurrent creates from one
    // session cannot all pass the check before any of them records. Checked
    // after auth+validation so 401s/422s never consume quota; the 429 body
    // stays generic (no token material).
    let reservation = state
        .rate_limiter
        .reserve_token_mint(user_id)
        .map_err(|retry| AppError::RateLimited(retry.as_secs().max(1)))?;
    let raw = mint_raw_token();
    let hash = token_crypto::hash_token(&raw);
    let prefix = token_prefix(&raw);
    let expires_at = Some(Utc::now() + Duration::days(lifetime_days));
    let scopes_json = serde_json::json!(scopes);
    let row = sqlx::query_as::<_, (Uuid, String, String, serde_json::Value, Option<DateTime<Utc>>, DateTime<Utc>)>(
        CREATE_TOKEN_SQL,
    )
    .bind(user_id)
    .bind(&name)
    .bind(&hash)
    .bind(&prefix)
    .bind(expires_at)
    .bind(&scopes_json)
    .fetch_one(&state.pool)
    .await
    .map_err(map_token_db_err)?;
    // T6/J-01: the insert succeeded, so keep the reserved slot. If the insert
    // fails (409/500), `?` above returns early and the reservation's `Drop`
    // releases the slot: only a minted credential consumes budget.
    reservation.commit();
    // S3: the mint is auditable by id and non-secret display prefix. The raw
    // secret is returned to the caller and never logged.
    security_events::persist_token_created(&state.pool, user_id, row.0, &row.2, row.4).await;
    // A7: the raw `pd_` secret is returned exactly once in this response, so
    // it must never be cached. Set here, on this handler only: a global
    // header layer would blanket-stamp every read route and static asset.
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((
        StatusCode::CREATED,
        response_headers,
        Json(CreateTokenResponse {
            id: row.0,
            name: row.1,
            token: raw,
            prefix: row.2,
            scopes: row.3,
            expires_at: row.4,
        }),
    ))
}

pub async fn list_tokens_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ApiTokenResponse>>, AppError> {
    let token = middleware::extract_bearer(&headers).ok_or(AppError::Auth)?;
    let user_id = middleware::resolve_token_user_id(&state.pool, &token).await?;
    let rows = sqlx::query_as::<
        _,
        (
            Uuid,
            String,
            String,
            serde_json::Value,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            DateTime<Utc>,
        ),
    >(LIST_TOKENS_SQL)
    .bind(user_id)
    .fetch_all(&state.pool)
    .await
    .map_err(|_| AppError::Internal)?;
    Ok(Json(rows.into_iter().map(ApiTokenResponse::from).collect()))
}

pub async fn delete_token_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<ApiTokenResponse>, AppError> {
    let token = middleware::extract_bearer(&headers).ok_or(AppError::Auth)?;
    let user_id = middleware::resolve_token_user_id(&state.pool, &token).await?;
    // Soft revoke: `COALESCE` keeps the original timestamp so a repeated
    // DELETE is an idempotent 200, not a state change. The `user_id`
    // predicate makes foreign ids a 404 without leaking ownership.
    let row = sqlx::query_as::<
        _,
        (
            Uuid,
            String,
            String,
            serde_json::Value,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            Option<DateTime<Utc>>,
            DateTime<Utc>,
        ),
    >(REVOKE_TOKEN_SQL)
    .bind(id)
    .bind(user_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| AppError::Internal)?;
    let Some(r) = row else {
        return Err(AppError::NotFound);
    };
    // S3: the revoke is a security fact; a repeat emits again because the call
    // is idempotent (the row keeps its original `revoked_at`).
    security_events::persist_token_revoked(&state.pool, user_id, r.0).await;
    Ok(Json(ApiTokenResponse::from(r)))
}

/// `DELETE /api/tokens`: revoke every still-live token of the caller in one
/// statement (F-13, revoke-all "me han robado la sesión" control).
///
/// Accepts either a session or an API token, like the other management
/// surfaces: the caller is always the resolved `user_id`, so one user can never
/// revoke another's credentials. Idempotent — the second call reports
/// `revoked: 0` — and deliberately unbudgeted (no rate-limit reservation): a
/// revoke after a compromise must never be throttled.
pub async fn revoke_all_tokens_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<RevokeAllTokensResponse>, AppError> {
    let token = middleware::extract_bearer(&headers).ok_or(AppError::Auth)?;
    let user_id = middleware::resolve_token_user_id(&state.pool, &token).await?;
    let res = sqlx::query(REVOKE_ALL_TOKENS_SQL)
        .bind(user_id)
        .execute(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    // S3: revoke-all is the "my session was stolen" control, so the fact and
    // the number of closed credentials are always audited, including 0.
    security_events::persist_tokens_revoked(&state.pool, user_id, res.rows_affected()).await;
    Ok(Json(RevokeAllTokensResponse {
        revoked: res.rows_affected(),
    }))
}

#[cfg(test)]
mod tokens_tests {
    use super::*;
    use axum::response::IntoResponse;
    use serde_json::json;

    fn assert_401(err: AppError) {
        let resp = err.into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::UNAUTHORIZED);
    }

    fn assert_404(err: AppError) {
        let resp = err.into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::NOT_FOUND);
    }

    fn assert_409(err: AppError) {
        let resp = err.into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::CONFLICT);
    }

    fn assert_422(err: AppError) {
        let resp = err.into_response();
        assert_eq!(resp.status(), axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    }

    fn lazy_state() -> AppState {
        use crate::auth::rate_limit::LoginRateLimiter;
        use std::sync::Arc;
        AppState {
            pool: sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: Arc::new(LoginRateLimiter::new()),
        }
    }

    fn test_pool() -> Option<sqlx::PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    fn headers_for(raw: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {raw}").parse().unwrap(),
        );
        headers
    }

    async fn db_user_with_session(pool: &sqlx::PgPool) -> (AppState, HeaderMap, Uuid) {
        use crate::auth::rate_limit::LoginRateLimiter;
        use std::sync::Arc;
        db_user_with_session_and_limiter(pool, Arc::new(LoginRateLimiter::new())).await
    }

    async fn db_user_with_session_and_limiter(
        pool: &sqlx::PgPool,
        limiter: std::sync::Arc<crate::auth::rate_limit::LoginRateLimiter>,
    ) -> (AppState, HeaderMap, Uuid) {
        let email = format!("apitoken-{}@example.com", Uuid::new_v4());
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind("not-a-real-hash")
        .bind("api token test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let raw = token_crypto::generate_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2,now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(pool)
        .await
        .expect("seed session");
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        };
        (state, headers_for(&raw), user_id)
    }

    async fn cleanup_user(pool: &sqlx::PgPool, user_id: Uuid) {
        sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    async fn cleanup_security_events_for_user(pool: &sqlx::PgPool, user_id: Uuid) {
        sqlx::query("DELETE FROM security_events WHERE user_id=$1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup security events for user");
    }

    async fn read_last_used(pool: &sqlx::PgPool, hash: &str) -> Option<DateTime<Utc>> {
        sqlx::query_scalar("SELECT last_used_at FROM api_tokens WHERE token_hash=$1")
            .bind(hash)
            .fetch_one(pool)
            .await
            .expect("read last_used_at")
    }

    // -- Pure unit tests (no DB) --

    #[test]
    fn minted_raw_token_has_pd_prefix_and_8_char_display_prefix() {
        let raw = mint_raw_token();
        assert!(raw.starts_with(TOKEN_PREFIX), "raw must start with pd_");
        assert_eq!(raw.len(), TOKEN_PREFIX.len() + 43);
        let prefix = token_prefix(&raw);
        assert_eq!(prefix.len(), PREFIX_LEN);
        assert_eq!(&raw[..PREFIX_LEN], prefix);
        assert!(prefix.starts_with(TOKEN_PREFIX));
    }

    #[test]
    fn minted_tokens_are_unique() {
        let raws: std::collections::HashSet<_> = (0..50).map(|_| mint_raw_token()).collect();
        assert_eq!(raws.len(), 50);
    }

    #[test]
    fn token_name_allows_1_to_80_chars_trimmed() {
        assert_eq!(validate_token_name("  cli  ").unwrap(), "cli");
        assert_eq!(validate_token_name("x").unwrap(), "x");
        assert_eq!(validate_token_name(&"y".repeat(80)).unwrap(), "y".repeat(80));
        assert_422(validate_token_name("").unwrap_err());
        assert_422(validate_token_name("   ").unwrap_err());
        assert_422(validate_token_name(&"z".repeat(81)).unwrap_err());
    }

    #[test]
    fn an_omitted_lifetime_still_expires() {
        // Audit F-01/A6: no caller-supplied value must not mean "forever".
        assert_eq!(effective_lifetime_days(None).unwrap(), 180);
        assert_eq!(effective_lifetime_days(Some(30)).unwrap(), 30);
        assert_eq!(effective_lifetime_days(Some(90)).unwrap(), 90);
        assert_eq!(effective_lifetime_days(Some(180)).unwrap(), 180);
        assert_422(effective_lifetime_days(Some(0)).unwrap_err());
        assert_422(effective_lifetime_days(Some(181)).unwrap_err());
    }

    /// F-13: the caller used to choose up to 3650 days. The ceiling is 180 now:
    /// the boundary is accepted, one day past it is a 422 (never a silent
    /// clamp, so the caller always gets the lifetime it asked for), and an
    /// omitted value lands exactly on the same ceiling.
    #[test]
    fn expires_in_days_allows_1_to_180_or_absent() {
        assert_eq!(MAX_EXPIRES_IN_DAYS, 180);
        assert_eq!(validate_expires_in_days(None).unwrap(), None);
        assert_eq!(validate_expires_in_days(Some(1)).unwrap(), Some(1));
        assert_eq!(
            validate_expires_in_days(Some(MAX_EXPIRES_IN_DAYS)).unwrap(),
            Some(180)
        );
        for bad in [Some(0), Some(-7), Some(181), Some(3650), Some(i64::MAX)] {
            assert_422(validate_expires_in_days(bad).unwrap_err());
        }
        assert_eq!(
            effective_lifetime_days(None).unwrap(),
            MAX_EXPIRES_IN_DAYS,
            "the omission default must never exceed the ceiling"
        );
    }

    #[test]
    fn scopes_default_to_read_and_write_when_omitted() {
        assert_eq!(validate_scopes(None).unwrap(), vec!["read", "write"]);
    }

    #[test]
    fn scopes_accept_valid_non_empty_subsets() {
        assert_eq!(
            validate_scopes(Some(vec!["read".into()])).unwrap(),
            vec!["read"]
        );
        assert_eq!(
            validate_scopes(Some(vec!["write".into()])).unwrap(),
            vec!["write"]
        );
        assert_eq!(
            validate_scopes(Some(vec!["read".into(), "write".into()])).unwrap(),
            vec!["read", "write"]
        );
        assert_eq!(
            validate_scopes(Some(vec!["write".into(), "read".into()])).unwrap(),
            vec!["write", "read"]
        );
    }

    #[test]
    fn scopes_reject_empty_unknown_and_duplicate_values() {
        for bad in [
            Vec::<String>::new(),
            vec!["admin".to_string()],
            vec!["read".to_string(), "admin".to_string()],
            vec!["read".to_string(), "read".to_string()],
            vec!["write".to_string(), "write".to_string()],
            vec!["READ".to_string()],
            vec![" read".to_string()],
        ] {
            match validate_scopes(Some(bad.clone())).unwrap_err() {
                AppError::Validation(message) => assert!(
                    !message.is_empty(),
                    "a scope rejection needs a clear validation message"
                ),
                other => panic!("scope rejection must be a validation error: {other:?}"),
            }
        }
    }

    #[test]
    fn create_request_rejects_unknown_fields() {
        let payload = json!({"name": "cli", "expires_in_days": 30, "admin": true});
        assert!(
            serde_json::from_value::<CreateTokenRequest>(payload).is_err(),
            "unknown fields must fail deserialization (deny_unknown_fields)"
        );
        let ok: CreateTokenRequest = serde_json::from_value(json!({"name": "cli"})).unwrap();
        assert_eq!(ok.expires_in_days, None);
        assert_eq!(ok.scopes, None);
        let with_scopes: CreateTokenRequest =
            serde_json::from_value(json!({"name": "cli", "scopes": ["read"]})).unwrap();
        assert_eq!(with_scopes.scopes, Some(vec!["read".to_string()]));
    }

    #[test]
    fn token_sql_scopes_every_statement_by_user_id() {
        for sql in [
            CREATE_TOKEN_SQL,
            LIST_TOKENS_SQL,
            REVOKE_TOKEN_SQL,
            REVOKE_ALL_TOKENS_SQL,
        ] {
            assert!(
                sql.contains("user_id"),
                "token SQL must scope by user_id, got: {sql}"
            );
        }
        assert!(
            REVOKE_TOKEN_SQL.contains("id=$1 AND user_id=$2"),
            "revoke must scope id+user_id, got: {REVOKE_TOKEN_SQL}"
        );
        assert!(
            REVOKE_TOKEN_SQL.contains("COALESCE(revoked_at, now())"),
            "revoke must be idempotent, got: {REVOKE_TOKEN_SQL}"
        );
        assert!(
            LIST_TOKENS_SQL.contains("ORDER BY created_at DESC"),
            "list must order newest first, got: {LIST_TOKENS_SQL}"
        );
    }

    /// F-13 revoke-all shape: one statement over the caller's live tokens. The
    /// `user_id` predicate is the whole authorization (a caller can only ever
    /// reach their own rows) and `revoked_at IS NULL` is what makes the second
    /// call report `revoked: 0` instead of restamping rows.
    #[test]
    fn revoke_all_sql_is_scoped_idempotent_and_ignores_ids() {
        assert!(
            REVOKE_ALL_TOKENS_SQL.contains("WHERE user_id=$1 AND revoked_at IS NULL"),
            "revoke-all must scope by user_id and only match live rows, got: {REVOKE_ALL_TOKENS_SQL}"
        );
        assert!(
            REVOKE_ALL_TOKENS_SQL.starts_with("UPDATE api_tokens SET revoked_at=now()"),
            "revoke-all must stamp now(), once, and stay a single statement, got: {REVOKE_ALL_TOKENS_SQL}"
        );
        assert!(
            !REVOKE_ALL_TOKENS_SQL.contains("COALESCE"),
            "live-row filtering must come from the predicate, not COALESCE, got: {REVOKE_ALL_TOKENS_SQL}"
        );
        assert!(
            !REVOKE_ALL_TOKENS_SQL.contains("WHERE id=")
                && !REVOKE_ALL_TOKENS_SQL.contains("AND id="),
            "revoke-all must not take a caller-supplied id, got: {REVOKE_ALL_TOKENS_SQL}"
        );
    }

    #[test]
    fn list_shape_carries_no_secret_material() {
        // The list/revoke shape must never serialize a raw secret or hash:
        // only `prefix` (display) travels outside the create response.
        let item = ApiTokenResponse {
            id: Uuid::new_v4(),
            name: "cli".into(),
            prefix: "pd_Ab12Cd".into(),
            scopes: json!([]),
            expires_at: None,
            last_used_at: None,
            revoked_at: None,
            created_at: Utc::now(),
        };
        let v = serde_json::to_value(&item).unwrap();
        for forbidden in ["token", "token_hash", "hash", "secret"] {
            assert!(
                v.get(forbidden).is_none(),
                "list shape must not contain `{forbidden}`"
            );
        }
        assert_eq!(v["prefix"], json!("pd_Ab12Cd"));
    }

    #[tokio::test]
    async fn unauthenticated_create_list_delete_and_revoke_all_are_401() {
        let body = Json(CreateTokenRequest {
            name: "cli".into(),
            expires_in_days: None,
            scopes: None,
        });
        let err = create_token_handler(State(lazy_state()), HeaderMap::new(), body)
            .await
            .expect_err("missing session must be 401");
        assert_401(err);
        let err = list_tokens_handler(State(lazy_state()), HeaderMap::new())
            .await
            .expect_err("missing bearer must be 401");
        assert_401(err);
        let err = delete_token_handler(State(lazy_state()), HeaderMap::new(), Path(Uuid::new_v4()))
            .await
            .expect_err("missing bearer must be 401");
        assert_401(err);
        // F-13: revoke-all is authenticated like every other management
        // surface; no credential means 401 before the statement is built.
        let err = revoke_all_tokens_handler(State(lazy_state()), HeaderMap::new())
            .await
            .expect_err("missing bearer must be 401");
        assert_401(err);
    }

    /// F-13: the revoke-all response is the count of rows this call closed, and
    /// its shape carries no token material.
    #[test]
    fn revoke_all_shape_is_a_bare_count() {
        let body = serde_json::to_value(RevokeAllTokensResponse { revoked: 3 }).unwrap();
        assert_eq!(body, json!({"revoked": 3}));
        assert_eq!(body.as_object().map(|o| o.len()), Some(1));
    }

    // -- DB-backed tests (skip honestly without DATABASE_URL) --

    #[tokio::test]
    async fn create_response_sets_cache_control_no_store() {
        use axum::http::header::CACHE_CONTROL;
        use axum::response::IntoResponse;
        let Some(pool) = test_pool() else {
            eprintln!("SKIP create_response_sets_cache_control_no_store: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let res = create_token_handler(
            State(state),
            headers,
            Json(CreateTokenRequest {
                name: "no-store".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201")
        .into_response();
        assert_eq!(res.status(), StatusCode::CREATED);
        assert_eq!(
            res.headers()
                .get(CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
            "the create response carries the raw API token and must not be cached"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_create_list_revoke_roundtrip() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_create_list_revoke_roundtrip: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        // Create: 201 with the raw secret returned once.
        let (status, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "cli".into(),
                expires_in_days: Some(30),
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        assert_eq!(status, StatusCode::CREATED);
        assert!(created.token.starts_with(TOKEN_PREFIX));
        assert_eq!(created.prefix, created.token[..PREFIX_LEN].to_string());
        assert_eq!(created.scopes, json!(["read", "write"]));
        assert!(created.expires_at.is_some());
        // Duplicate names collide per user: 409.
        let err = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "cli".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect_err("duplicate name must be 409");
        assert_409(err);
        // List: the token appears with metadata but WITHOUT the raw secret.
        let listed = list_tokens_handler(State(state.clone()), headers.clone())
            .await
            .expect("list is 200")
            .0;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].name, "cli");
        assert_eq!(listed[0].prefix, created.prefix);
        assert_eq!(listed[0].scopes, json!(["read", "write"]));
        assert_eq!(listed[0].revoked_at, None);
        let v = serde_json::to_value(&listed).unwrap();
        assert!(
            v[0].get("token").is_none(),
            "raw secret must appear only in the create response"
        );
        // Revoke: 200 with revoked_at set; repeat is an idempotent 200.
        let revoked = delete_token_handler(State(state.clone()), headers.clone(), Path(created.id))
            .await
            .expect("revoke is 200")
            .0;
        assert!(revoked.revoked_at.is_some());
        let again = delete_token_handler(State(state.clone()), headers.clone(), Path(created.id))
            .await
            .expect("repeated revoke stays 200")
            .0;
        assert_eq!(again.revoked_at, revoked.revoked_at);
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn token_scopes_roundtrip_through_create_and_list() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP token_scopes_roundtrip_through_create_and_list: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (status, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "readonly".into(),
                expires_in_days: None,
                scopes: Some(vec!["read".into()]),
            }),
        )
        .await
        .expect("read-only token is created");
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(created.scopes, json!(["read"]));
        let listed = list_tokens_handler(State(state.clone()), headers)
            .await
            .expect("list is 200")
            .0;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].scopes, json!(["read"]));
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_are_scoped_per_user() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_are_scoped_per_user: no DATABASE_URL");
            return;
        };
        let (state_a, headers_a, user_a) = db_user_with_session(&pool).await;
        let (state_b, headers_b, user_b) = db_user_with_session(&pool).await;
        let (_, _headers, created) = create_token_handler(
            State(state_a.clone()),
            headers_a.clone(),
            Json(CreateTokenRequest {
                name: "mine".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("user A creates a token");
        // User B lists only their own (empty) set and gets 404 on A's id.
        let listed_b = list_tokens_handler(State(state_b.clone()), headers_b.clone())
            .await
            .expect("user B list is 200")
            .0;
        assert!(listed_b.is_empty(), "user B must not see user A's tokens");
        let err = delete_token_handler(State(state_b.clone()), headers_b.clone(), Path(created.id))
            .await
            .expect_err("user B revoking user A's token must be 404");
        assert_404(err);
        // Same name in a different account does NOT collide.
        let (status, _headers, _created_b) = create_token_handler(
            State(state_b.clone()),
            headers_b.clone(),
            Json(CreateTokenRequest {
                name: "mine".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("same name under another user is 201");
        assert_eq!(status, StatusCode::CREATED);
        cleanup_user(&pool, user_a).await;
        cleanup_user(&pool, user_b).await;
    }

    /// F-13: revoking every token closes the caller's live credentials in one
    /// call, spares another user's tokens, and a second call reports zero.
    #[tokio::test]
    async fn revoke_all_closes_every_caller_token_once() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP revoke_all_closes_every_caller_token_once: no DATABASE_URL");
            return;
        };
        let (state_a, headers_a, user_a) = db_user_with_session(&pool).await;
        let (state_b, headers_b, user_b) = db_user_with_session(&pool).await;
        for (name, days) in [("one", None), ("two", Some(30)), ("three", None)] {
            let (_status, _headers, _created) = create_token_handler(
                State(state_a.clone()),
                headers_a.clone(),
                Json(CreateTokenRequest {
                    name: name.into(),
                    expires_in_days: days,
                    scopes: None,
                }),
            )
            .await
            .expect("user A creates a token");
        }
        let (_, _, foreign) = create_token_handler(
            State(state_b.clone()),
            headers_b.clone(),
            Json(CreateTokenRequest {
                name: "foreign".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("user B creates a token");

        let first = revoke_all_tokens_handler(State(state_a.clone()), headers_a.clone())
            .await
            .expect("revoke-all is 200")
            .0;
        assert_eq!(
            first.revoked, 3,
            "every live token of the caller was closed"
        );
        let listed_a = list_tokens_handler(State(state_a.clone()), headers_a.clone())
            .await
            .expect("list is 200")
            .0;
        assert_eq!(listed_a.len(), 3);
        assert!(
            listed_a.iter().all(|token| token.revoked_at.is_some()),
            "each listed token must carry revoked_at"
        );

        // Idempotent: nothing live is left, so the count is zero.
        let second = revoke_all_tokens_handler(State(state_a.clone()), headers_a.clone())
            .await
            .expect("second revoke-all is 200")
            .0;
        assert_eq!(second.revoked, 0);

        // Scoped: the other user's token is untouched.
        let listed_b = list_tokens_handler(State(state_b.clone()), headers_b.clone())
            .await
            .expect("foreign list is 200")
            .0;
        assert_eq!(listed_b.len(), 1);
        assert_eq!(listed_b[0].id, foreign.id);
        assert_eq!(
            listed_b[0].revoked_at, None,
            "another user's token must never be revoked by this call"
        );

        cleanup_user(&pool, user_a).await;
        cleanup_user(&pool, user_b).await;
    }

    /// F-13: an omitted lifetime lands on the 180-day ceiling, never on
    /// "forever".
    #[tokio::test]
    async fn omitted_lifetime_creates_a_180_day_token() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP omitted_lifetime_creates_a_180_day_token: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (_, _, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "ceiling".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        let expires_at = created.expires_at.expect("an expiry is always reported");
        let lifetime = expires_at - Utc::now();
        assert!(
            lifetime > Duration::days(179) && lifetime <= Duration::days(180),
            "omitted lifetime must be 180 days, got {lifetime}"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_api_token_authenticates_and_touches_last_used() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_api_token_authenticates_and_touches_last_used: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (_, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "automation".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        // The raw secret resolves to the owner and stamps last_used_at.
        let got = middleware::resolve_token_user_id(&state.pool, &created.token)
            .await
            .expect("valid api token resolves");
        assert_eq!(got, user_id);
        let last_used: Option<DateTime<Utc>> =
            sqlx::query_scalar("SELECT last_used_at FROM api_tokens WHERE id=$1")
                .bind(created.id)
                .fetch_one(&pool)
                .await
                .expect("read last_used_at");
        assert!(
            last_used.is_some(),
            "successful api-token use must stamp last_used_at"
        );
        // Listing with the API token itself works (session-or-token surface).
        let listed = list_tokens_handler(State(state.clone()), headers_for(&created.token))
            .await
            .expect("list with api token is 200")
            .0;
        assert_eq!(listed.len(), 1);
        cleanup_user(&pool, user_id).await;
    }

    /// S5: `last_used_at` is display-only, so a token used more often than the
    /// touch window must not turn every authenticated request into a write. The
    /// first use stamps; a use inside the window leaves the stored value
    /// exactly as it was.
    #[tokio::test]
    async fn api_token_touch_is_throttled_inside_the_window() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP api_token_touch_is_throttled_inside_the_window: no DATABASE_URL");
            return;
        };
        let (state, _, user_id) = db_user_with_session(&pool).await;
        let raw = mint_raw_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, scopes) VALUES ($1,'throttle',$2,'pd_thr', now() + interval '30 days', '[\"read\",\"write\"]'::jsonb)",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed api token");

        // The first use always stamps.
        let got = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect("first use resolves");
        assert_eq!(got, user_id);
        let stamped = read_last_used(&pool, &hash).await;
        assert!(
            stamped.is_some(),
            "the first use must stamp last_used_at"
        );

        // A second use right after must not rewrite the row.
        let got = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect("second use resolves");
        assert_eq!(got, user_id);
        assert_eq!(
            read_last_used(&pool, &hash).await,
            stamped,
            "a use inside the window must not rewrite last_used_at"
        );

        // A stamp four minutes old is still inside the five-minute window.
        sqlx::query(
            "UPDATE api_tokens SET last_used_at = now() - interval '4 minutes' WHERE token_hash=$1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("age the stamp inside the window");
        let inside = read_last_used(&pool, &hash).await;
        let got = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect("use inside the window resolves");
        assert_eq!(got, user_id);
        assert_eq!(
            read_last_used(&pool, &hash).await,
            inside,
            "a stamp younger than the window must not be rewritten"
        );

        cleanup_user(&pool, user_id).await;
    }

    /// S5: a stamp older than the window is refreshed, so the tokens UI keeps
    /// reporting a real "last used".
    #[tokio::test]
    async fn api_token_touch_refreshes_a_stale_stamp() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP api_token_touch_refreshes_a_stale_stamp: no DATABASE_URL");
            return;
        };
        let (state, _, user_id) = db_user_with_session(&pool).await;
        let raw = mint_raw_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, last_used_at, expires_at, scopes) VALUES ($1,'stale',$2,'pd_stl', now() - interval '6 minutes', now() + interval '30 days', '[\"read\",\"write\"]'::jsonb)",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed stale api token");
        let stale = read_last_used(&pool, &hash).await.expect("stale stamp");

        let got = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect("stale token resolves");
        assert_eq!(got, user_id);
        let refreshed = read_last_used(&pool, &hash).await.expect("refreshed stamp");
        assert!(
            refreshed > stale,
            "a stamp older than the window must be refreshed: {refreshed:?} !> {stale:?}"
        );

        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_expired_api_token_is_rejected() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_expired_api_token_is_rejected: no DATABASE_URL");
            return;
        };
        let (state, _, user_id) = db_user_with_session(&pool).await;
        let raw = mint_raw_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, scopes) VALUES ($1,'old',$2,'pd_old', now() - interval '1 hour', '[\"read\",\"write\"]'::jsonb)",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed expired api token");
        let err = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect_err("expired api token must be 401");
        assert_401(err);
        let err = list_tokens_handler(State(state.clone()), headers_for(&raw))
            .await
            .expect_err("expired api token must not list");
        assert_401(err);
        cleanup_user(&pool, user_id).await;
    }

    /// F-13: a legacy row inserted without an expiry must not authenticate. The
    /// migration backfills the rows that already exist; this proves the read
    /// path stopped trusting `expires_at IS NULL` for any row that appears
    /// later (nothing in the schema forbids NULL: the backfill is not a NOT NULL
    /// constraint change).
    #[tokio::test]
    async fn api_token_without_expiry_is_rejected() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP api_token_without_expiry_is_rejected: no DATABASE_URL");
            return;
        };
        let (state, _, user_id) = db_user_with_session(&pool).await;
        let raw = mint_raw_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at, scopes) VALUES ($1,'legacy',$2,'pd_lgcy', NULL, '[\"read\",\"write\"]'::jsonb)",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed an expiring-less api token");
        let err = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect_err("a token without an expiry must be 401");
        assert_401(err);
        let err = list_tokens_handler(State(state.clone()), headers_for(&raw))
            .await
            .expect_err("a token without an expiry must not list");
        assert_401(err);
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_revoked_api_token_is_rejected() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_revoked_api_token_is_rejected: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (_, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "doomed".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        let _revoked = delete_token_handler(State(state.clone()), headers.clone(), Path(created.id))
            .await
            .expect("revoke is 200");
        let err = middleware::resolve_token_user_id(&state.pool, &created.token)
            .await
            .expect_err("revoked api token must be 401");
        assert_401(err);
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_session_takes_priority_over_api_token() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_session_takes_priority_over_api_token: no DATABASE_URL");
            return;
        };
        let (state, _, user_a) = db_user_with_session(&pool).await;
        let (_, _, user_b) = db_user_with_session(&pool).await;
        // Same hash in both tables (different owners): the session owner wins
        // and the api token's last_used_at stays untouched.
        let raw = token_crypto::generate_token();
        let hash = token_crypto::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2,now() + interval '1 hour')",
        )
        .bind(user_a)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed session");
        sqlx::query(
            "INSERT INTO api_tokens (user_id, name, token_hash, prefix, scopes) VALUES ($1,'clash',$2,'pd_clash', '[\"read\",\"write\"]'::jsonb)",
        )
        .bind(user_b)
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("seed clashing api token");
        let got = middleware::resolve_token_user_id(&state.pool, &raw)
            .await
            .expect("clashing token resolves via session first");
        assert_eq!(got, user_a, "sessions must take priority over api tokens");
        let last_used: Option<DateTime<Utc>> = sqlx::query_scalar(
            "SELECT last_used_at FROM api_tokens WHERE token_hash=$1",
        )
        .bind(&hash)
        .fetch_one(&pool)
        .await
        .expect("read last_used_at");
        assert!(
            last_used.is_none(),
            "session-priority resolution must not touch the api token"
        );
        cleanup_user(&pool, user_a).await;
        cleanup_user(&pool, user_b).await;
    }

    #[tokio::test]
    async fn tokens_create_requires_session_not_api_token() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_create_requires_session_not_api_token: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (_, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "parent".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        // An API token must never mint new credentials: 401, nothing written.
        let err = create_token_handler(
            State(state.clone()),
            headers_for(&created.token),
            Json(CreateTokenRequest {
                name: "child".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect_err("api token must not create tokens");
        assert_401(err);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_tokens WHERE user_id=$1")
            .bind(user_id)
            .fetch_one(&pool)
            .await
            .expect("count tokens");
        assert_eq!(count, 1, "rejected create must write nothing");
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_revoked_token_fails_closed_immediately_via_handlers() {
        // T6: crear -> revocar -> usar debe dar 401 sin demora: no hay caché
        // entre la revocación y la siguiente resolución.
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_revoked_token_fails_closed_immediately_via_handlers: no DATABASE_URL");
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        let (_, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "doomed-now".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        // Sanity: the fresh secret authenticates before revocation.
        let listed_before =
            list_tokens_handler(State(state.clone()), headers_for(&created.token))
                .await
                .expect("pre-revoke use is 200")
                .0;
        assert_eq!(listed_before.len(), 1);
        // Revoke, then every use of the raw secret must fail closed at once.
        let _ = delete_token_handler(State(state.clone()), headers.clone(), Path(created.id))
            .await
            .expect("revoke is 200");
        let err = list_tokens_handler(State(state.clone()), headers_for(&created.token))
            .await
            .expect_err("post-revoke use must be 401");
        assert_401(err);
        let err = middleware::resolve_token_user_id(&state.pool, &created.token)
            .await
            .expect_err("post-revoke resolve must be 401");
        assert_401(err);
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn tokens_create_is_rate_limited_per_user() {
        // T6: minting past the per-user budget is a 429 with Retry-After and
        // a generic body that leaks no token material.
        use axum::http::header::RETRY_AFTER;
        use std::sync::Arc;
        use std::time::Duration;
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_create_is_rate_limited_per_user: no DATABASE_URL");
            return;
        };
        // Tiny budget (2 mints/hour) so the 3rd create trips the limiter.
        let limiter = Arc::new(
            crate::auth::rate_limit::LoginRateLimiter::with_token_limits(
                Duration::from_secs(3600),
                2,
                64,
            ),
        );
        let (state, headers, user_id) =
            db_user_with_session_and_limiter(&pool, limiter.clone()).await;
        for name in ["first", "second"] {
            let (status, _headers, _created) = create_token_handler(
                State(state.clone()),
                headers.clone(),
                Json(CreateTokenRequest {
                    name: name.into(),
                    expires_in_days: None,
                    scopes: None,
                }),
            )
            .await
            .expect("mint within budget is 201");
            assert_eq!(status, StatusCode::CREATED);
        }
        assert_eq!(limiter.count_token_mints(user_id), 2);
        let err = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "over-budget".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await
        .expect_err("mint past the budget must be 429");
        let resp = err.into_response();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(
            resp.headers().get(RETRY_AFTER).is_some(),
            "the 429 must carry Retry-After"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read 429 body");
        let body = String::from_utf8(bytes.to_vec()).expect("429 body is UTF-8 JSON");
        assert!(
            body.contains("RATE_LIMITED"),
            "the 429 body must carry the generic code, got: {body}"
        );
        assert!(
            !body.contains(TOKEN_PREFIX),
            "the 429 body must leak no token material, got: {body}"
        );
        // The rejected mint wrote nothing: still exactly 2 tokens.
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_tokens WHERE user_id=$1")
            .bind(user_id)
            .fetch_one(&pool)
            .await
            .expect("count tokens");
        assert_eq!(count, 2, "rejected mint must write nothing");
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn tokens_create_concurrent_burst_never_exceeds_budget() {
        // J-01 regression: the limiter used to check and record in separate
        // lock acquisitions around the awaited insert, so N concurrent
        // creates from one session could all mint (K >> cap). With the atomic
        // reservation the burst must admit at most `cap` successful mints,
        // and the DB must hold exactly one row per 201.
        use std::sync::Arc;
        use std::time::Duration;
        let Some(pool) = test_pool() else {
            eprintln!("SKIP tokens_create_concurrent_burst_never_exceeds_budget: no DATABASE_URL");
            return;
        };
        let cap = 3usize;
        let burst = 12usize;
        let limiter = Arc::new(
            crate::auth::rate_limit::LoginRateLimiter::with_token_limits(
                Duration::from_secs(3600),
                cap,
                64,
            ),
        );
        let (state, headers, user_id) =
            db_user_with_session_and_limiter(&pool, limiter.clone()).await;
        let mut tasks = tokio::task::JoinSet::new();
        for i in 0..burst {
            let state = state.clone();
            let headers = headers.clone();
            tasks.spawn(async move {
                create_token_handler(
                    State(state),
                    headers,
                    Json(CreateTokenRequest {
                        name: format!("burst-{i}"),
                        expires_in_days: None,
                        scopes: None,
                    }),
                )
                .await
            });
        }
        let mut created = 0usize;
        let mut limited = 0usize;
        while let Some(joined) = tasks.join_next().await {
            match joined.expect("burst task must not panic") {
                Ok((StatusCode::CREATED, _, _)) => created += 1,
                Err(AppError::RateLimited(_)) => limited += 1,
                Ok((status, _, _)) => panic!("unexpected burst status: {status}"),
                Err(err) => panic!("unexpected burst error: {err:?}"),
            }
        }
        assert_eq!(
            created + limited,
            burst,
            "every burst create must finish as 201 or 429"
        );
        assert!(
            created <= cap,
            "concurrent burst minted {created} tokens with cap {cap}"
        );
        assert!(created >= 1, "the burst must exercise at least one mint");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM api_tokens WHERE user_id=$1")
            .bind(user_id)
            .fetch_one(&pool)
            .await
            .expect("count tokens");
        assert_eq!(
            count as usize, created,
            "every successful create must have exactly one stored row"
        );
        cleanup_user(&pool, user_id).await;
    }

    // -- S3: token lifecycle emits structured security events --

    #[tokio::test]
    async fn unauthenticated_token_operations_emit_no_events() {
        crate::auth::security_events::clear_events();
        let _ = create_token_handler(
            State(lazy_state()),
            HeaderMap::new(),
            Json(CreateTokenRequest {
                name: "cli".into(),
                expires_in_days: None,
                scopes: None,
            }),
        )
        .await;
        let _ = list_tokens_handler(State(lazy_state()), HeaderMap::new()).await;
        let _ = delete_token_handler(State(lazy_state()), HeaderMap::new(), Path(Uuid::new_v4()))
            .await;
        let _ = revoke_all_tokens_handler(State(lazy_state()), HeaderMap::new()).await;
        assert!(
            crate::auth::security_events::take_events().is_empty(),
            "a rejected request must not fabricate an audit event"
        );
    }

    #[tokio::test]
    async fn token_create_and_revoke_emit_events_without_the_raw_secret() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP token_create_and_revoke_emit_events_without_the_raw_secret: no DATABASE_URL"
            );
            return;
        };
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        crate::auth::security_events::clear_events();
        let (status, _response_headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "audit".into(),
                expires_in_days: Some(1),
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        assert_eq!(status, StatusCode::CREATED);
        let raw = created.0.token.clone();
        let token_id = created.0.id;

        let _ = delete_token_handler(State(state.clone()), headers.clone(), Path(token_id))
            .await
            .expect("revoke is 200");
        let _ = revoke_all_tokens_handler(State(state), headers)
            .await
            .expect("revoke-all is 200");

        let events = crate::auth::security_events::take_events();
        assert_eq!(events.len(), 3, "create + revoke + revoke-all: {events:?}");
        match &events[0] {
            crate::auth::security_events::SecurityEvent::TokenCreated {
                user_id: id,
                token_id: created_id,
                prefix,
                ..
            } => {
                assert_eq!(*id, user_id);
                assert_eq!(*created_id, token_id);
                assert_eq!(prefix, &token_prefix(&raw));
            }
            other => panic!("unexpected first event: {other:?}"),
        }
        assert!(matches!(
            &events[1],
            crate::auth::security_events::SecurityEvent::TokenRevoked { token_id: id, .. }
                if *id == token_id
        ));
        assert!(matches!(
            &events[2],
            crate::auth::security_events::SecurityEvent::TokensRevoked { user_id: id, revoked: 0 }
                if *id == user_id
        ));

        let rendered = format!("{events:?}");
        for forbidden in [raw.clone(), token_crypto::hash_token(&raw)] {
            assert!(
                !rendered.contains(&forbidden),
                "the audit event must never carry the raw token or its hash"
            );
        }
        cleanup_user(&pool, user_id).await;
    }

    // -- S5 (round 10): durable security events for token revoke --

    #[tokio::test]
    async fn token_create_and_revoke_persist_security_events_without_secrets() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP token_create_and_revoke_persist_security_events_without_secrets: no DATABASE_URL"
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
        let (state, headers, user_id) = db_user_with_session(&pool).await;
        cleanup_security_events_for_user(&pool, user_id).await;

        let (status, _headers, created) = create_token_handler(
            State(state.clone()),
            headers.clone(),
            Json(CreateTokenRequest {
                name: "durable-audit".into(),
                expires_in_days: Some(1),
                scopes: None,
            }),
        )
        .await
        .expect("create is 201");
        assert_eq!(status, StatusCode::CREATED);
        let raw = created.token.clone();
        let hash = token_crypto::hash_token(&raw);
        let token_id = created.id;
        let _ = delete_token_handler(State(state), headers, Path(token_id))
            .await
            .expect("revoke is 200");

        let rows: Vec<StoredEvent> = sqlx::query_as(
            "SELECT event, user_id, account_ref, ip, user_agent, success, detail \
             FROM security_events WHERE user_id = $1 ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read persisted token security events");
        assert_eq!(rows.len(), 2, "create + revoke persisted rows: {rows:?}");
        let (event, user, account_ref, ip, user_agent, success, detail) = &rows[0];
        assert_eq!(event, "token.created");
        assert_eq!(*user, Some(user_id));
        assert_eq!(*account_ref, None);
        assert_eq!(*ip, None);
        assert_eq!(*user_agent, None);
        assert!(*success);
        assert_eq!(detail["token_id"], serde_json::json!(token_id));
        assert_eq!(detail["prefix"], serde_json::json!(token_prefix(&raw)));
        assert!(
            detail["expires_at"].is_string(),
            "token.created must persist expires_at: {detail}"
        );
        let (event, user, account_ref, ip, user_agent, success, detail) = &rows[1];
        assert_eq!(event, "token.revoked");
        assert_eq!(*user, Some(user_id));
        assert_eq!(*account_ref, None);
        assert_eq!(*ip, None);
        assert_eq!(*user_agent, None);
        assert!(*success);
        assert_eq!(*detail, serde_json::json!({"token_id": token_id}));

        let rendered = format!("{rows:?}");
        for forbidden in [raw.as_str(), hash.as_str()] {
            assert!(
                !rendered.contains(forbidden),
                "persisted token events leaked {forbidden:?}: {rendered}"
            );
        }
        cleanup_security_events_for_user(&pool, user_id).await;
        cleanup_user(&pool, user_id).await;
    }
}
