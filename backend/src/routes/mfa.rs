//! Round 10 (S8): optional TOTP MFA management and second-factor login.
//!
//! Management endpoints (`GET /api/mfa/status`, `POST /api/mfa/setup`,
//! `POST /api/mfa/enable`, `POST /api/mfa/disable`) are session-only
//! (`require_session_user_id`); API tokens get 401. The second-factor endpoint
//! (`POST /api/login/mfa`) completes a single-use challenge created by
//! `POST /api/login` for an MFA-enabled account. Responses containing secrets
//! or recovery codes carry `Cache-Control: no-store`.

use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    auth::{
        helper::require_session_user_id,
        mfa::{
            base32_encode, decrypt_secret, encrypt_secret, generate_recovery_codes,
            generate_totp_secret, hash_recovery_code, is_six_digit_code, otpauth_uri,
            verify_totp_code,
        },
        security_events,
        tokens,
    },
    error::AppError,
    routes::login::{issue_session_response, rate_limit_key, LoginResponse, PeerAddr},
    state::AppState,
};

/// Maximum second-factor attempts allowed for one login challenge.
pub const MAX_MFA_ATTEMPTS: i32 = 5;
/// Challenge lifetime (minutes).
pub const MFA_CHALLENGE_TTL_MINUTES: i64 = 5;
const MAX_CODE_LEN: usize = 64;
const MAX_PASSWORD_LEN: usize = 1024;
const MAX_CHALLENGE_TOKEN_LEN: usize = 256;

const STATUS_SQL: &str =
    "SELECT EXISTS(SELECT 1 FROM user_mfa WHERE user_id = $1 AND enabled_at IS NOT NULL)";
const PENDING_SECRET_SQL: &str =
    "SELECT secret_ciphertext, enabled_at IS NOT NULL, last_used_step FROM user_mfa WHERE user_id = $1";
const MFA_FOR_UPDATE_SQL: &str = "SELECT secret_ciphertext, enabled_at IS NOT NULL, last_used_step FROM user_mfa WHERE user_id = $1 FOR UPDATE";
const USER_EMAIL_SQL: &str = "SELECT email FROM users WHERE id = $1 AND is_active";
const UPSERT_PENDING_MFA_SQL: &str = "INSERT INTO user_mfa (user_id, secret_ciphertext, enabled_at, last_used_step, created_at, updated_at) VALUES ($1,$2,NULL,NULL,now(),now()) ON CONFLICT (user_id) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext, enabled_at = NULL, last_used_step = NULL, updated_at = now() WHERE user_mfa.enabled_at IS NULL RETURNING user_id";
const ENABLE_MFA_SQL: &str = "UPDATE user_mfa SET enabled_at = now(), last_used_step = $2, updated_at = now() WHERE user_id = $1 AND enabled_at IS NULL AND (last_used_step IS NULL OR last_used_step < $2) RETURNING user_id";
const UPDATE_LAST_STEP_SQL: &str = "UPDATE user_mfa SET last_used_step = $2, updated_at = now() WHERE user_id = $1 AND enabled_at IS NOT NULL AND (last_used_step IS NULL OR last_used_step < $2) RETURNING user_id";
const DELETE_RECOVERY_SQL: &str = "DELETE FROM mfa_recovery_codes WHERE user_id = $1";
const INSERT_RECOVERY_SQL: &str =
    "INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1,$2)";
const CONSUME_RECOVERY_SQL: &str = "UPDATE mfa_recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id";
const DELETE_MFA_SQL: &str = "DELETE FROM user_mfa WHERE user_id = $1";
const USER_PASSWORD_SQL: &str =
    "SELECT password_hash FROM users WHERE id = $1 AND is_active";
const CHALLENGE_FOR_UPDATE_SQL: &str = "SELECT id, user_id, remember_me, attempts, expires_at > now(), consumed_at IS NULL FROM mfa_challenges WHERE token_hash = $1 FOR UPDATE";
const INCREMENT_ATTEMPTS_SQL: &str =
    "UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = $1";
const CONSUME_CHALLENGE_SQL: &str =
    "UPDATE mfa_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id";

#[derive(Debug, Serialize)]
pub struct MfaStatusResponse {
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
pub struct MfaSetupResponse {
    pub secret: String,
    pub otpauth_uri: String,
}

#[derive(Debug, Serialize)]
pub struct MfaEnableResponse {
    pub recovery_codes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct MfaDisableResponse {
    pub disabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnableMfaRequest {
    pub code: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DisableMfaRequest {
    pub password: String,
    pub code: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoginMfaRequest {
    #[serde(default)]
    pub challenge_token: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
}

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers
}

/// Parse and require `MFA_ENCRYPTION_KEY`; absent, empty or malformed all fail
/// closed with `503 MFA_NOT_CONFIGURED`.
fn require_mfa_key() -> Result<[u8; 32], AppError> {
    crate::config::mfa_encryption_key_from_env()
        .map_err(|_| AppError::MfaNotConfigured)?
        .ok_or(AppError::MfaNotConfigured)
}

/// `GET /api/mfa/status` -> `{ "enabled": bool }`.
pub async fn status_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MfaStatusResponse>, AppError> {
    let user_id = require_session_user_id(&headers, &state.pool).await?;
    let enabled: bool = sqlx::query_scalar(STATUS_SQL)
        .bind(user_id)
        .fetch_one(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(Json(MfaStatusResponse { enabled }))
}

/// `POST /api/mfa/setup` -> `{ "secret", "otpauth_uri" }` with
/// `Cache-Control: no-store`. 409 when already enabled, 503 when the
/// encryption key is absent/invalid.
pub async fn setup_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(HeaderMap, Json<MfaSetupResponse>), AppError> {
    let user_id = require_session_user_id(&headers, &state.pool).await?;
    let enabled: bool = sqlx::query_scalar(STATUS_SQL)
        .bind(user_id)
        .fetch_one(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    if enabled {
        return Err(AppError::Conflict("MFA is already enabled".into()));
    }
    let key = require_mfa_key()?;
    let email: Option<String> = sqlx::query_scalar(USER_EMAIL_SQL)
        .bind(user_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some(email) = email else {
        return Err(AppError::Auth);
    };
    let secret = generate_totp_secret().map_err(|_| AppError::Internal)?;
    let secret_base32 = base32_encode(&secret);
    let ciphertext =
        encrypt_secret(&key, &secret, &user_id).map_err(|_| AppError::Internal)?;
    let stored: Option<Uuid> = sqlx::query_scalar(UPSERT_PENDING_MFA_SQL)
        .bind(user_id)
        .bind(&ciphertext)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    if stored.is_none() {
        return Err(AppError::Conflict("MFA is already enabled".into()));
    }
    let uri = otpauth_uri(&email, &secret_base32);
    Ok((
        no_store_headers(),
        Json(MfaSetupResponse {
            secret: secret_base32,
            otpauth_uri: uri,
        }),
    ))
}

/// `POST /api/mfa/enable { "code" }` -> `{ "recovery_codes": [...] }` with
/// `Cache-Control: no-store`. Verifies the pending secret, enables the row,
/// stores only recovery-code hashes and deletes any old recovery codes.
pub async fn enable_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<EnableMfaRequest>,
) -> Result<(HeaderMap, Json<MfaEnableResponse>), AppError> {
    let user_id = require_session_user_id(&headers, &state.pool).await?;
    if body.code.len() > MAX_CODE_LEN || body.code.trim().is_empty() {
        return Err(AppError::Validation(
            "Invalid authentication code".into(),
        ));
    }
    let row: Option<(String, bool, Option<i64>)> = sqlx::query_as(PENDING_SECRET_SQL)
        .bind(user_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((ciphertext, enabled, last_used_step)) = row else {
        return Err(AppError::Validation(
            "MFA setup has not been started".into(),
        ));
    };
    if enabled {
        return Err(AppError::Conflict("MFA is already enabled".into()));
    }
    let key = require_mfa_key()?;
    let secret = decrypt_secret(&key, &ciphertext, &user_id).map_err(|_| AppError::Internal)?;
    let Some(matched_step) = verify_totp_code(
        &secret,
        &body.code,
        Utc::now().timestamp(),
        last_used_step,
    ) else {
        return Err(AppError::Validation(
            "Invalid authentication code".into(),
        ));
    };
    let recovery_codes = generate_recovery_codes().map_err(|_| AppError::Internal)?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    let updated: Option<Uuid> = sqlx::query_scalar(ENABLE_MFA_SQL)
        .bind(user_id)
        .bind(matched_step)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if updated.is_none() {
        return Err(AppError::Conflict("MFA is already enabled".into()));
    }
    sqlx::query(DELETE_RECOVERY_SQL)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    for code in &recovery_codes {
        let hash = hash_recovery_code(code);
        sqlx::query(INSERT_RECOVERY_SQL)
            .bind(user_id)
            .bind(hash)
            .execute(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    security_events::persist_mfa_enabled(&state.pool, user_id).await;
    Ok((
        no_store_headers(),
        Json(MfaEnableResponse { recovery_codes }),
    ))
}

/// `POST /api/mfa/disable { "password", "code" }` -> `{ "disabled": true }`.
/// Requires the current password (Argon2 via `password.rs`) and a valid
/// current TOTP code or unused recovery code. Invalid credentials answer the
/// generic 401; a missing/invalid key answers 503.
pub async fn disable_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DisableMfaRequest>,
) -> Result<Json<MfaDisableResponse>, AppError> {
    let user_id = require_session_user_id(&headers, &state.pool).await?;
    if body.password.is_empty()
        || body.password.len() > MAX_PASSWORD_LEN
        || body.code.len() > MAX_CODE_LEN
        || body.code.trim().is_empty()
    {
        return Err(AppError::Validation(
            "password and code are required".into(),
        ));
    }
    let password_hash: Option<String> = sqlx::query_scalar(USER_PASSWORD_SQL)
        .bind(user_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some(password_hash) = password_hash else {
        return Err(AppError::Auth);
    };
    let row: Option<(String, bool, Option<i64>)> = sqlx::query_as(PENDING_SECRET_SQL)
        .bind(user_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((ciphertext, enabled, last_used_step)) = row else {
        return Err(AppError::Conflict("MFA is not enabled".into()));
    };
    if !enabled {
        return Err(AppError::Conflict("MFA is not enabled".into()));
    }
    let key = require_mfa_key()?;
    let verified =
        crate::auth::password::verify_password_blocking(body.password, password_hash).await;
    if !verified {
        return Err(AppError::Auth);
    }
    let code = body.code.trim();
    let is_totp = is_six_digit_code(code);
    if is_totp {
        let secret = decrypt_secret(&key, &ciphertext, &user_id).map_err(|_| AppError::Internal)?;
        let Some(_matched_step) =
            verify_totp_code(&secret, code, Utc::now().timestamp(), last_used_step)
        else {
            return Err(AppError::Auth);
        };
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    if !is_totp {
        let hash = hash_recovery_code(code);
        let consumed: Option<Uuid> = sqlx::query_scalar(CONSUME_RECOVERY_SQL)
            .bind(user_id)
            .bind(hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if consumed.is_none() {
            return Err(AppError::Auth);
        }
    }
    sqlx::query(DELETE_RECOVERY_SQL)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    sqlx::query(DELETE_MFA_SQL)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    security_events::persist_mfa_disabled(&state.pool, user_id).await;
    Ok(Json(MfaDisableResponse { disabled: true }))
}

/// `POST /api/login/mfa { "challenge_token", "code" }` -> `{ "expires_at" }`
/// plus the same session cookie as a normal login. Named `login_handler` like
/// the password endpoint because it is the other public credential-issuing
/// handler (authenticated by the single-use challenge token, not a session).
pub async fn login_handler(
    State(state): State<AppState>,
    peer: PeerAddr,
    headers: HeaderMap,
    Json(body): Json<LoginMfaRequest>,
) -> Result<(HeaderMap, Json<LoginResponse>), AppError> {
    if !crate::auth::csrf::login_same_origin_evidence(&headers) {
        return Err(AppError::Csrf);
    }
    let challenge_token = body.challenge_token.unwrap_or_default();
    let raw_code = body.code.unwrap_or_default();
    if challenge_token.is_empty()
        || challenge_token.len() > MAX_CHALLENGE_TOKEN_LEN
        || raw_code.len() > MAX_CODE_LEN
        || raw_code.trim().is_empty()
    {
        return Err(AppError::Auth);
    }
    let ip = rate_limit_key(
        peer.0,
        &headers,
        state.rate_limiter.trusted_proxies(),
        state.rate_limiter.client_ip_header(),
    );
    // S8: an already-enrolled account always needs the encryption key to
    // verify its second factor (even a recovery code, so a malformed/missing
    // key never silently degrades the MFA login path).
    let key = require_mfa_key()?;
    let user_agent = security_events::sanitize_user_agent(&headers);
    let token_hash = tokens::hash_token(&challenge_token);

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    let row: Option<(Uuid, Uuid, bool, i32, bool, bool)> =
        sqlx::query_as(CHALLENGE_FOR_UPDATE_SQL)
            .bind(&token_hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    let Some((challenge_id, user_id, remember_me, attempts, not_expired, unconsumed)) = row else {
        return Err(AppError::Auth);
    };
    if !not_expired || !unconsumed || attempts >= MAX_MFA_ATTEMPTS {
        return Err(AppError::Auth);
    }
    sqlx::query(INCREMENT_ATTEMPTS_SQL)
        .bind(challenge_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let user: Option<(String, bool)> =
        sqlx::query_as("SELECT email, is_active FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    let Some((email, is_active)) = user else {
        return Err(AppError::Auth);
    };
    if !is_active {
        return Err(AppError::Auth);
    }
    let mfa_row: Option<(String, bool, Option<i64>)> = sqlx::query_as(MFA_FOR_UPDATE_SQL)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((ciphertext, enabled, last_used_step)) = mfa_row else {
        return Err(AppError::Auth);
    };
    if !enabled {
        return Err(AppError::Auth);
    }
    let code = raw_code.trim();
    if is_six_digit_code(code) {
        let secret = decrypt_secret(&key, &ciphertext, &user_id).map_err(|_| AppError::Internal)?;
        let Some(matched_step) =
            verify_totp_code(&secret, code, Utc::now().timestamp(), last_used_step)
        else {
            // Persist the attempt increment before answering the generic 401.
            tx.commit().await.map_err(|_| AppError::Internal)?;
            return Err(AppError::Auth);
        };
        let updated: Option<Uuid> = sqlx::query_scalar(UPDATE_LAST_STEP_SQL)
            .bind(user_id)
            .bind(matched_step)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if updated.is_none() {
            tx.commit().await.map_err(|_| AppError::Internal)?;
            return Err(AppError::Auth);
        }
    } else {
        let hash = hash_recovery_code(code);
        let consumed: Option<Uuid> = sqlx::query_scalar(CONSUME_RECOVERY_SQL)
            .bind(user_id)
            .bind(hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if consumed.is_none() {
            tx.commit().await.map_err(|_| AppError::Internal)?;
            return Err(AppError::Auth);
        }
    }
    let consumed: Option<Uuid> = sqlx::query_scalar(CONSUME_CHALLENGE_SQL)
        .bind(challenge_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if consumed.is_none() {
        tx.commit().await.map_err(|_| AppError::Internal)?;
        return Err(AppError::Auth);
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    issue_session_response(
        &state,
        user_id,
        &email,
        ip,
        user_agent.as_deref(),
        remember_me,
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::await_holding_lock)]

    use super::*;
    use crate::auth::{
        mfa::{base32_decode, hotp_code, totp_code_at, totp_step},
        middleware,
        password::hash_password,
        rate_limit::LoginRateLimiter,
        security_events,
        tokens,
    };
    use crate::config::{
        mfa_env_test_lock, parse_mfa_encryption_key, MfaKeyEnv, MFA_ENCRYPTION_KEY_ENV,
    };
    use crate::routes::login::{
        login_handler as password_login_handler, LoginRequest, REMEMBER_ME_TTL_HOURS,
    };
    use axum::http::{header, HeaderValue, StatusCode};
    use axum::response::IntoResponse;
    use sqlx::PgPool;
    use std::sync::Arc;

    const TEST_KEY_HEX: &str =
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    const TEST_KEY_B64: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

    fn test_pool() -> Option<PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    fn configured_ttl_hours() -> u64 {
        std::env::var("SESSION_TTL_HOURS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(24)
    }

    fn test_state(pool: &PgPool) -> AppState {
        AppState {
            pool: pool.clone(),
            session_ttl_hours: configured_ttl_hours(),
            rate_limiter: Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new())),
        }
    }

    async fn seed_user(pool: &PgPool, label: &str) -> (Uuid, String, String) {
        let email = format!("mfa-{label}-{}@example.com", Uuid::new_v4());
        let password = "correct horse battery staple".to_string();
        let password_hash = hash_password(&password).expect("hash password");
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(&password_hash)
        .bind("mfa test user")
        .fetch_one(pool)
        .await
        .expect("seed user");
        (user_id, email, password)
    }

    async fn seed_session(pool: &PgPool, user_id: Uuid) -> String {
        let raw = tokens::generate_token();
        let hash = tokens::hash_token(&raw);
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(hash)
        .execute(pool)
        .await
        .expect("seed session");
        raw
    }

    fn session_headers(raw_session: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("{}={raw_session}", middleware::SESSION_COOKIE_NAME))
                .expect("cookie header"),
        );
        headers
    }

    async fn cleanup(pool: &PgPool, user_id: Uuid, email: &str) {
        let acct_ref = security_events::account_ref(email);
        sqlx::query("DELETE FROM security_events WHERE user_id = $1 OR account_ref = $2")
            .bind(user_id)
            .bind(&acct_ref)
            .execute(pool)
            .await
            .expect("cleanup security events");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    async fn error_parts(err: AppError) -> (StatusCode, serde_json::Value) {
        let response = err.into_response();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("read error body");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).expect("error envelope JSON");
        (status, value)
    }

    fn assert_auth_error(err: AppError) {
        match err {
            AppError::Auth => {}
            other => panic!("expected generic Auth error, got {other:?}"),
        }
    }

    /// Setup + enable using the code for the current step; returns the raw
    /// secret bytes, the plaintext recovery codes and the matched step.
    async fn enroll_mfa(
        state: &AppState,
        headers: &HeaderMap,
    ) -> (Vec<u8>, Vec<String>, i64) {
        let (_, Json(setup)) = setup_handler(State(state.clone()), headers.clone())
            .await
            .expect("setup must succeed");
        let secret = base32_decode(&setup.secret).expect("setup secret is base32");
        assert_eq!(secret.len(), 20, "TOTP secret must be 20 bytes");
        let step = totp_step(Utc::now().timestamp());
        let code = hotp_code(&secret, step as u64);
        let (_, Json(enabled)) = enable_handler(
            State(state.clone()),
            headers.clone(),
            Json(EnableMfaRequest { code }),
        )
        .await
        .expect("enable must succeed");
        (secret, enabled.recovery_codes, step)
    }

    fn code_for_next_step(secret: &[u8], matched_step: i64) -> String {
        hotp_code(secret, (matched_step + 1) as u64)
    }

    fn bad_numeric_code(secret: &[u8]) -> String {
        let now = Utc::now().timestamp();
        let mut candidate = 0u32;
        loop {
            let code = format!("{candidate:06}");
            let collides = (-1..=1).any(|delta| {
                totp_code_at(secret, now + delta * 30) == code
            });
            if !collides {
                return code;
            }
            candidate += 1;
        }
    }

    // -- S8: setup, enable, status, recovery-code storage --

    #[tokio::test]
    async fn mfa_setup_enable_status_and_no_store_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!("SKIP mfa_setup_enable_status_and_no_store_db: no DATABASE_URL");
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, _password) = seed_user(&pool, "setup").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);

        let Json(status) = status_handler(State(state.clone()), headers.clone())
            .await
            .expect("status");
        assert!(!status.enabled);

        let (setup_headers, Json(setup)) =
            setup_handler(State(state.clone()), headers.clone())
                .await
                .expect("setup");
        assert_eq!(
            setup_headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
            "setup response carries a secret and must not be cached"
        );
        let secret = base32_decode(&setup.secret).expect("base32 secret");
        assert_eq!(secret.len(), 20);
        assert!(
            setup
                .otpauth_uri
                .starts_with("otpauth://totp/personal-dashboard:"),
            "unexpected otpauth URI: {}",
            setup.otpauth_uri
        );
        let expected_email = email.replace('@', "%40");
        assert!(
            setup
                .otpauth_uri
                .contains(&format!("personal-dashboard:{expected_email}?")),
            "email must be percent-encoded in the label: {}",
            setup.otpauth_uri
        );
        assert!(
            setup.otpauth_uri.contains(&format!(
                "secret={}&issuer=personal-dashboard&algorithm=SHA1&digits=6&period=30",
                setup.secret
            )),
            "unexpected otpauth query: {}",
            setup.otpauth_uri
        );

        let stored_ciphertext: String =
            sqlx::query_scalar("SELECT secret_ciphertext FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("stored ciphertext");
        assert_ne!(
            stored_ciphertext, setup.secret,
            "the TOTP secret must never be stored in plaintext"
        );
        let key = parse_mfa_encryption_key(Some(TEST_KEY_HEX))
            .expect("valid key")
            .expect("some key");
        assert_eq!(
            decrypt_secret(&key, &stored_ciphertext, &user_id).expect("decrypt stored secret"),
            secret
        );

        let bad_code = bad_numeric_code(&secret);
        let err = enable_handler(
            State(state.clone()),
            headers.clone(),
            Json(EnableMfaRequest { code: bad_code }),
        )
        .await
        .expect_err("wrong enable code must fail");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["error"]["code"], "VALIDATION_ERROR");

        let code = hotp_code(&secret, totp_step(Utc::now().timestamp()) as u64);
        let (enable_headers, Json(enabled)) = enable_handler(
            State(state.clone()),
            headers.clone(),
            Json(EnableMfaRequest { code }),
        )
        .await
        .expect("enable with current code");
        assert_eq!(
            enable_headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
            "enable response carries recovery codes and must not be cached"
        );
        assert_eq!(enabled.recovery_codes.len(), 10);
        let enabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.enabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.enabled row");
        assert_eq!(
            enabled_events, 1,
            "successful MFA enable must persist one mfa.enabled event"
        );
        let stored_hashes: Vec<String> = sqlx::query_scalar(
            "SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1 ORDER BY code_hash",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("stored recovery hashes");
        assert_eq!(stored_hashes.len(), 10);
        for code in &enabled.recovery_codes {
            let parts: Vec<&str> = code.split('-').collect();
            assert_eq!(parts.len(), 4, "recovery code shape: {code}");
            assert!(parts.iter().all(|part| part.len() == 4));
            let hash = hash_recovery_code(code);
            assert!(
                stored_hashes.contains(&hash),
                "hash of {code} must be stored"
            );
            assert!(!stored_hashes.contains(code), "raw recovery codes must not be stored");
        }

        let Json(status) = status_handler(State(state.clone()), headers.clone())
            .await
            .expect("status after enable");
        assert!(status.enabled);

        let err = setup_handler(State(state.clone()), headers.clone())
            .await
            .expect_err("setup must conflict when already enabled");
        let (status_code, _) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::CONFLICT);

        cleanup(&pool, user_id, &email).await;
    }

    // -- S8: password step returns challenge, no session/cookie --

    #[tokio::test]
    async fn mfa_login_password_step_issues_challenge_without_session_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_B64));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_login_password_step_issues_challenge_without_session_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "challenge").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, _step) = enroll_mfa(&state, &headers).await;
        // Drop the management session so a session count of zero proves the
        // MFA password step created none.
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");

        let (response_headers, Json(body)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("password step must succeed and ask for MFA");
        assert!(
            response_headers.get(header::SET_COOKIE).is_none(),
            "no session cookie may be issued before the second factor"
        );
        assert_eq!(
            response_headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(body.mfa_required, Some(true));
        assert!(body.expires_at.is_none());
        let challenge_token = body.challenge_token.expect("challenge token");
        assert!(!challenge_token.is_empty());

        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 0, "no session row before MFA completes");

        let (token_hash, challenge_id, attempts): (String, Uuid, i32) = sqlx::query_as(
            "SELECT token_hash, id, attempts FROM mfa_challenges WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("stored challenge");
        assert_eq!(token_hash, tokens::hash_token(&challenge_token));
        assert_ne!(token_hash, challenge_token, "only the hash may be stored");
        assert_eq!(attempts, 0);

        let bad_code = bad_numeric_code(&secret);
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(challenge_token.clone()),
                code: Some(bad_code),
            }),
        )
        .await
        .expect_err("wrong second factor must fail");
        assert_auth_error(err);
        let attempts: i32 =
            sqlx::query_scalar("SELECT attempts FROM mfa_challenges WHERE id = $1")
                .bind(challenge_id)
                .fetch_one(&pool)
                .await
                .expect("attempts after wrong code");
        assert_eq!(attempts, 1, "a failed code must increment attempts");
        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 0);

        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some("not-a-real-challenge".into()),
                code: Some("123456".into()),
            }),
        )
        .await
        .expect_err("unknown challenge must fail");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["code"], "UNAUTHORIZED");
        assert_eq!(body["error"]["message"], "Invalid credentials");

        cleanup(&pool, user_id, &email).await;
    }

    // -- S8: valid TOTP, remember_me, replay, recovery single-use, limits --

    #[tokio::test]
    async fn mfa_login_mfa_valid_totp_replay_and_recovery_single_use_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_login_mfa_valid_totp_replay_and_recovery_single_use_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let ttl_hours = configured_ttl_hours();
        let (user_id, email, password) = seed_user(&pool, "login").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, recovery_codes, matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");

        // Remember-me login: challenge carries remember_me and the completed
        // session gets the 72h TTL.
        let (_, Json(challenge_body)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: true,
            }),
        )
        .await
        .expect("password step");
        let challenge_token = challenge_body.challenge_token.expect("challenge");
        let (remember_stored, challenge_id, attempts): (bool, Uuid, i32) = sqlx::query_as(
            "SELECT remember_me, id, attempts FROM mfa_challenges WHERE token_hash = $1",
        )
        .bind(tokens::hash_token(&challenge_token))
        .fetch_one(&pool)
        .await
        .expect("challenge row");
        assert!(remember_stored, "remember_me must be carried by the challenge");
        assert_eq!(attempts, 0);

        let code = code_for_next_step(&secret, matched_step);
        let before = Utc::now();
        let (response_headers, Json(body)) = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(challenge_token.clone()),
                code: Some(code.clone()),
            }),
        )
        .await
        .expect("valid TOTP must complete login");
        let after = Utc::now();
        let cookie = response_headers
            .get(header::SET_COOKIE)
            .and_then(|value| value.to_str().ok())
            .expect("session cookie on MFA login");
        assert!(cookie.starts_with("__Host-pd_session="), "cookie: {cookie}");
        assert_eq!(
            response_headers
                .get(header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
        let expires_at = body.expires_at.expect("session response expires_at");
        let expected = chrono::Duration::hours(REMEMBER_ME_TTL_HOURS);
        assert!(
            expires_at >= before + expected && expires_at <= after + expected,
            "remember_me challenge must honor the 72h TTL"
        );
        let session_count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(session_count, 1, "MFA login must create exactly one session");
        let (consumed_at, attempts): (Option<chrono::DateTime<Utc>>, i32) =
            sqlx::query_as("SELECT consumed_at, attempts FROM mfa_challenges WHERE id = $1")
                .bind(challenge_id)
                .fetch_one(&pool)
                .await
                .expect("challenge state");
        assert!(consumed_at.is_some(), "challenge must be marked consumed");
        assert_eq!(attempts, 1);
        let last_used_step: Option<i64> =
            sqlx::query_scalar("SELECT last_used_step FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("last used step");
        assert_eq!(last_used_step, Some(matched_step + 1));
        let acct_ref = security_events::account_ref(&email);
        let success_rows: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE event = 'login.success' AND account_ref = $1 AND user_id = $2",
        )
        .bind(&acct_ref)
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("login.success row");
        assert_eq!(success_rows, 1, "login.success must be persisted once");
        let session_hash = tokens::hash_token(
            cookie
                .split_once('=')
                .and_then(|(_, rest)| rest.split(';').next())
                .expect("cookie token"),
        );
        let success_session: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM sessions WHERE token_hash = $1",
        )
        .bind(&session_hash)
        .fetch_optional(&pool)
        .await
        .expect("session row");
        assert!(success_session.is_some());

        // Consumed challenge cannot be replayed.
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(challenge_token),
                code: Some(code.clone()),
            }),
        )
        .await
        .expect_err("consumed challenge must fail");
        assert_auth_error(err);

        // Replay of the same TOTP step with a fresh challenge is rejected.
        let (_, Json(challenge2)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("second password step");
        let challenge2_token = challenge2.challenge_token.expect("challenge2");
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(challenge2_token.clone()),
                code: Some(code),
            }),
        )
        .await
        .expect_err("replayed TOTP step must fail");
        assert_auth_error(err);
        let session_count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(session_count, 1, "rejected replay must not create a session");

        // The same live challenge still accepts a recovery code (one attempt
        // was consumed), normalized (lowercase, dashes replaced by spaces).
        let recovery = &recovery_codes[0];
        let normalized_input = recovery.replace('-', " ").to_lowercase();
        let (recovery_headers, Json(recovery_body)) = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(challenge2_token),
                code: Some(normalized_input.clone()),
            }),
        )
        .await
        .expect("recovery code must complete login");
        assert!(recovery_headers.get(header::SET_COOKIE).is_some());
        let recovery_expiry = recovery_body.expires_at.expect("expires_at");
        let before_default = Utc::now() - chrono::Duration::seconds(2);
        let expected_default = chrono::Duration::hours(ttl_hours as i64);
        assert!(
            recovery_expiry >= before_default + expected_default,
            "non-remembered MFA login must honor configured TTL"
        );
        let session_count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(session_count, 2);
        let used_at: Option<chrono::DateTime<Utc>> = sqlx::query_scalar(
            "SELECT used_at FROM mfa_recovery_codes WHERE user_id = $1 AND code_hash = $2",
        )
        .bind(user_id)
        .bind(hash_recovery_code(recovery))
        .fetch_one(&pool)
        .await
        .expect("recovery row");
        assert!(used_at.is_some(), "recovery code must be marked used");

        // Reusing the recovery code is rejected.
        let (_, Json(challenge3)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("third password step");
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: challenge3.challenge_token,
                code: Some(normalized_input),
            }),
        )
        .await
        .expect_err("used recovery code must fail");
        assert_auth_error(err);

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_challenge_expiry_and_attempt_limit_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!("SKIP mfa_challenge_expiry_and_attempt_limit_db: no DATABASE_URL");
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "limits").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, _step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");

        // Expired challenge.
        let (_, Json(challenge)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("password step");
        let expired_token = challenge.challenge_token.expect("expired challenge");
        sqlx::query("UPDATE mfa_challenges SET expires_at = now() - interval '1 second' WHERE token_hash = $1")
            .bind(tokens::hash_token(&expired_token))
            .execute(&pool)
            .await
            .expect("expire challenge");
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(expired_token),
                code: Some("not-a-code".into()),
            }),
        )
        .await
        .expect_err("expired challenge must fail");
        assert_auth_error(err);

        // Five wrong attempts exhaust the challenge; a correct sixth attempt
        // is rejected without verifying the factor.
        let (_, Json(challenge)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("password step 2");
        let limited_token = challenge.challenge_token.expect("limited challenge");
        let token_hash = tokens::hash_token(&limited_token);
        let bad_code = bad_numeric_code(&secret);
        for attempt in 1..=MAX_MFA_ATTEMPTS {
            let err = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(limited_token.clone()),
                    code: Some(bad_code.clone()),
                }),
            )
            .await
            .expect_err("wrong code must fail");
            assert_auth_error(err);
            let attempts: i32 =
                sqlx::query_scalar("SELECT attempts FROM mfa_challenges WHERE token_hash = $1")
                    .bind(&token_hash)
                    .fetch_one(&pool)
                    .await
                    .expect("attempt count");
            assert_eq!(attempts, attempt, "attempt {attempt} must be counted");
        }
        let valid_code = hotp_code(&secret, (totp_step(Utc::now().timestamp()) + 1) as u64);
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(limited_token),
                code: Some(valid_code),
            }),
        )
        .await
        .expect_err("exhausted challenge must reject even a valid code");
        assert_auth_error(err);
        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 0);

        cleanup(&pool, user_id, &email).await;
    }

    // -- S8: disable with password + TOTP/recovery --

    #[tokio::test]
    async fn mfa_disable_requires_password_and_code_and_clears_rows_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_disable_requires_password_and_code_and_clears_rows_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "disable").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, matched_step) = enroll_mfa(&state, &headers).await;
        let enabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.enabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.enabled row");
        assert_eq!(enabled_events, 1, "enrollment must persist mfa.enabled");

        let next_code = code_for_next_step(&secret, matched_step);
        // Wrong password -> generic 401 and rows untouched.
        let err = disable_handler(
            State(state.clone()),
            headers.clone(),
            Json(DisableMfaRequest {
                password: "wrong password".into(),
                code: next_code.clone(),
            }),
        )
        .await
        .expect_err("wrong password must fail");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["message"], "Invalid credentials");

        // Wrong code -> generic 401 and rows untouched.
        let bad_code = bad_numeric_code(&secret);
        let err = disable_handler(
            State(state.clone()),
            headers.clone(),
            Json(DisableMfaRequest {
                password: password.clone(),
                code: bad_code,
            }),
        )
        .await
        .expect_err("wrong code must fail");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"]["message"], "Invalid credentials");
        let remaining: i64 =
            sqlx::query_scalar("SELECT count(*) FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("user_mfa still present");
        assert_eq!(remaining, 1);

        // Correct password + next-step TOTP code clears both tables.
        let Json(disabled) = disable_handler(
            State(state.clone()),
            headers.clone(),
            Json(DisableMfaRequest {
                password,
                code: next_code,
            }),
        )
        .await
        .expect("disable with valid password and code");
        assert!(disabled.disabled);
        let mfa_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count user_mfa");
        let recovery_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_recovery_codes WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count recovery rows");
        assert_eq!((mfa_rows, recovery_rows), (0, 0));
        let disabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.disabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.disabled row");
        assert_eq!(
            disabled_events, 1,
            "successful MFA disable must persist one mfa.disabled event"
        );
        let Json(status) = status_handler(State(state.clone()), headers.clone())
            .await
            .expect("status after disable");
        assert!(!status.enabled);

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_disable_accepts_unused_recovery_code_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!("SKIP mfa_disable_accepts_unused_recovery_code_db: no DATABASE_URL");
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "disable-recovery").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (_secret, recovery_codes, _step) = enroll_mfa(&state, &headers).await;
        let enabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.enabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.enabled row");
        assert_eq!(enabled_events, 1, "enrollment must persist mfa.enabled");
        let input = recovery_codes[0].replace('-', "").to_lowercase();
        let Json(disabled) = disable_handler(
            State(state.clone()),
            headers.clone(),
            Json(DisableMfaRequest {
                password,
                code: input,
            }),
        )
        .await
        .expect("disable with an unused recovery code");
        assert!(disabled.disabled);
        let mfa_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count user_mfa");
        assert_eq!(mfa_rows, 0);
        let disabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.disabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.disabled row");
        assert_eq!(
            disabled_events, 1,
            "recovery-code MFA disable must persist one mfa.disabled event"
        );
        cleanup(&pool, user_id, &email).await;
    }

    // -- S8: key absent/malformed fails closed 503 --

    #[tokio::test]
    async fn mfa_missing_or_malformed_key_fails_closed_503_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!("SKIP mfa_missing_or_malformed_key_fails_closed_503_db: no DATABASE_URL");
            return;
        };
        let state = test_state(&pool);
        // Enroll one user while the key is valid.
        let (enrolled_id, enrolled_email, enrolled_password) = seed_user(&pool, "key-enrolled").await;
        let raw_session = seed_session(&pool, enrolled_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, matched_step) = enroll_mfa(&state, &headers).await;
        // A fresh user with a session for the setup-503 path.
        let (fresh_id, fresh_email, _) = seed_user(&pool, "key-fresh").await;
        let fresh_session = seed_session(&pool, fresh_id).await;
        let fresh_headers = session_headers(&fresh_session);

        std::env::remove_var(MFA_ENCRYPTION_KEY_ENV);
        let err = setup_handler(State(state.clone()), fresh_headers.clone())
            .await
            .expect_err("setup without key must fail closed");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["code"], "MFA_NOT_CONFIGURED");
        assert_eq!(body["error"]["message"], "MFA is not configured");

        let challenges_before: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_challenges WHERE user_id = $1")
                .bind(enrolled_id)
                .fetch_one(&pool)
                .await
                .expect("count challenges");
        let err = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: enrolled_email.clone(),
                password: enrolled_password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect_err("login for enrolled user without key must fail closed");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["code"], "MFA_NOT_CONFIGURED");
        let challenges_after: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_challenges WHERE user_id = $1")
                .bind(enrolled_id)
                .fetch_one(&pool)
                .await
                .expect("count challenges after");
        assert_eq!(
            challenges_before, challenges_after,
            "no challenge may be created when the key is missing"
        );

        // Malformed key must also fail closed, never silently disable MFA.
        std::env::set_var(MFA_ENCRYPTION_KEY_ENV, "not-a-valid-key");
        let err = setup_handler(State(state.clone()), fresh_headers)
            .await
            .expect_err("setup with malformed key must fail closed");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["code"], "MFA_NOT_CONFIGURED");
        let err = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: enrolled_email.clone(),
                password: enrolled_password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect_err("login with malformed key must fail closed");
        let (status_code, _) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::SERVICE_UNAVAILABLE);

        // A TOTP second-factor attempt with no key also fails closed 503.
        std::env::set_var(MFA_ENCRYPTION_KEY_ENV, TEST_KEY_HEX);
        let (_, Json(challenge)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: enrolled_email.clone(),
                password: enrolled_password,
                remember_me: false,
            }),
        )
        .await
        .expect("password step with key");
        std::env::remove_var(MFA_ENCRYPTION_KEY_ENV);
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: challenge.challenge_token,
                code: Some(code_for_next_step(&secret, matched_step)),
            }),
        )
        .await
        .expect_err("second factor TOTP without key must fail closed");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["error"]["code"], "MFA_NOT_CONFIGURED");

        cleanup(&pool, enrolled_id, &enrolled_email).await;
        cleanup(&pool, fresh_id, &fresh_email).await;
    }
}
