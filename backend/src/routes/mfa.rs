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
        password::verify_password_blocking_then,
        security_events,
        tokens,
    },
    error::AppError,
    routes::login::{issue_session_response, rate_limit_key, LoginResponse, PeerAddr},
    state::AppState,
};

/// Maximum second-factor attempts allowed for one login challenge.
pub const MAX_MFA_ATTEMPTS: i32 = 5;
/// Account/user-scoped failed second-factor budget across all challenges and
/// MFA-disable verification attempts (round 11, F-e097d90a19/F-f890428cb2).
pub const MAX_MFA_FAILURES: i64 = 5;
/// Rolling window for the MFA failure budget (minutes).
pub const MFA_FAILURE_WINDOW_MINUTES: i64 = 15;
/// Maximum fresh MFA challenges issued per user inside the issuance window.
pub const MAX_MFA_CHALLENGES_PER_WINDOW: i64 = 10;
/// Rolling window for the per-user MFA challenge issuance cap (minutes).
pub const MFA_CHALLENGE_ISSUANCE_WINDOW_MINUTES: i64 = 15;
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
    "SELECT password_hash, lower(email::citext)::text FROM users WHERE id = $1 AND is_active";
const CHALLENGE_FOR_UPDATE_SQL: &str = "SELECT id, user_id, remember_me, attempts, expires_at > now(), consumed_at IS NULL FROM mfa_challenges WHERE token_hash = $1 FOR UPDATE";
const INCREMENT_ATTEMPTS_SQL: &str =
    "UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = $1";
const CONSUME_CHALLENGE_SQL: &str =
    "UPDATE mfa_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id";
const LOCK_MFA_ROW_SQL: &str =
    "SELECT user_id FROM user_mfa WHERE user_id = $1 FOR UPDATE";
const UPSERT_MFA_BUDGET_FOR_UPDATE_SQL: &str = "INSERT INTO mfa_failure_budgets (user_id, window_started_at, failures, updated_at) VALUES ($1, now(), 0, now()) ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING failures, window_started_at <= now() - make_interval(mins => $2::int), GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + make_interval(mins => $2::int) - now())))::bigint)";
const SELECT_MFA_BUDGET_SQL: &str = "SELECT failures, window_started_at <= now() - make_interval(mins => $2::int), GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + make_interval(mins => $2::int) - now())))::bigint) FROM mfa_failure_budgets WHERE user_id = $1";
const RESET_MFA_BUDGET_SQL: &str = "UPDATE mfa_failure_budgets SET failures = 0, window_started_at = now(), updated_at = now() WHERE user_id = $1";
const INCREMENT_MFA_BUDGET_SQL: &str = "UPDATE mfa_failure_budgets SET failures = failures + 1, updated_at = now() WHERE user_id = $1";
const DELETE_MFA_BUDGET_SQL: &str = "DELETE FROM mfa_failure_budgets WHERE user_id = $1";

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

enum MfaBudgetAdmission {
    Allowed,
    Exhausted(u64),
}

/// Atomically reserve one MFA verification attempt in the durable per-user
/// failure budget. Runs inside the caller's transaction with the budget row
/// upserted and locked in one statement (round 11, JD-A-003): a concurrent
/// success/delete cannot drop the row between an INSERT and a separate
/// SELECT, so there is no RowNotFound/500 window. Callers must lock
/// `user_mfa` first (JD-A-002 / JD-B-004) so login and disable share one lock
/// order (`user_mfa` -> `mfa_failure_budgets`) and cannot ABBA-deadlock. The
/// attempt is provisionally counted as a failure; a successful MFA
/// verification resets/deletes the row in its own transaction.
async fn reserve_mfa_attempt(
    conn: &mut sqlx::PgConnection,
    user_id: Uuid,
) -> Result<MfaBudgetAdmission, AppError> {
    let (failures, expired, retry_secs): (i64, bool, i64) =
        sqlx::query_as(UPSERT_MFA_BUDGET_FOR_UPDATE_SQL)
            .bind(user_id)
            .bind(MFA_FAILURE_WINDOW_MINUTES)
            .fetch_one(&mut *conn)
            .await
            .map_err(|_| AppError::Internal)?;
    let failures = if expired {
        sqlx::query(RESET_MFA_BUDGET_SQL)
            .bind(user_id)
            .execute(&mut *conn)
            .await
            .map_err(|_| AppError::Internal)?;
        0
    } else {
        failures
    };
    if failures >= MAX_MFA_FAILURES {
        return Ok(MfaBudgetAdmission::Exhausted(retry_secs.max(1) as u64));
    }
    sqlx::query(INCREMENT_MFA_BUDGET_SQL)
        .bind(user_id)
        .execute(&mut *conn)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(MfaBudgetAdmission::Allowed)
}

/// Read-only view of the durable failure budget used to reject exhausted MFA
/// attempts before spending any Argon2 work.
async fn mfa_failure_retry_after(
    pool: &sqlx::PgPool,
    user_id: Uuid,
) -> Result<Option<u64>, AppError> {
    let row: Option<(i64, bool, i64)> = sqlx::query_as(SELECT_MFA_BUDGET_SQL)
        .bind(user_id)
        .bind(MFA_FAILURE_WINDOW_MINUTES)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    match row {
        Some((failures, expired, retry_secs))
            if !expired && failures >= MAX_MFA_FAILURES =>
        {
            Ok(Some(retry_secs.max(1) as u64))
        }
        _ => Ok(None),
    }
}

async fn reset_mfa_failure_budget(
    conn: &mut sqlx::PgConnection,
    user_id: Uuid,
) -> Result<(), AppError> {
    sqlx::query(DELETE_MFA_BUDGET_SQL)
        .bind(user_id)
        .execute(&mut *conn)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(())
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
    // Round 12 (S6): MFA enable shares the durable per-user failure budget
    // with second-factor login and disable. The read-only pre-check rejects an
    // already-exhausted account before any state work (and emits the redacted
    // throttled event), while the transaction below reserves atomically before
    // TOTP verification so concurrent attempts cannot exceed the budget.
    if let Some(retry) = mfa_failure_retry_after(&state.pool, user_id).await? {
        security_events::persist_mfa_failure(&state.pool, user_id, Some(retry)).await;
        return Err(AppError::RateLimited(retry));
    }
    if body.code.len() > MAX_CODE_LEN || body.code.trim().is_empty() {
        return Err(AppError::Validation(
            "Invalid authentication code".into(),
        ));
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    // Same lock order as login/disable: user_mfa first, then the budget row.
    let row: Option<(String, bool, Option<i64>)> = sqlx::query_as(MFA_FOR_UPDATE_SQL)
        .bind(user_id)
        .fetch_optional(&mut *tx)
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
    match reserve_mfa_attempt(&mut tx, user_id).await? {
        MfaBudgetAdmission::Allowed => {}
        MfaBudgetAdmission::Exhausted(retry) => {
            let _ = tx.rollback().await;
            security_events::persist_mfa_failure(&state.pool, user_id, Some(retry)).await;
            return Err(AppError::RateLimited(retry));
        }
    }
    let Some(matched_step) = verify_totp_code(
        &secret,
        &body.code,
        Utc::now().timestamp(),
        last_used_step,
    ) else {
        // Commit the reserved failure budget count before answering the
        // existing Validation error and emitting the redacted audit event.
        tx.commit().await.map_err(|_| AppError::Internal)?;
        security_events::persist_mfa_failure(&state.pool, user_id, None).await;
        return Err(AppError::Validation(
            "Invalid authentication code".into(),
        ));
    };
    let recovery_codes = generate_recovery_codes().map_err(|_| AppError::Internal)?;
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
    reset_mfa_failure_budget(&mut tx, user_id).await?;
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
    peer: PeerAddr,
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
    let password_row: Option<(String, String)> = sqlx::query_as(USER_PASSWORD_SQL)
        .bind(user_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((password_hash, account)) = password_row else {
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

    // Round 11 (F-ead8ffbf87): the MFA failure budget gates disable before
    // Argon2, then the password verification runs through the same per-IP,
    // per-account, process-wide Argon2 admission limiter as login.
    if let Some(retry) = mfa_failure_retry_after(&state.pool, user_id).await? {
        security_events::persist_mfa_failure(&state.pool, user_id, Some(retry)).await;
        return Err(AppError::RateLimited(retry));
    }
    let ip = rate_limit_key(
        peer.0,
        &headers,
        state.rate_limiter.trusted_proxies(),
        state.rate_limiter.client_ip_header(),
    );
    let admission = match state.rate_limiter.try_admit_login_owned(ip, &account) {
        Ok(admission) => admission,
        Err(throttle) => {
            let secs = throttle.retry_after.as_secs().max(1);
            security_events::persist_login_throttled(
                &state.pool,
                &account,
                ip,
                throttle.scope,
                secs,
            )
            .await;
            return Err(AppError::RateLimited(secs));
        }
    };
    // Atomically reserve one budget slot before the blocking verification so
    // concurrent disable requests cannot exceed the failure budget. On refusal
    // release the login slot without charging a password failure.
    let mut budget_tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    match reserve_mfa_attempt(&mut budget_tx, user_id).await? {
        MfaBudgetAdmission::Allowed => {
            budget_tx.commit().await.map_err(|_| AppError::Internal)?;
        }
        MfaBudgetAdmission::Exhausted(retry) => {
            let _ = budget_tx.rollback().await;
            drop(admission);
            security_events::persist_mfa_failure(&state.pool, user_id, Some(retry)).await;
            return Err(AppError::RateLimited(retry));
        }
    }
    let verified = verify_password_blocking_then(
        body.password,
        password_hash,
        move |verified| {
            if verified {
                admission.success();
            } else {
                admission.failure();
            }
        },
    )
    .await;
    if !verified {
        // The reservation above already counted this failed attempt.
        security_events::persist_mfa_failure(&state.pool, user_id, None).await;
        return Err(AppError::Auth);
    }
    let code = body.code.trim();
    let is_totp = is_six_digit_code(code);
    if is_totp {
        let secret = decrypt_secret(&key, &ciphertext, &user_id).map_err(|_| AppError::Internal)?;
        let Some(_matched_step) =
            verify_totp_code(&secret, code, Utc::now().timestamp(), last_used_step)
        else {
            security_events::persist_mfa_failure(&state.pool, user_id, None).await;
            return Err(AppError::Auth);
        };
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| AppError::Internal)?;
    // Lock user_mfa before touching mfa_recovery_codes or the failure budget,
    // matching the MFA login lock order (user_mfa -> mfa_failure_budgets).
    let locked_mfa: Option<Uuid> = sqlx::query_scalar(LOCK_MFA_ROW_SQL)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if locked_mfa.is_none() {
        let _ = tx.rollback().await;
        return Err(AppError::Conflict("MFA is not enabled".into()));
    }
    if !is_totp {
        let hash = hash_recovery_code(code);
        let consumed: Option<Uuid> = sqlx::query_scalar(CONSUME_RECOVERY_SQL)
            .bind(user_id)
            .bind(hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if consumed.is_none() {
            let _ = tx.rollback().await;
            security_events::persist_mfa_failure(&state.pool, user_id, None).await;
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
    reset_mfa_failure_budget(&mut tx, user_id).await?;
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
    let user: Option<(String, bool)> =
        sqlx::query_as("SELECT lower(email::citext)::text, is_active FROM users WHERE id = $1")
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
    // Lock user_mfa BEFORE reserving the failure budget (JD-A-002 / JD-B-004):
    // disable locks user_mfa then the budget row, so the same order here
    // prevents a concurrent login/disable ABBA deadlock.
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
    // Round 11 (F-e097d90a19/F-f890428cb2): reserve one attempt against the
    // durable per-user second-factor failure budget before any TOTP/recovery
    // check. The row lock serializes concurrent fresh challenges; a successful
    // verification resets/deletes the budget below, while failed attempts keep
    // the reserved count.
    match reserve_mfa_attempt(&mut tx, user_id).await? {
        MfaBudgetAdmission::Allowed => {}
        MfaBudgetAdmission::Exhausted(retry) => {
            let _ = tx.rollback().await;
            security_events::persist_mfa_failure(&state.pool, user_id, Some(retry)).await;
            return Err(AppError::RateLimited(retry));
        }
    }
    sqlx::query(INCREMENT_ATTEMPTS_SQL)
        .bind(challenge_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let code = raw_code.trim();
    if is_six_digit_code(code) {
        let secret = decrypt_secret(&key, &ciphertext, &user_id).map_err(|_| AppError::Internal)?;
        let Some(matched_step) =
            verify_totp_code(&secret, code, Utc::now().timestamp(), last_used_step)
        else {
            // Persist the attempt + failure-budget count before the generic 401.
            tx.commit().await.map_err(|_| AppError::Internal)?;
            security_events::persist_mfa_failure(&state.pool, user_id, None).await;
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
            security_events::persist_mfa_failure(&state.pool, user_id, None).await;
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
            security_events::persist_mfa_failure(&state.pool, user_id, None).await;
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
        security_events::persist_mfa_failure(&state.pool, user_id, None).await;
        return Err(AppError::Auth);
    }
    // A successful second factor clears the failure budget.
    reset_mfa_failure_budget(&mut tx, user_id).await?;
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
            PeerAddr(None),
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
            PeerAddr(None),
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
            PeerAddr(None),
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
            PeerAddr(None),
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

    // -- Round 11: cross-challenge MFA failure budget, challenge cap, disable limits --

    #[tokio::test]
    async fn mfa_second_factor_failure_budget_spans_challenges_and_survives_password_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_second_factor_failure_budget_spans_challenges_and_survives_password_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-budget").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, _matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");
        let bad_code = bad_numeric_code(&secret);

        // Two failures on challenge 1.
        let (_, Json(challenge1)) = password_login_handler(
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
        .expect("password step 1");
        let token1 = challenge1.challenge_token.expect("challenge 1 token");
        for _ in 0..2 {
            let err = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token1.clone()),
                    code: Some(bad_code.clone()),
                }),
            )
            .await
            .expect_err("wrong code must fail");
            assert_auth_error(err);
        }

        // A fresh challenge from a correct password must NOT reset the budget.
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
        .expect("password step 2");
        let token2 = challenge2.challenge_token.expect("challenge 2 token");
        for _ in 0..3 {
            let err = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token2.clone()),
                    code: Some(bad_code.clone()),
                }),
            )
            .await
            .expect_err("wrong code must fail");
            assert_auth_error(err);
        }

        // The budget is now exhausted across both challenges: even a fresh
        // challenge with a valid code must be throttled before verification.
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
        .expect("password step 3");
        let token3 = challenge3.challenge_token.expect("challenge 3 token");
        let err = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(token3.clone()),
                code: Some("123456".into()),
            }),
        )
        .await
        .expect_err("an exhausted second-factor budget must reject further verification");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["error"]["code"], "RATE_LIMITED");
        assert_eq!(body["error"]["message"], "Too many requests");

        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 0, "throttled MFA must never create a session");

        type Row = (String, Option<Uuid>, bool, serde_json::Value);
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT event, user_id, success, detail FROM security_events \
             WHERE user_id = $1 AND event = 'mfa.failure' ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read mfa.failure rows");
        let failed_rows = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled").is_none())
            .count();
        let throttled_rows = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled") == Some(&serde_json::json!(true)))
            .count();
        assert_eq!(failed_rows, 5, "five failed factor checks must be persisted");
        assert_eq!(throttled_rows, 1, "one throttled refusal must be persisted");
        for (event, row_user, success, _) in &rows {
            assert_eq!(event, "mfa.failure");
            assert_eq!(*row_user, Some(user_id));
            assert!(!*success);
        }
        let rendered = format!("{rows:?}");
        for forbidden in [bad_code.as_str(), token3.as_str(), token1.as_str()] {
            assert!(
                !rendered.contains(forbidden),
                "mfa.failure leaked {forbidden:?}: {rendered}"
            );
        }

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_successful_verification_resets_second_factor_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_successful_verification_resets_second_factor_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-reset").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");
        let bad_code = bad_numeric_code(&secret);

        let (_, Json(challenge1)) = password_login_handler(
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
        .expect("password step 1");
        let token1 = challenge1.challenge_token.expect("challenge 1 token");
        for _ in 0..2 {
            let err = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token1.clone()),
                    code: Some(bad_code.clone()),
                }),
            )
            .await
            .expect_err("wrong code must fail");
            assert_auth_error(err);
        }

        // A valid second factor resets the failure budget.
        let _ = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(token1.clone()),
                code: Some(code_for_next_step(&secret, matched_step)),
            }),
        )
        .await
        .expect("valid second factor must log in");
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear completed session");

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
        .expect("password step 2");
        let token2 = challenge2.challenge_token.expect("challenge 2 token");
        // After the reset, four new failures are still admitted (the old two
        // failures plus these four would have exceeded the budget).
        for attempt in 0..4 {
            let err = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token2.clone()),
                    code: Some(bad_code.clone()),
                }),
            )
            .await
            .expect_err("wrong code after reset must fail with 401, not 429");
            assert!(
                matches!(err, AppError::Auth),
                "attempt {attempt} after reset must be a generic 401, got {err:?}"
            );
        }

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_challenge_issuance_is_capped_and_prunes_old_rows_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_challenge_issuance_is_capped_and_prunes_old_rows_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-cap").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (_secret, _recovery, _step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");

        let mut issued = 0usize;
        let mut capped = false;
        for attempt in 0..20 {
            let res = password_login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginRequest {
                    email: email.clone(),
                    password: password.clone(),
                    remember_me: false,
                }),
            )
            .await;
            match res {
                Ok(_) => issued += 1,
                Err(AppError::RateLimited(secs)) => {
                    assert!(secs >= 1, "capped issuance must return a retry hint");
                    capped = true;
                    break;
                }
                Err(other) => panic!("attempt {attempt}: unexpected error {other:?}"),
            }
        }
        assert!(capped, "fresh MFA challenge issuance must be capped");
        assert!(
            (1..=10).contains(&issued),
            "the challenge cap must allow a bounded number per window, got {issued}"
        );
        let stored: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_challenges WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count stored challenges");
        assert_eq!(
            stored, issued as i64,
            "the cap must reject issuance without inserting another row"
        );

        // Old rows are pruned during issuance (even when the cap refuses).
        let old_token_hash = tokens::hash_token(&tokens::generate_token());
        sqlx::query(
            "INSERT INTO mfa_challenges (user_id, token_hash, remember_me, expires_at, created_at) \
             VALUES ($1, $2, false, now() - interval '1 hour', now() - interval '16 minutes')",
        )
        .bind(user_id)
        .bind(&old_token_hash)
        .execute(&pool)
        .await
        .expect("seed old challenge row");
        let res = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "still capped after old row seed, got {res:?}"
        );
        let old_exists: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mfa_challenges WHERE token_hash = $1",
        )
        .bind(&old_token_hash)
        .fetch_one(&pool)
        .await
        .expect("check old challenge row");
        assert_eq!(old_exists, 0, "old mfa_challenges rows must be pruned");

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mfa_concurrent_failures_cannot_exceed_the_failure_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_concurrent_failures_cannot_exceed_the_failure_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-race").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, _matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");
        let bad_code = bad_numeric_code(&secret);
        let mut tokens = Vec::new();
        for _ in 0..6 {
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
            .expect("mint challenge");
            tokens.push(challenge.challenge_token.expect("challenge token"));
        }

        let mut handles = Vec::new();
        for token in tokens {
            let state = state.clone();
            let bad_code = bad_code.clone();
            handles.push(tokio::spawn(async move {
                login_handler(
                    State(state),
                    PeerAddr(None),
                    HeaderMap::new(),
                    Json(LoginMfaRequest {
                        challenge_token: Some(token),
                        code: Some(bad_code),
                    }),
                )
                .await
            }));
        }
        let mut auth_failures = 0usize;
        let mut throttled = 0usize;
        for handle in handles {
            let result = handle.await.expect("task joins");
            match result {
                Err(AppError::Auth) => auth_failures += 1,
                Err(AppError::RateLimited(_)) => throttled += 1,
                other => panic!("unexpected concurrent MFA result: {other:?}"),
            }
        }
        assert_eq!(
            auth_failures, 5,
            "the budget must admit exactly five failed factor checks"
        );
        assert_eq!(
            throttled, 1,
            "the sixth concurrent attempt must be throttled"
        );

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_disable_failures_share_the_budget_and_persist_redacted_events_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_disable_failures_share_the_budget_and_persist_redacted_events_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "disable-budget").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, matched_step) = enroll_mfa(&state, &headers).await;
        let bad_code = bad_numeric_code(&secret);

        for _ in 0..2 {
            let err = disable_handler(
                State(state.clone()),
                PeerAddr(None),
                headers.clone(),
                Json(DisableMfaRequest {
                    password: "wrong-password".into(),
                    code: bad_code.clone(),
                }),
            )
            .await
            .expect_err("wrong password must fail");
            assert_auth_error(err);
        }
        for _ in 0..3 {
            let err = disable_handler(
                State(state.clone()),
                PeerAddr(None),
                headers.clone(),
                Json(DisableMfaRequest {
                    password: password.clone(),
                    code: bad_code.clone(),
                }),
            )
            .await
            .expect_err("wrong code must fail");
            assert_auth_error(err);
        }
        let valid_code = code_for_next_step(&secret, matched_step);
        let err = disable_handler(
            State(state.clone()),
            PeerAddr(None),
            headers.clone(),
            Json(DisableMfaRequest {
                password: password.clone(),
                code: valid_code.clone(),
            }),
        )
        .await
        .expect_err("the exhausted budget must reject disable attempts");
        let (status_code, body) = error_parts(err).await;
        assert_eq!(status_code, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["error"]["code"], "RATE_LIMITED");
        assert_eq!(body["error"]["message"], "Too many requests");

        let mfa_still_present: i64 =
            sqlx::query_scalar("SELECT count(*) FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count user_mfa");
        assert_eq!(mfa_still_present, 1, "throttled disable must not remove MFA");

        type Row = (String, Option<Uuid>, bool, serde_json::Value);
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT event, user_id, success, detail FROM security_events \
             WHERE user_id = $1 AND event = 'mfa.failure' ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read mfa.failure rows");
        let failed_rows = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled").is_none())
            .count();
        let throttled_rows = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled") == Some(&serde_json::json!(true)))
            .count();
        assert_eq!(failed_rows, 5, "failed password and code checks must persist");
        assert_eq!(throttled_rows, 1, "one throttled refusal must persist");
        let rendered = format!("{rows:?}");
        for forbidden in [
            "wrong-password",
            password.as_str(),
            bad_code.as_str(),
            valid_code.as_str(),
        ] {
            assert!(
                !rendered.contains(forbidden),
                "mfa.failure leaked {forbidden:?}: {rendered}"
            );
        }

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_successful_logins_do_not_consume_challenge_issuance_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_successful_logins_do_not_consume_challenge_issuance_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-challenge-consumed").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, recovery_codes, matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");
        assert_eq!(recovery_codes.len(), 10, "ten recovery codes are issued");

        // Ten successful recovery-code logins plus one TOTP login: every one
        // consumes its challenge. Consumed challenges must not count against
        // the fresh-challenge cap.
        for (index, recovery_code) in recovery_codes.iter().enumerate() {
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
            .unwrap_or_else(|err| {
                panic!("password step {index} after successful logins must not be capped: {err:?}")
            });
            let token = challenge.challenge_token.expect("challenge token");
            let _ = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token),
                    code: Some(recovery_code.clone()),
                }),
            )
            .await
            .unwrap_or_else(|err| panic!("recovery login {index} must succeed: {err:?}"));
        }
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
        .expect("the eleventh password step must not be capped by consumed challenges");
        let token = challenge.challenge_token.expect("challenge token");
        let _ = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginMfaRequest {
                challenge_token: Some(token),
                code: Some(code_for_next_step(&secret, matched_step)),
            }),
        )
        .await
        .expect("eleventh successful MFA login must succeed");

        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 11, "all eleven MFA logins must create sessions");
        let consumed: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM mfa_challenges WHERE user_id = $1 AND consumed_at IS NOT NULL",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("count consumed challenges");
        assert_eq!(consumed, 11, "all eleven challenges must be consumed");
        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mfa_login_locks_user_mfa_before_failure_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_login_locks_user_mfa_before_failure_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, password) = seed_user(&pool, "mfa-lock-order").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (secret, _recovery, _matched_step) = enroll_mfa(&state, &headers).await;
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("clear management session");
        let bad_code = bad_numeric_code(&secret);
        let (_, Json(challenge)) = password_login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("password step must issue a challenge");
        let token = challenge.challenge_token.expect("challenge token");

        sqlx::query("INSERT INTO mfa_failure_budgets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("seed committed budget row");
        let mut blocker = pool.begin().await.expect("begin blocker tx");
        let locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM user_mfa WHERE user_id = $1 FOR UPDATE",
        )
        .bind(user_id)
        .fetch_optional(&mut *blocker)
        .await
        .expect("lock user_mfa in blocker");
        assert!(locked.is_some(), "enrolled user must have a user_mfa row");

        let login_state = state.clone();
        let handle = tokio::spawn(async move {
            login_handler(
                State(login_state),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginMfaRequest {
                    challenge_token: Some(token),
                    code: Some(bad_code),
                }),
            )
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        // With the user_mfa row held, MFA login must be waiting on it before
        // touching the budget row, so NOWAIT on the budget row succeeds.
        let probe = sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM mfa_failure_budgets WHERE user_id = $1 FOR UPDATE NOWAIT",
        )
        .bind(user_id)
        .fetch_optional(&pool)
        .await;
        blocker.rollback().await.expect("release blocker tx");
        let login_result = handle.await.expect("login task joins");
        assert!(
            probe.is_ok(),
            "MFA login locked mfa_failure_budgets before user_mfa: {:?}",
            probe.err()
        );
        assert_auth_error(login_result.expect_err("wrong code must fail"));
        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reserve_mfa_attempt_is_race_safe_against_concurrent_budget_reset_db() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP reserve_mfa_attempt_is_race_safe_against_concurrent_budget_reset_db: no DATABASE_URL"
            );
            return;
        };
        let (user_id, email, _password) = seed_user(&pool, "mfa-budget-race").await;
        let reset_pool = pool.clone();
        let resetter = tokio::spawn(async move {
            for _ in 0..150 {
                let mut tx = reset_pool.begin().await.expect("begin reset tx");
                sqlx::query("DELETE FROM mfa_failure_budgets WHERE user_id = $1")
                    .bind(user_id)
                    .execute(&mut *tx)
                    .await
                    .expect("delete budget row");
                tx.commit().await.expect("commit reset tx");
            }
        });
        let mut failures = Vec::new();
        for _ in 0..150 {
            let mut tx = pool.begin().await.expect("begin reserve tx");
            match reserve_mfa_attempt(&mut tx, user_id).await {
                Ok(_) => tx.commit().await.expect("commit reserve tx"),
                Err(err) => {
                    let _ = tx.rollback().await;
                    failures.push(err);
                }
            }
        }
        resetter.await.expect("resetter task joins");
        assert!(
            failures.is_empty(),
            "concurrent budget delete must never surface RowNotFound/500: {failures:?}"
        );
        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_disable_routes_password_through_login_admission_limiter_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_disable_routes_password_through_login_admission_limiter_db: no DATABASE_URL"
            );
            return;
        };
        let (user_id, email, password) = seed_user(&pool, "disable-limiter").await;
        let raw_session = seed_session(&pool, user_id).await;
        let headers = session_headers(&raw_session);
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: configured_ttl_hours(),
            rate_limiter: limiter.clone(),
        };
        let (secret, _recovery, matched_step) = enroll_mfa(&state, &headers).await;
        let valid_code = code_for_next_step(&secret, matched_step);

        // Spend the source IP budget: disable must refuse before Argon2.
        let blocked_ip = "203.0.113.151";
        for i in 0..10u8 {
            limiter.record_failure(
                crate::routes::login::LOCAL_PEER_FALLBACK,
                &format!("blocker-{i}@example.com"),
            );
        }
        for i in 0..10u8 {
            limiter.record_failure(
                blocked_ip.parse().unwrap(),
                &format!("blocker-ip-{i}@example.com"),
            );
        }
        crate::auth::password::reset_verify_count();
        let blocked_peer: std::net::SocketAddr = "203.0.113.151:443".parse().expect("peer");
        let err = disable_handler(
            State(state.clone()),
            PeerAddr(Some(blocked_peer)),
            headers.clone(),
            Json(DisableMfaRequest {
                password: password.clone(),
                code: valid_code.clone(),
            }),
        )
        .await
        .expect_err("a blocked source must be throttled");
        assert!(matches!(err, AppError::RateLimited(_)));
        assert_eq!(
            crate::auth::password::verify_count(),
            0,
            "a throttled disable must not run Argon2"
        );

        // The process-wide Argon2 cap also gates disable.
        let free_state = AppState {
            pool: pool.clone(),
            session_ttl_hours: configured_ttl_hours(),
            rate_limiter: Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new())),
        };
        let free_limiter = Arc::clone(&free_state.rate_limiter);
        let mut held = Vec::new();
        for index in 0..LoginRateLimiter::max_concurrent_logins() {
            held.push(
                free_limiter
                    .try_admit_login(
                        crate::routes::login::LOCAL_PEER_FALLBACK,
                        &format!("filler-{index}@example.com"),
                    )
                    .expect("filler admission"),
            );
        }
        crate::auth::password::reset_verify_count();
        let err = disable_handler(
            State(free_state),
            PeerAddr(None),
            headers,
            Json(DisableMfaRequest {
                password,
                code: valid_code,
            }),
        )
        .await
        .expect_err("a saturated Argon2 cap must refuse disable");
        assert!(matches!(err, AppError::RateLimited(_)));
        assert_eq!(
            crate::auth::password::verify_count(),
            0,
            "a load-refused disable must not run Argon2"
        );
        drop(held);
        cleanup(&pool, user_id, &email).await;
    }

    // -- Round 12 (S6): MFA enable uses the durable per-user failure budget --

    async fn pending_setup_headers(
        pool: &PgPool,
        state: &AppState,
        label: &str,
    ) -> (Uuid, String, HeaderMap, Vec<u8>) {
        let (user_id, email, _password) = seed_user(pool, label).await;
        let raw_session = seed_session(pool, user_id).await;
        let headers = session_headers(&raw_session);
        let (_, Json(setup)) = setup_handler(State(state.clone()), headers.clone())
            .await
            .expect("setup must succeed");
        let secret = base32_decode(&setup.secret).expect("setup secret is base32");
        (user_id, email, headers, secret)
    }

    #[tokio::test]
    async fn mfa_enable_failures_exhaust_durable_budget_and_audit_429_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_enable_failures_exhaust_durable_budget_and_audit_429_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, headers, secret) =
            pending_setup_headers(&pool, &state, "enable-budget").await;
        let bad_code = bad_numeric_code(&secret);

        for attempt in 1..=MAX_MFA_FAILURES {
            let err = enable_handler(
                State(state.clone()),
                headers.clone(),
                Json(EnableMfaRequest {
                    code: bad_code.clone(),
                }),
            )
            .await
            .expect_err("an invalid enable TOTP must fail");
            let (status_code, body) = error_parts(err).await;
            assert_eq!(status_code, StatusCode::UNPROCESSABLE_ENTITY);
            assert_eq!(body["error"]["code"], "VALIDATION_ERROR");
            let failures: Option<i64> =
                sqlx::query_scalar("SELECT failures FROM mfa_failure_budgets WHERE user_id = $1")
                    .bind(user_id)
                    .fetch_optional(&pool)
                    .await
                    .expect("read durable budget");
            assert_eq!(
                failures,
                Some(attempt),
                "each invalid enable TOTP must reserve one durable failure"
            );
        }

        let valid_code = hotp_code(&secret, totp_step(Utc::now().timestamp()) as u64);
        let err = enable_handler(
            State(state.clone()),
            headers.clone(),
            Json(EnableMfaRequest {
                code: valid_code.clone(),
            }),
        )
        .await
        .expect_err("the exhausted budget must reject even a valid enable code");
        let response = err.into_response();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        let retry_after: u64 = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .expect("exhausted enable must emit Retry-After")
            .parse()
            .expect("Retry-After must be integer seconds");
        assert!(retry_after >= 1);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("read 429 body");
        let body: serde_json::Value =
            serde_json::from_slice(&bytes).expect("429 envelope JSON");
        assert_eq!(body["error"]["code"], "RATE_LIMITED");
        assert_eq!(body["error"]["message"], "Too many requests");

        let enabled_at: Option<chrono::DateTime<Utc>> =
            sqlx::query_scalar("SELECT enabled_at FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("read pending mfa row");
        assert!(enabled_at.is_none(), "throttled enable must not enable MFA");
        let recovery_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_recovery_codes WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count recovery rows");
        assert_eq!(recovery_rows, 0);

        type Row = (String, Option<Uuid>, bool, serde_json::Value);
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT event, user_id, success, detail FROM security_events \
             WHERE user_id = $1 AND event = 'mfa.failure' ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read mfa.failure rows");
        let failed_rows = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled").is_none())
            .count();
        let throttled: Vec<&Row> = rows
            .iter()
            .filter(|(_, _, _, detail)| detail.get("throttled") == Some(&serde_json::json!(true)))
            .collect();
        assert_eq!(failed_rows, MAX_MFA_FAILURES as usize);
        assert_eq!(throttled.len(), 1, "one throttled refusal must persist");
        assert_eq!(
            throttled[0].3.get("retry_after_secs"),
            Some(&serde_json::json!(retry_after)),
            "mfa.failure must carry the same retry hint as Retry-After"
        );
        for (event, row_user, success, _) in &rows {
            assert_eq!(event, "mfa.failure");
            assert_eq!(*row_user, Some(user_id));
            assert!(!*success);
        }
        let rendered = format!("{rows:?}");
        for forbidden in [bad_code.as_str(), valid_code.as_str()] {
            assert!(
                !rendered.contains(forbidden),
                "mfa.failure leaked {forbidden:?}: {rendered}"
            );
        }

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test]
    async fn mfa_enable_success_clears_durable_failure_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_enable_success_clears_durable_failure_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, headers, secret) =
            pending_setup_headers(&pool, &state, "enable-reset").await;
        let bad_code = bad_numeric_code(&secret);
        for _ in 0..3 {
            let err = enable_handler(
                State(state.clone()),
                headers.clone(),
                Json(EnableMfaRequest {
                    code: bad_code.clone(),
                }),
            )
            .await
            .expect_err("invalid enable code must fail");
            assert!(matches!(err, AppError::Validation(_)));
        }
        let failures: Option<i64> =
            sqlx::query_scalar("SELECT failures FROM mfa_failure_budgets WHERE user_id = $1")
                .bind(user_id)
                .fetch_optional(&pool)
                .await
                .expect("read durable budget");
        assert_eq!(failures, Some(3), "three failures must be reserved");

        let valid_code = hotp_code(&secret, totp_step(Utc::now().timestamp()) as u64);
        let (_headers, Json(enabled)) = enable_handler(
            State(state.clone()),
            headers.clone(),
            Json(EnableMfaRequest { code: valid_code }),
        )
        .await
        .expect("a valid enable code under budget must succeed");
        assert_eq!(enabled.recovery_codes.len(), 10);
        let budget_rows: i64 =
            sqlx::query_scalar("SELECT count(*) FROM mfa_failure_budgets WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count durable budget rows");
        assert_eq!(
            budget_rows, 0,
            "successful enable must clear the durable failure budget"
        );
        let enabled_at: Option<chrono::DateTime<Utc>> =
            sqlx::query_scalar("SELECT enabled_at FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("read enabled mfa row");
        assert!(enabled_at.is_some());
        let enabled_events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE user_id = $1 AND event = 'mfa.enabled'",
        )
        .bind(user_id)
        .fetch_one(&pool)
        .await
        .expect("mfa.enabled row");
        assert_eq!(enabled_events, 1);

        cleanup(&pool, user_id, &email).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn mfa_enable_concurrent_failures_cannot_exceed_budget_db() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(Some(TEST_KEY_HEX));
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP mfa_enable_concurrent_failures_cannot_exceed_budget_db: no DATABASE_URL"
            );
            return;
        };
        let state = test_state(&pool);
        let (user_id, email, headers, secret) =
            pending_setup_headers(&pool, &state, "enable-race").await;
        let bad_code = bad_numeric_code(&secret);
        let mut handles = Vec::new();
        for _ in 0..=MAX_MFA_FAILURES {
            let state = state.clone();
            let headers = headers.clone();
            let bad_code = bad_code.clone();
            handles.push(tokio::spawn(async move {
                enable_handler(
                    State(state),
                    headers,
                    Json(EnableMfaRequest { code: bad_code }),
                )
                .await
            }));
        }
        let mut validation_failures = 0usize;
        let mut throttled = 0usize;
        for handle in handles {
            let result = handle.await.expect("task joins");
            match result {
                Err(AppError::Validation(_)) => validation_failures += 1,
                Err(AppError::RateLimited(_)) => throttled += 1,
                other => panic!("unexpected concurrent MFA enable result: {other:?}"),
            }
        }
        assert_eq!(
            validation_failures, MAX_MFA_FAILURES as usize,
            "the budget must admit exactly five failed enable verifications"
        );
        assert_eq!(throttled, 1, "the sixth concurrent attempt must be throttled");
        let failures: Option<i64> =
            sqlx::query_scalar("SELECT failures FROM mfa_failure_budgets WHERE user_id = $1")
                .bind(user_id)
                .fetch_optional(&pool)
                .await
                .expect("read durable budget");
        assert_eq!(failures, Some(MAX_MFA_FAILURES));
        let enabled_at: Option<chrono::DateTime<Utc>> =
            sqlx::query_scalar("SELECT enabled_at FROM user_mfa WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("read pending mfa row");
        assert!(enabled_at.is_none());

        cleanup(&pool, user_id, &email).await;
    }
}
