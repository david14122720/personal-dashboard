use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr},
};

use axum::{
    extract::{ConnectInfo, FromRequestParts, State},
    http::{header, request::Parts, HeaderMap, HeaderValue},
    Json,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    auth::{
        middleware,
        password::verify_password_blocking_then,
        rate_limit::{LoginAdmission, LoginRateLimiter, ThrottleScope},
        security_events, tokens,
    },
    config::TrustedProxy,
    error::AppError,
    state::AppState,
};

/// Look up a user by email. `$1` is cast to `citext` so the comparison is
/// case-insensitive, matching the `CITEXT` column type (a plain `text` bind
/// would otherwise resolve `citext = text` case-sensitively).
const LOGIN_LOOKUP_SQL: &str =
    "SELECT id, password_hash, is_active FROM users WHERE email = $1::citext";

/// Session lifetime when the "Recordarme" checkbox is checked (S5): three
/// days, overriding the configured default of `SESSION_TTL_HOURS` (24h in
/// production).
pub const REMEMBER_ME_TTL_HOURS: i64 = 72;

/// The login insert (S1): the session row keeps the peer address and the
/// sanitized device/browser string the sessions screen shows. `user_agent`
/// is bound as `$5` after [`security_events::sanitize_user_agent`] stripped
/// control characters and bounded the length, so a hostile header can neither
/// grow the row without bound nor inject lines into the logs that quote it.
const INSERT_SESSION_SQL: &str = "INSERT INTO sessions (user_id, token_hash, expires_at, ip_address, user_agent) VALUES ($1,$2,$3,$4::inet,$5) RETURNING id";

/// S6 (round 10, amended Log L3): durable account lockout. Failures are
/// counted per closed account pseudonym over a rolling 15-minute window; ten
/// failures lock the account before any user lookup or Argon2 verification.
const DURABLE_LOGIN_FAILURE_COUNT_SQL: &str = "SELECT count(*) FROM security_events WHERE event = 'login.failure' AND account_ref = $1 AND occurred_at > now() - interval '15 minutes'";
const DURABLE_LOGIN_LOCKOUT_THRESHOLD: i64 = 10;
const DURABLE_LOGIN_LOCKOUT_RETRY_SECS: u64 = 900;
/// Bound on the durable lockout read, so a sick/unreachable database falls
/// back to the in-memory limiter instead of stalling the login route until the
/// API timeout. A healthy query finishes in well under a millisecond.
const DURABLE_LOCKOUT_QUERY_TIMEOUT: std::time::Duration =
    std::time::Duration::from_millis(500);
/// Canonical account key derived locally before the atomic admission decision
/// (round 11, F-c3c880139e / JD-B-001 / JD-A-001). `normalize_account` uses
/// single-scalar lowercasing, so U+0130 maps to ASCII `i` just like the
/// deployed PostgreSQL `lower($1::citext)` mapping; this keeps the limiter key
/// and `account_ref` aligned with the CITEXT identity without performing any
/// database work before admission.
pub(crate) fn canonical_account(email: &str) -> String {
    LoginRateLimiter::normalize_account(email)
}

#[derive(Clone, Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    /// Optional "Recordarme" flag. `#[serde(default)]` keeps older clients
    /// working: an omitted field means the default session TTL.
    #[serde(default)]
    pub remember_me: bool,
}

/// S6 (round 3): `Debug` is written by hand so the plaintext password can never
/// reach a log line, a panic message or a `tracing` field by accident. Every
/// other field stays visible for diagnostics, and the marker keeps it obvious
/// that a value was withheld rather than empty.
impl std::fmt::Debug for LoginRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LoginRequest")
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .field("remember_me", &self.remember_me)
            .finish()
    }
}

#[derive(Debug, Serialize)]
pub struct LoginResponse {
    /// The session token itself is NOT part of the body any more
    /// (endurecimiento S5 / L4): it travels only in the session cookie
    /// (`__Host-pd_session` in the Secure default, `pd_session` under the
    /// `COOKIE_SECURE=false` LAN opt-out; round 3, S3).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<Utc>>,
    /// S8: password step for an MFA-enabled user; no session cookie yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mfa_required: Option<bool>,
    /// S8: single-use challenge token returned with `mfa_required`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub challenge_token: Option<String>,
}

impl LoginResponse {
    pub fn session(expires_at: chrono::DateTime<Utc>) -> Self {
        Self {
            expires_at: Some(expires_at),
            mfa_required: None,
            challenge_token: None,
        }
    }

    pub fn mfa_challenge(challenge_token: String) -> Self {
        Self {
            expires_at: None,
            mfa_required: Some(true),
            challenge_token: Some(challenge_token),
        }
    }
}

/// Infallible peer-address extractor (DD1): reads the
/// `ConnectInfo<SocketAddr>` extension installed by
/// `into_make_service_with_connect_info::<SocketAddr>()` and yields `None`
/// when it is absent (for example in the `oneshot` harness) instead of
/// rejecting, so a missing peer can never turn into a 500.
#[derive(Debug, Clone, Copy)]
pub struct PeerAddr(pub Option<SocketAddr>);

impl<S> FromRequestParts<S> for PeerAddr
where
    S: Send + Sync,
{
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|info| info.0),
        ))
    }
}

/// Fixed, non-spoofable key for a request whose peer address is unknown
/// (DD2): never a header-derived value.
pub const LOCAL_PEER_FALLBACK: IpAddr = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));

/// Single key-derivation path (DD2, round 3 S2): the resolved client address
/// shared by the login rate limiter, the `/api` rate limiter and the
/// `sessions.ip_address` bound at login.
///
/// Order, fail-closed at every step:
/// 1. No socket peer -> [`LOCAL_PEER_FALLBACK`], never a header value.
/// 2. Untrusted peer -> its socket address. Both headers are ignored entirely,
///    so a forged header can never rotate a rate-limit bucket.
/// 3. Trusted peer and exactly one parseable `client_ip_header` value -> that
///    address (the Cloudflare visitor, not the edge). Two conflicting values
///    are ambiguous and count as unusable.
/// 4. Otherwise the right-most `X-Forwarded-For` element that parses as an IP
///    and is not in the trusted set, walking right to left. The right-most
///    element must parse: an unparseable right-most element falls back to the
///    peer instead of falling through to an older, client-controlled element.
/// 5. Otherwise the peer address. `X-Real-Ip` is never consulted.
pub fn rate_limit_key(
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    trusted: &[TrustedProxy],
    client_ip_header: &str,
) -> IpAddr {
    let Some(peer_ip) = peer.map(|addr| addr.ip()) else {
        return LOCAL_PEER_FALLBACK;
    };
    if !trusted.iter().any(|proxy| proxy.contains(peer_ip)) {
        return peer_ip;
    }
    // Only a trusted peer reaches this point, so the header is not spoofable
    // by the client: Cloudflare overwrites it at the edge.
    if let Some(client_ip) = forwarded_client_ip(headers, client_ip_header) {
        return client_ip;
    }
    let Some(value) = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
    else {
        return peer_ip;
    };
    let elements: Vec<&str> = value.split(',').map(str::trim).collect();
    // A.1 fail-closed rule: the element the trusted proxy itself appended
    // (the right-most one) must parse; otherwise the whole header is
    // untrustworthy and the peer address is the key.
    if elements.last().is_none_or(|element| element.parse::<IpAddr>().is_err()) {
        return peer_ip;
    }
    for element in elements.iter().rev() {
        if let Ok(candidate) = element.parse::<IpAddr>() {
            if !trusted.iter().any(|proxy| proxy.contains(candidate)) {
                return candidate;
            }
        }
    }
    peer_ip
}

/// The forwarded client address from the configured header, when it is
/// unambiguous and parses as an IP. More than one value for the same header
/// means the chain is broken, so the caller falls back to the XFF walk instead
/// of picking one arbitrarily.
fn forwarded_client_ip(headers: &HeaderMap, client_ip_header: &str) -> Option<IpAddr> {
    let mut values = headers.get_all(client_ip_header).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    value.to_str().ok()?.trim().parse().ok()
}

/// Decide whether the login attempt is authenticated (A3).
///
/// A syntactically valid attempt must always execute exactly one Argon2
/// verification — against the stored hash, or against the fixed dummy PHC
/// hash when the row is missing or inactive — before the identical generic
/// 401 is returned. `is_active` is evaluated only after that verification.
///
/// S4 (round 3): the verification itself runs on a blocking thread through
/// [`verify_password_blocking_then`], while this function keeps a single call
/// site so the one-verification invariant stays structural.
///
/// S4 corrective: the admission guard is moved into the blocking closure, so
/// the slot follows the Argon2 work instead of the future awaiting it. A
/// cancelled/timed-out handler future drops only its `JoinHandle`; the closure
/// keeps the slot reserved until the verification finishes, then resolves the
/// attempt's own success/failure accounting exactly once (so a cancelled guess
/// still charges the failure budget). If the blocking task never starts, the
/// closure and the guard are dropped together, releasing the slot without a
/// guess.
async fn verify_credentials(
    password: &str,
    row: Option<(&str, bool)>,
    admission: LoginAdmission<'static>,
) -> bool {
    let (hash, is_active) = match row {
        Some((hash, is_active)) => (hash, is_active),
        None => (crate::auth::password::DUMMY_PASSWORD_HASH, false),
    };
    let verified = verify_password_blocking_then(
        password.to_string(),
        hash.to_string(),
        move |verified| {
            if verified && is_active {
                admission.success();
            } else {
                admission.failure();
            }
        },
    )
    .await;
    verified && is_active
}

pub async fn login_handler(
    State(state): State<AppState>,
    peer: PeerAddr,
    headers: HeaderMap,
    Json(body): Json<LoginRequest>,
) -> Result<(HeaderMap, Json<LoginResponse>), AppError> {
    // Round 10 (S4): defence in depth on top of the route-level middleware.
    if !crate::auth::csrf::login_same_origin_evidence(&headers) {
        return Err(AppError::Csrf);
    }
    let email = body.email.trim().to_string();
    let password = body.password;

    if email.is_empty() || password.is_empty() {
        return Err(AppError::Validation("email and password required".into()));
    }
    if email.len() > 320 || password.len() > 1024 {
        return Err(AppError::Validation("invalid input".into()));
    }

    let ip = rate_limit_key(
        peer.0,
        &headers,
        state.rate_limiter.trusted_proxies(),
        state.rate_limiter.client_ip_header(),
    );
    let account = canonical_account(&email);

    // S2 (L4): one atomic admission decision before any DB or Argon2 work. It
    // enforces the IP budget (bounds work from one source), the process-wide
    // verification cap (bounds total Argon2 CPU/memory), the per-account slot
    // (a parallel burst cannot multiply guesses for one identity) and the
    // per-account pacing gate (bounds a distributed attack from many sources).
    // The refusal is identical for known and unknown accounts, and the wait is
    // bounded and cleared by a successful login, so this is a delay, not a
    // permanent lockout. Residual risks (in-process state, replicas, restarts,
    // owner availability under sustained attack) are documented in
    // `openspec/specs/session-auth/spec.md`.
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

    // S6 (round 10, amended Log L3): durable account lockout across restarts
    // and IP rotation. The count is over persisted `login.failure` rows for
    // the closed account pseudonym inside the last 15 minutes. It runs before
    // the user lookup and Argon2 verification, so a locked account answers
    // 429 without querying the user row or hashing anything. The durable layer
    // is account-scoped only; the in-memory IP budget and pacing above stay
    // unchanged. A count failure falls back to the in-memory limits.
    let durable_lock = tokio::time::timeout(
        DURABLE_LOCKOUT_QUERY_TIMEOUT,
        sqlx::query_scalar::<_, i64>(DURABLE_LOGIN_FAILURE_COUNT_SQL)
            .bind(security_events::account_ref(&account))
            .fetch_one(&state.pool),
    )
    .await;
    let locked = match durable_lock {
        Ok(Ok(count)) => count >= DURABLE_LOGIN_LOCKOUT_THRESHOLD,
        Ok(Err(_)) | Err(_) => {
            tracing::warn!(
                target: "security",
                event = "login.lockout_check_failed",
                "failed to read persisted login failures; continuing with in-memory limits only"
            );
            false
        }
    };
    if locked {
        // Sync emit only: persisting a refusal here would add a row per
        // attempt while the account stays locked, growing without bound.
        security_events::login_throttled(
            &account,
            ip,
            ThrottleScope::Account,
            DURABLE_LOGIN_LOCKOUT_RETRY_SECS,
        );
        return Err(AppError::RateLimited(DURABLE_LOGIN_LOCKOUT_RETRY_SECS));
    }

    // S1/S3: sanitize once; the session row and the audit event get the same
    // bounded value, with control characters stripped.
    let user_agent = security_events::sanitize_user_agent(&headers);

    // Fetch user by CITEXT email
    let row = sqlx::query_as::<_, (uuid::Uuid, String, bool)>(LOGIN_LOOKUP_SQL)
    .bind(&email)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| AppError::Internal)?;

    // A3: every syntactically valid attempt runs exactly one Argon2
    // verification — against the stored hash, or against the fixed dummy
    // hash when the row is missing/inactive — so the timing cannot
    // distinguish account existence. The 401 stays identical and generic.
    // S4: that verification runs on a blocking thread and takes ownership of
    // the admission guard, so the account slot and the process-wide cap stay
    // held by the Argon2 work itself even if this handler future is cancelled.
    let verified_user_id = match &row {
        Some((user_id, hash, is_active)) => {
            verify_credentials(
                &password,
                Some((hash.as_str(), *is_active)),
                admission,
            )
            .await
            .then_some(*user_id)
        }
        None => {
            verify_credentials(&password, None, admission).await;
            None
        }
    };
    let Some(user_id) = verified_user_id else {
        security_events::persist_login_failure(
            &state.pool,
            &account,
            ip,
            user_agent.as_deref(),
        )
        .await;
        // The same gate `try_admit_login` uses, so the hint is the truth and
        // an attacker who knows the e-mail cannot renew an unbounded lockout
        // against the owner: the delay is capped and a success clears it.
        if let Some(retry) = state.rate_limiter.account_retry(&account) {
            let secs = retry.as_secs().max(1);
            security_events::persist_login_throttled(
                &state.pool,
                &account,
                ip,
                ThrottleScope::Account,
                secs,
            )
            .await;
            return Err(AppError::RateLimited(secs));
        }
        return Err(AppError::Auth);
    };

    // S8 (round 10): an MFA-enabled account gets a single-use challenge
    // instead of a session. The key must be configured (absent/malformed fails
    // closed with 503 MFA_NOT_CONFIGURED), and nothing is persisted in
    // `sessions` and no cookie is minted until the second factor succeeds.
    let mfa_enabled: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM user_mfa WHERE user_id = $1 AND enabled_at IS NOT NULL)",
    )
    .bind(user_id)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| AppError::Internal)?;
    if mfa_enabled {
        crate::config::mfa_encryption_key_from_env()
            .map_err(|_| AppError::MfaNotConfigured)?
            .ok_or(AppError::MfaNotConfigured)?;
        let challenge_token = tokens::generate_token();
        let challenge_hash = tokens::hash_token(&challenge_token);
        let challenge_expires_at =
            Utc::now() + Duration::minutes(crate::routes::mfa::MFA_CHALLENGE_TTL_MINUTES);
        // Round 11 (F-f890428cb2): serialize issuance per user, prune rows
        // older than the issuance window, and cap fresh challenges per window
        // so a password holder can neither flood mfa_challenges nor reset the
        // second-factor budget with unbounded fresh tokens.
        let mut challenge_tx = state
            .pool
            .begin()
            .await
            .map_err(|_| AppError::Internal)?;
        let locked_user: Option<uuid::Uuid> =
            sqlx::query_scalar("SELECT id FROM users WHERE id = $1 FOR UPDATE")
                .bind(user_id)
                .fetch_optional(&mut *challenge_tx)
                .await
                .map_err(|_| AppError::Internal)?;
        if locked_user.is_none() {
            return Err(AppError::Internal);
        }
        let window_minutes = crate::routes::mfa::MFA_CHALLENGE_ISSUANCE_WINDOW_MINUTES;
        sqlx::query(
            "DELETE FROM mfa_challenges WHERE user_id = $1 \
             AND created_at <= now() - make_interval(mins => $2::int)",
        )
        .bind(user_id)
        .bind(window_minutes as i32)
        .execute(&mut *challenge_tx)
        .await
        .map_err(|_| AppError::Internal)?;
        // Only active (unconsumed, unexpired) challenges count against the
        // issuance cap: a completed MFA login consumes its challenge and must
        // not turn successful logins into a 429 later in the same window,
        // while an attacker's still-usable unconsumed challenges stay capped
        // (round 11, JD-A-005).
        let (recent_challenges, oldest_created_at): (i64, Option<chrono::DateTime<Utc>>) =
            sqlx::query_as(
                "SELECT count(*)::bigint, min(created_at) FROM mfa_challenges \
                 WHERE user_id = $1 AND created_at > now() - make_interval(mins => $2::int) \
                 AND consumed_at IS NULL AND expires_at > now()",
            )
            .bind(user_id)
            .bind(window_minutes as i32)
            .fetch_one(&mut *challenge_tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if recent_challenges >= crate::routes::mfa::MAX_MFA_CHALLENGES_PER_WINDOW {
            let retry_secs = oldest_created_at
                .map(|oldest| {
                    let deadline = oldest + Duration::minutes(window_minutes);
                    (deadline - Utc::now()).num_seconds().max(1) as u64
                })
                .unwrap_or(1);
            challenge_tx.commit().await.map_err(|_| AppError::Internal)?;
            security_events::persist_mfa_failure(&state.pool, user_id, Some(retry_secs)).await;
            return Err(AppError::RateLimited(retry_secs));
        }
        sqlx::query(
            "INSERT INTO mfa_challenges (user_id, token_hash, remember_me, expires_at) VALUES ($1,$2,$3,$4)",
        )
        .bind(user_id)
        .bind(&challenge_hash)
        .bind(body.remember_me)
        .bind(challenge_expires_at)
        .execute(&mut *challenge_tx)
        .await
        .map_err(|_| AppError::Internal)?;
        challenge_tx.commit().await.map_err(|_| AppError::Internal)?;
        let mut response_headers = HeaderMap::new();
        response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok((
            response_headers,
            Json(LoginResponse::mfa_challenge(challenge_token)),
        ));
    }

    // A2: a successful login clears the account bucket (failures + pacing) and
    // never consumes the IP budget. S2: the slot is released in the same
    // critical section, so the next attempt sees a consistent state.
    issue_session_response(
        &state,
        user_id,
        &account,
        ip,
        user_agent.as_deref(),
        body.remember_me,
    )
    .await
}

/// Shared session issuance for the password step (`/api/login`) and the
/// second-factor step (`/api/login/mfa`): mint token, insert session row,
/// persist `login.success`, and build the cookie/no-store response. Keeping
/// one helper guarantees the MFA-completed login is identical to a normal one
/// while honoring the `remember_me` flag stored on the challenge.
pub(crate) async fn issue_session_response(
    state: &AppState,
    user_id: uuid::Uuid,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
    remember_me: bool,
) -> Result<(HeaderMap, Json<LoginResponse>), AppError> {
    let token = tokens::generate_token();
    let token_hash = tokens::hash_token(&token);
    // S5: a checked "Recordarme" overrides the configured default (24h in
    // production) with the 72h window; the flag is optional, so an older
    // client that omits `remember_me` keeps the configured default.
    let ttl_hours = if remember_me {
        REMEMBER_ME_TTL_HOURS
    } else {
        state.session_ttl_hours as i64
    };
    let expires_at = Utc::now() + Duration::hours(ttl_hours);

    let ip_str = ip.to_string();
    // S1: the session row now carries the sanitized device/browser string, so
    // the sessions screen can show it and a suspicious login is recognizable.
    // `RETURNING id` feeds the audit event without a second round trip.
    let session_id: uuid::Uuid = sqlx::query_scalar(INSERT_SESSION_SQL)
        .bind(user_id)
        .bind(&token_hash)
        .bind(expires_at)
        .bind(&ip_str)
        .bind(user_agent)
        .fetch_one(&state.pool)
        .await
        .map_err(|_| AppError::Internal)?;

    security_events::persist_login_success(
        &state.pool,
        user_id,
        session_id,
        account,
        ip,
        user_agent,
        ttl_hours,
    )
    .await;

    // A7: the response sets a freshly minted session cookie, so it must
    // never be cached. Set here, on this handler only: a global header layer
    // would blanket-stamp every read route and static asset.
    //
    // S5 (D3): the token leaves the body and travels in the httpOnly cookie
    // with the same TTL as the server-side session. Round 3 (S3):
    // `COOKIE_SECURE` is fail-closed (absent means `true`), so the default is
    // the `__Host-pd_session` cookie with `Secure`; only the explicit
    // `COOKIE_SECURE=false` LAN opt-out drops `Secure` and with it the
    // `__Host-` prefix, which browsers would otherwise reject. The name and
    // the attribute are decided together in `middleware::session_cookie_header`
    // so an invalid prefix cannot be emitted.
    let secure = crate::config::cookie_secure_from_env().map_err(|_| AppError::Internal)?;
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response_headers.insert(
        header::SET_COOKIE,
        middleware::session_cookie_header(&token, ttl_hours * 3600, secure),
    );
    Ok((
        response_headers,
        Json(LoginResponse::session(expires_at)),
    ))
}

#[cfg(test)]
mod tests {
    // The env-var tests serialize against each other with a `std::sync::Mutex`
    // held for the whole test body, including awaits. That guard is the point:
    // it keeps two tests from mutating the same process env at once, and it is
    // never contended from a second task on the same runtime, so clippy's
    // async-aware-lock advice does not apply here.
    #![allow(clippy::await_holding_lock)]

    use super::*;
    use crate::auth::{
        rate_limit::{LoginRateLimiter, ThrottleScope},
        security_events::{self, SecurityEvent},
    };
    use crate::config::TrustedProxy;
    use crate::state::AppState;
    use axum::extract::FromRequestParts;
    use axum::http::Request;
    use std::net::{IpAddr, SocketAddr};
    use std::sync::Arc;

    fn ip(s: &str) -> IpAddr {
        s.parse().expect("test IP literal")
    }

    fn peer(s: &str) -> SocketAddr {
        SocketAddr::new(ip(s), 443)
    }

    fn xff(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", value.parse().unwrap());
        headers
    }

    fn trusted(tokens: &[&str]) -> Vec<TrustedProxy> {
        tokens.iter().map(|t| TrustedProxy::exact(ip(t))).collect()
    }

    fn test_state(limiter: Arc<LoginRateLimiter>) -> AppState {
        AppState {
            // A short acquire timeout keeps the "passes the limiter" path
            // fast: those requests reach the DB (no server is running) and
            // must fail there, not in the limiter.
            pool: sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(std::time::Duration::from_millis(100))
                .connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        }
    }

    /// One owned admission for the `verify_credentials` unit tests, which
    /// exercise the same blocking seam the handler uses.
    fn admit(limiter: &Arc<LoginRateLimiter>, account: &str) -> LoginAdmission<'static> {
        limiter
            .try_admit_login_owned(ip("203.0.113.90"), account)
            .expect("test admission")
    }

    fn login_body() -> LoginRequest {
        LoginRequest {
            email: "user@example.com".into(),
            password: "correct horse battery staple".into(),
            remember_me: false,
        }
    }

    #[test]
    fn login_lookup_binds_email_as_citext() {
        // Regression: the email lookup predicate MUST cast `$1` to `citext` so
        // that `citext = citext` comparison is case-insensitive. If it binds a
        // plain `text` value, PG falls back to case-sensitive comparison and
        // login fails for any casing other than the stored one.
        assert!(
            LOGIN_LOOKUP_SQL.contains("WHERE email = $1::citext"),
            "login lookup must use CITEXT-aware comparison, got: {LOGIN_LOOKUP_SQL}"
        );
    }

    // -- S1.3 RED: peer-address key derivation (SEC-004, DD1/DD2) --

    #[test]
    fn rate_limit_key_ignores_headers_for_an_untrusted_peer() {
        let headers = xff("203.0.113.9");
        assert_eq!(
            rate_limit_key(Some(peer("198.51.100.4")), &headers, &[], CF_HEADER),
            ip("198.51.100.4"),
            "an untrusted peer must be keyed by its socket address"
        );

        // X-Real-Ip is not consulted at all (DD2 drops it from the key path).
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "203.0.113.9".parse().unwrap());
        assert_eq!(
            rate_limit_key(Some(peer("198.51.100.4")), &headers, &[], CF_HEADER),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn rate_limit_key_uses_right_most_untrusted_xff_for_a_trusted_peer() {
        let trusted = trusted(&["198.51.100.4"]);
        let headers = xff("203.0.113.9, 10.0.0.1");
        assert_eq!(
            rate_limit_key(Some(peer("198.51.100.4")), &headers, &trusted, CF_HEADER),
            ip("10.0.0.1"),
            "a trusted peer must be keyed by the right-most untrusted XFF element"
        );
    }

    #[test]
    fn rate_limit_key_walks_past_trusted_hops_right_to_left() {
        let trusted = trusted(&["192.0.2.1", "192.0.2.2"]);
        let headers = xff("203.0.113.5, 192.0.2.1, 192.0.2.2");
        assert_eq!(
            rate_limit_key(Some(peer("192.0.2.1")), &headers, &trusted, CF_HEADER),
            ip("203.0.113.5"),
            "every trusted hop on the right must be skipped"
        );
    }

    #[test]
    fn rate_limit_key_ignores_a_spoofed_left_element_behind_an_appending_proxy() {
        // Append-style proxy: the client prefix stays left of the real socket
        // address the proxy appended, so rotating it must never mint a bucket.
        let trusted = trusted(&["192.0.2.10"]);
        let headers = xff("10.0.0.99, 192.0.2.7");
        assert_eq!(
            rate_limit_key(Some(peer("192.0.2.10")), &headers, &trusted, CF_HEADER),
            ip("192.0.2.7")
        );
    }

    #[test]
    fn rate_limit_key_all_trusted_elements_falls_back_to_the_peer() {
        let trusted = trusted(&["192.0.2.1", "198.51.100.4"]);
        let headers = xff("192.0.2.1, 192.0.2.1");
        assert_eq!(
            rate_limit_key(Some(peer("198.51.100.4")), &headers, &trusted, CF_HEADER),
            ip("198.51.100.4"),
            "a fully trusted chain must key the proxy socket itself"
        );
    }

    #[test]
    fn rate_limit_key_falls_back_to_the_peer_on_malformed_xff() {
        let trusted = trusted(&["198.51.100.4"]);
        for value in ["garbage", "garbage, still-garbage", "300.0.0.1"] {
            let headers = xff(value);
            assert_eq!(
                rate_limit_key(Some(peer("198.51.100.4")), &headers, &trusted, CF_HEADER),
                ip("198.51.100.4"),
                "malformed XFF {value:?} must fall back to the peer"
            );
        }
        // A valid element left of an unparseable RIGHT-most element must not
        // become the key: walk right, fail closed.
        let headers = xff("203.0.113.9, garbage");
        assert_eq!(
            rate_limit_key(Some(peer("198.51.100.4")), &headers, &trusted, CF_HEADER),
            ip("198.51.100.4"),
            "an unparseable right-most element must fall back to the peer"
        );
        // An absent XFF header falls back to the peer too.
        assert_eq!(
            rate_limit_key(
                Some(peer("198.51.100.4")),
                &HeaderMap::new(),
                &trusted,
                CF_HEADER,
            ),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn rate_limit_key_without_a_peer_uses_the_local_fallback() {
        assert_eq!(LOCAL_PEER_FALLBACK, ip("127.0.0.1"));
        // Even when the absent peer would be trusted and the header parses,
        // no header value may become the key.
        let trusted = trusted(&["127.0.0.1"]);
        let headers = xff("203.0.113.9");
        assert_eq!(rate_limit_key(None, &headers, &[], CF_HEADER), LOCAL_PEER_FALLBACK);
        assert_eq!(
            rate_limit_key(None, &headers, &trusted, CF_HEADER),
            LOCAL_PEER_FALLBACK
        );
    }

    // -- S2 (round 3): client-IP header gated by TRUSTED_PROXIES --

    const CF_HEADER: &str = "cf-connecting-ip";

    fn client_ip_header(name: &'static str, value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(name, value.parse().unwrap());
        headers
    }

    #[test]
    fn rate_limit_key_honours_the_client_ip_header_from_a_trusted_peer() {
        let trusted = trusted(&["10.9.0.1"]);
        assert_eq!(
            rate_limit_key(
                Some(peer("10.9.0.1")),
                &client_ip_header(CF_HEADER, "203.0.113.7"),
                &trusted,
                CF_HEADER,
            ),
            ip("203.0.113.7"),
            "behind Cloudflare the visitor address, not the edge, is the key"
        );

        // A parseable header wins over the XFF walk, even when the walk would
        // also resolve an address (Cloudflare appends the real client there).
        let mut headers = client_ip_header(CF_HEADER, "203.0.113.7");
        headers.extend(xff("10.0.0.99, 192.0.2.7"));
        assert_eq!(
            rate_limit_key(Some(peer("10.9.0.1")), &headers, &trusted, CF_HEADER),
            ip("203.0.113.7"),
            "the explicit client-IP header must be preferred over XFF"
        );
    }

    #[test]
    fn rate_limit_key_ignores_a_forged_client_ip_header_from_an_untrusted_peer() {
        let trusted = trusted(&["10.9.0.1"]);
        let peer_addr = Some(peer("198.51.100.4"));
        for forged in ["203.0.113.7", "203.0.113.8"] {
            assert_eq!(
                rate_limit_key(
                    peer_addr,
                    &client_ip_header(CF_HEADER, forged),
                    &trusted,
                    CF_HEADER,
                ),
                ip("198.51.100.4"),
                "an untrusted peer must be keyed by its socket address, never by the header"
            );
        }

        // XFF stays ignored for an untrusted peer as well: neither header may
        // rotate the bucket.
        let mut headers = client_ip_header(CF_HEADER, "203.0.113.7");
        headers.extend(xff("203.0.113.9, 10.0.0.1"));
        assert_eq!(
            rate_limit_key(peer_addr, &headers, &trusted, CF_HEADER),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn rate_limit_key_falls_back_to_the_xff_walk_without_a_usable_client_ip_header() {
        let trusted = trusted(&["198.51.100.4"]);
        let peer_addr = Some(peer("198.51.100.4"));

        // Absent header -> the existing right-most-untrusted walk.
        assert_eq!(
            rate_limit_key(peer_addr, &xff("203.0.113.9, 10.0.0.1"), &trusted, CF_HEADER),
            ip("10.0.0.1")
        );

        // Blank / unparseable / comma-joined header values must not shadow the
        // walk: they are not a usable address.
        for bad in ["garbage", "", "   ", "203.0.113.9, 10.0.0.1", "300.0.0.1"] {
            let mut headers = client_ip_header(CF_HEADER, bad);
            headers.extend(xff("203.0.113.9, 10.0.0.1"));
            assert_eq!(
                rate_limit_key(peer_addr, &headers, &trusted, CF_HEADER),
                ip("10.0.0.1"),
                "unusable client-IP header {bad:?} must fall back to the XFF walk"
            );
        }

        // No usable header and no XFF -> the peer, never a constant bucket.
        assert_eq!(
            rate_limit_key(peer_addr, &client_ip_header(CF_HEADER, "garbage"), &trusted, CF_HEADER),
            ip("198.51.100.4")
        );
        assert_eq!(
            rate_limit_key(peer_addr, &HeaderMap::new(), &trusted, CF_HEADER),
            ip("198.51.100.4")
        );
    }

    #[test]
    fn rate_limit_key_only_reads_the_configured_client_ip_header() {
        let trusted = trusted(&["10.9.0.1"]);
        let mut headers = client_ip_header("x-client-ip", "203.0.113.7");
        headers.insert(CF_HEADER, "203.0.113.99".parse().unwrap());
        assert_eq!(
            rate_limit_key(Some(peer("10.9.0.1")), &headers, &trusted, "x-client-ip"),
            ip("203.0.113.7"),
            "an operator-configured header name must be the one that is read"
        );
        assert_eq!(
            rate_limit_key(Some(peer("10.9.0.1")), &headers, &trusted, "x-other-ip"),
            ip("10.9.0.1"),
            "the default Cloudflare header must not be read when another name is configured"
        );
    }

    #[test]
    fn rate_limit_key_ignores_an_ambiguous_duplicate_client_ip_header() {
        let trusted = trusted(&["198.51.100.4"]);
        let peer_addr = Some(peer("198.51.100.4"));
        let mut headers = HeaderMap::new();
        headers.append(CF_HEADER, "203.0.113.7".parse().unwrap());
        headers.append(CF_HEADER, "203.0.113.8".parse().unwrap());
        headers.extend(xff("203.0.113.9"));
        assert_eq!(
            rate_limit_key(peer_addr, &headers, &trusted, CF_HEADER),
            ip("203.0.113.9"),
            "two conflicting header values are ambiguous and must fall back to the walk"
        );

        let mut headers = HeaderMap::new();
        headers.append(CF_HEADER, "203.0.113.7".parse().unwrap());
        headers.append(CF_HEADER, "203.0.113.8".parse().unwrap());
        assert_eq!(
            rate_limit_key(peer_addr, &headers, &trusted, CF_HEADER),
            ip("198.51.100.4"),
            "an ambiguous header must never pick one of the values"
        );
    }

    #[tokio::test]
    async fn login_limiter_uses_the_client_ip_header_from_a_trusted_peer_only() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(trusted(&[
            "10.9.0.1",
        ])));
        block_ip(&limiter, ip("203.0.113.7"), 10);
        let state = test_state(limiter);

        // Trusted edge + header -> the visitor's bucket is consulted.
        let res = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("10.9.0.1"))),
            client_ip_header(CF_HEADER, "203.0.113.7"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "a trusted peer must be gated by the client-IP header bucket: {res:?}"
        );

        // Untrusted peer + the same forged header -> that bucket is not
        // consulted (the request reaches the DB and fails there, not 429).
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            client_ip_header(CF_HEADER, "203.0.113.7"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::Internal)),
            "an untrusted peer must not be gated by a forged header: {res:?}"
        );
    }

    /// S2 (round 3): behind a trusted proxy the resolved visitor address — not
    /// the Cloudflare edge — is what `sessions.ip_address` records.
    #[tokio::test]
    async fn login_persists_the_client_ip_header_address_behind_a_trusted_proxy() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP login_persists_the_client_ip_header_address_behind_a_trusted_proxy: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "cf-ip").await;
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: Arc::new(LoginRateLimiter::with_trusted_proxies(trusted(&[
                "198.51.100.4",
            ]))),
        };
        let (response_headers, _) = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            client_ip_header(CF_HEADER, "203.0.113.77"),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login must succeed");
        let raw = cookie_token(&set_cookie(&response_headers));
        let stored_ip: Option<String> =
            sqlx::query_scalar("SELECT host(ip_address) FROM sessions WHERE token_hash = $1")
                .bind(crate::auth::tokens::hash_token(&raw))
                .fetch_one(&pool)
                .await
                .expect("read the stored ip_address");
        assert_eq!(
            stored_ip.as_deref(),
            Some("203.0.113.77"),
            "S2: the session must record the resolved visitor address, not the edge"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn peer_addr_extractor_is_infallible_and_reads_connect_info() {
        let (mut parts, _) = Request::builder().body(()).unwrap().into_parts();
        let extracted = PeerAddr::from_request_parts(&mut parts, &()).await.unwrap();
        assert!(extracted.0.is_none(), "absent extension must not reject");

        let (mut parts, _) = Request::builder().body(()).unwrap().into_parts();
        parts.extensions.insert(ConnectInfo(peer("198.51.100.4")));
        let extracted = PeerAddr::from_request_parts(&mut parts, &()).await.unwrap();
        assert_eq!(extracted.0, Some(peer("198.51.100.4")));
    }

    // -- Handlers: the failure-only limiter gates the key derivation --

    /// Burn `n` IP-bucket failures without touching `user@example.com`'s
    /// account bucket: each blocker email gets a single failure.
    fn block_ip(limiter: &LoginRateLimiter, ip: IpAddr, n: usize) {
        for i in 0..n {
            limiter.record_failure(ip, &format!("blocker-{i}@example.com"));
        }
    }

    fn test_pool() -> Option<sqlx::PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    async fn cleanup_user(pool: &sqlx::PgPool, user_id: uuid::Uuid) {
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    async fn cleanup_security_events_for_account(pool: &sqlx::PgPool, account_ref: &str) {
        sqlx::query("DELETE FROM security_events WHERE account_ref = $1")
            .bind(account_ref)
            .execute(pool)
            .await
            .expect("cleanup security events for account");
    }

    /// The throwaway fixture must not outlive its test: neither the user row
    /// nor any session it owned (sessions cascade from `users(id)`) may remain
    /// in production.
    async fn assert_user_fully_deleted(pool: &sqlx::PgPool, user_id: uuid::Uuid) {
        let users: i64 = sqlx::query_scalar("SELECT count(*) FROM users WHERE id = $1")
            .bind(user_id)
            .fetch_one(pool)
            .await
            .expect("count leftover users");
        let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
            .bind(user_id)
            .fetch_one(pool)
            .await
            .expect("count leftover sessions");
        assert_eq!(
            (users, sessions),
            (0, 0),
            "the throwaway user and its sessions must not outlive the test"
        );
    }

    // -- S3/S5: the session TTL branch (default vs `Recordarme`) --

    /// The production default is pinned through `SESSION_TTL_HOURS`; the TTL
    /// tests configure `AppState` with this same value instead of a second
    /// hard-coded copy, so the handler branch is what they exercise.
    fn configured_ttl_hours() -> u64 {
        std::env::var("SESSION_TTL_HOURS")
            .expect("SESSION_TTL_HOURS must be sourced with DATABASE_URL")
            .parse()
            .expect("SESSION_TTL_HOURS must be an integer")
    }

    async fn seed_login_user(pool: &sqlx::PgPool, label: &str) -> (String, String, uuid::Uuid) {
        let email = format!("login-{label}-{}@example.com", uuid::Uuid::new_v4());
        let password = "correct horse battery staple".to_string();
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(crate::auth::password::hash_password(&password).expect("hash password"))
        .bind("login ttl test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        (email, password, user_id)
    }

    /// A legacy client that omits `remember_me` must keep the default session:
    /// the field is `#[serde(default)]`, not required and not denied.
    #[test]
    fn login_request_defaults_remember_me_to_false() {
        let request: LoginRequest =
            serde_json::from_str(r#"{"email":"user@example.com","password":"secret"}"#)
                .expect("a login body without remember_me must deserialize");
        assert!(
            !request.remember_me,
            "an omitted remember_me must mean the default TTL"
        );
    }

    // -- S6 (round 3): the request must never render its plaintext password --

    #[test]
    fn login_request_debug_redacts_the_password() {
        let plaintext = "correct horse battery staple";
        let request = LoginRequest {
            email: "owner@example.com".into(),
            password: plaintext.into(),
            remember_me: true,
        };

        let rendered = format!("{request:?}");
        assert!(
            !rendered.contains(plaintext),
            "Debug must never render the plaintext password: {rendered}"
        );
        assert!(
            rendered.contains("<redacted>"),
            "the password field must be visibly redacted: {rendered}"
        );
        assert!(
            rendered.contains("owner@example.com"),
            "the non-secret fields must stay visible: {rendered}"
        );
        assert!(
            rendered.contains("remember_me: true"),
            "the non-secret fields must stay visible: {rendered}"
        );

        // `Clone` and `Deserialize` behaviour is unchanged: only the Debug
        // rendering is redacted, the payload itself still carries the value.
        assert_eq!(request.clone().password, plaintext);
        let parsed: LoginRequest =
            serde_json::from_str(r#"{"email":"user@example.com","password":"secret"}"#)
                .expect("a JSON login body must still deserialize");
        assert_eq!(parsed.password, "secret");
        assert!(!parsed.remember_me);
    }

    #[tokio::test]
    async fn default_login_expires_in_the_configured_ttl() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP default_login_expires_in_the_configured_ttl: no DATABASE_URL");
            return;
        };
        let ttl_hours = configured_ttl_hours();
        assert_eq!(
            ttl_hours, 24,
            "S3: the production default session must stay at 24h"
        );
        let (email, password, user_id) = seed_login_user(&pool, "ttl-default").await;
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };

        let before = Utc::now();
        let (headers, Json(body)) = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds");
        let after = Utc::now();

        let expected = Duration::hours(ttl_hours as i64);
        let expires_at = body.expires_at.expect("login response must carry expires_at");
        assert!(
            expires_at >= before + expected && expires_at <= after + expected,
            "an unchecked Recordarme must use the {ttl_hours}h configured TTL, got {expires_at}"
        );

        // The observable rule is the stored session's validity, not just the
        // echoed timestamp: the row the token authenticates against must carry
        // the same expiry.
        let stored: chrono::DateTime<Utc> =
            sqlx::query_scalar("SELECT expires_at FROM sessions WHERE token_hash = $1")
                .bind(crate::auth::tokens::hash_token(&cookie_token(&set_cookie(
                    &headers,
                ))))
                .fetch_one(&pool)
                .await
                .expect("read the session row");
        // Postgres stores microseconds, so the echoed timestamp may differ
        // from the row by sub-microsecond precision only.
        let delta = stored - expires_at;
        assert!(
            delta < Duration::microseconds(1) && delta > Duration::microseconds(-1),
            "the stored session expiry must match the response, delta {delta}"
        );

        cleanup_user(&pool, user_id).await;
        assert_user_fully_deleted(&pool, user_id).await;
    }

    #[tokio::test]
    async fn remember_me_login_expires_in_72_hours() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP remember_me_login_expires_in_72_hours: no DATABASE_URL");
            return;
        };
        assert_eq!(
            REMEMBER_ME_TTL_HOURS, 72,
            "S5: Recordarme must extend the session to exactly 3 days"
        );
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "ttl-remember").await;
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        // The state still carries the short default: remembering must override
        // it, not inherit it.
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };

        let before = Utc::now();
        let (headers, Json(body)) = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: true,
            }),
        )
        .await
        .expect("login succeeds");
        let after = Utc::now();

        let expected = Duration::hours(REMEMBER_ME_TTL_HOURS);
        let expires_at = body.expires_at.expect("login response must carry expires_at");
        assert!(
            expires_at >= before + expected && expires_at <= after + expected,
            "a checked Recordarme must use the {REMEMBER_ME_TTL_HOURS}h TTL, got {expires_at}"
        );

        let stored: chrono::DateTime<Utc> =
            sqlx::query_scalar("SELECT expires_at FROM sessions WHERE token_hash = $1")
                .bind(crate::auth::tokens::hash_token(&cookie_token(&set_cookie(
                    &headers,
                ))))
                .fetch_one(&pool)
                .await
                .expect("read the session row");
        // Postgres stores microseconds, so the echoed timestamp may differ
        // from the row by sub-microsecond precision only.
        let delta = stored - expires_at;
        assert!(
            delta < Duration::microseconds(1) && delta > Duration::microseconds(-1),
            "the stored session expiry must match the response, delta {delta}"
        );

        cleanup_user(&pool, user_id).await;
        assert_user_fully_deleted(&pool, user_id).await;
    }

    #[tokio::test]
    async fn peers_get_independent_buckets_and_rotating_xff_never_creates_one() {
        // Two peers, an empty trusted set: each bucket is keyed by the peer
        // socket address, and a rotating XFF header can never mint a new one.
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, ip("198.51.100.1"), 10);
        let state = test_state(limiter);

        let res = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("198.51.100.1"))),
            xff("203.0.113.200"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "a blocked peer must stay blocked regardless of XFF: {res:?}"
        );

        // Peer B shares one of A's XFF values and is unaffected.
        let res = login_handler(State(state), PeerAddr(Some(peer("198.51.100.2"))), xff("203.0.113.0"), Json(login_body())).await;
        assert!(
            matches!(res, Err(AppError::Internal)),
            "a different peer must have an independent bucket: {res:?}"
        );
    }

    #[tokio::test]
    async fn untrusted_peer_ignores_a_blocked_xff_key() {
        // Pre-block the XFF-derived key: an untrusted peer must not be gated
        // by it (the header cannot influence the bucket at all).
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, ip("203.0.113.9"), 10);
        let state = test_state(limiter);
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            xff("203.0.113.9"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::Internal)),
            "an untrusted peer must not be gated by the XFF key: {res:?}"
        );
    }

    #[tokio::test]
    async fn trusted_peer_uses_right_most_untrusted_xff_element() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(trusted(&[
            "198.51.100.4",
        ])));
        // Block the right-most element; the spoofable left one stays unblocked.
        block_ip(&limiter, ip("10.0.0.1"), 10);
        let state = test_state(limiter);

        let res = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("198.51.100.4"))),
            xff("203.0.113.9, 10.0.0.1"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "a trusted peer must be keyed by the right-most element: {res:?}"
        );

        // Changing only the left (client-controlled) element never buys a new
        // bucket; the peer address is not the key either.
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            xff("203.0.113.99, 10.0.0.2"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::Internal)),
            "the key must be the right-most element, not XFF[0] or the peer: {res:?}"
        );
    }

    #[tokio::test]
    async fn trusted_peer_with_malformed_xff_falls_back_to_peer() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(trusted(&[
            "198.51.100.4",
        ])));
        block_ip(&limiter, ip("198.51.100.4"), 10);
        let state = test_state(limiter);
        for value in ["not-an-ip", "203.0.113.9, garbage"] {
            let res = login_handler(
                State(state.clone()),
                PeerAddr(Some(peer("198.51.100.4"))),
                xff(value),
                Json(login_body()),
            )
            .await;
            assert!(
                matches!(res, Err(AppError::RateLimited(_))),
                "malformed XFF {value:?} must fall back to the peer key: {res:?}"
            );
        }
    }

    #[tokio::test]
    async fn absent_connect_info_uses_local_fallback_without_panicking() {
        // `oneshot`-style request: no ConnectInfo extension, so the handler
        // must use the fixed local default (never the spoofed header) and
        // must not panic.
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, LOCAL_PEER_FALLBACK, 10);
        let state = test_state(limiter);
        let res = login_handler(
            State(state),
            PeerAddr(None),
            xff("203.0.113.9"),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "absent connect-info must key the fixed local default: {res:?}"
        );
    }

    #[tokio::test]
    async fn validation_short_circuit_does_not_consult_the_limiter() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter.clone());
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: "   ".into(),
                password: "x".into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(matches!(res, Err(AppError::Validation(_))));
        assert_eq!(limiter.count_ip(ip("198.51.100.4")), 0);
        assert_eq!(limiter.count_account(""), 0);
    }

    // -- S4 (round 3): the guard survives the blocking-verification await --

    /// An attempt refused by the process-wide verification cap never reaches
    /// Argon2 or the DB: moving verification to a blocking thread must not add
    /// a path around the admission gate that bounds total Argon2 work.
    #[tokio::test]
    async fn verification_cap_refusal_skips_argon2_and_the_db() {
        use crate::auth::password::{reset_verify_count, verify_count};
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter.clone());
        let mut held = Vec::new();
        for index in 0..LoginRateLimiter::max_concurrent_logins() {
            held.push(
                limiter
                    .try_admit_login(ip("203.0.113.200"), &format!("filler-{index}@example.com"))
                    .expect("the cap must admit its own budget"),
            );
        }

        reset_verify_count();
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.4"))),
            HeaderMap::new(),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(_))),
            "a saturated verification cap must answer 429 before any work: {res:?}"
        );
        assert_eq!(verify_count(), 0, "a refused attempt must never verify");
        drop(held);
    }

    /// The admission guard must be released when the handler leaves through an
    /// error path *after* its awaits (here the pool is unreachable), otherwise
    /// a failed request would permanently consume the account's single slot
    /// and the process-wide cap.
    #[tokio::test]
    async fn db_failure_releases_the_admission_slot() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter.clone());
        let res = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(login_body()),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::Internal)),
            "an unreachable pool must stay a 500: {res:?}"
        );
        assert_eq!(
            limiter.in_flight(),
            0,
            "the process-wide slot must be released on the DB-error path"
        );
        assert_eq!(
            limiter.account_in_flight("user@example.com"),
            0,
            "the account slot must be released on the DB-error path"
        );
    }

    /// Test guard for the password gate: disarms the gate on drop, so a
    /// panicking test cannot leave a blocking verification parked forever.
    struct ParkedVerification;

    impl ParkedVerification {
        fn arm(password: &str) -> Self {
            crate::auth::password::verification_gate::arm(password);
            Self
        }
    }

    impl Drop for ParkedVerification {
        fn drop(&mut self) {
            crate::auth::password::verification_gate::disarm();
        }
    }

    /// S4 corrective: admission must follow the blocking Argon2 work, not the
    /// future that awaits it. A cancelled/timed-out login drops only the
    /// awaiting future; the blocking task keeps running, so the slot and the
    /// process-wide counter must stay reserved until that task finishes.
    ///
    /// RED against the pre-corrective guard placement: dropping the future
    /// released both slots immediately (the assertions below observed 0
    /// in-flight while Argon2 was still parked), which is exactly how repeated
    /// cancellations could exceed `MAX_CONCURRENT_LOGINS`.
    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_attempt_keeps_capacity_until_the_blocking_verification_finishes() {
        use crate::auth::password::{hash_password, verification_gate};

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let account = "cancelled@example.com";
        let ip_addr = ip("203.0.113.77");
        let stored_password = format!("stored-{}", uuid::Uuid::new_v4());
        let attempted_password = format!("wrong-{}", uuid::Uuid::new_v4());
        let hash = hash_password(&stored_password).expect("hash");
        let _gate = ParkedVerification::arm(&attempted_password);

        let admission = limiter
            .try_admit_login_owned(ip_addr, account)
            .expect("the first attempt must be admitted");
        assert_eq!(limiter.in_flight(), 1);
        assert_eq!(limiter.account_in_flight(account), 1);

        let mut verification = Box::pin(verify_credentials(
            &attempted_password,
            Some((&hash, true)),
            admission,
        ));
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        assert!(
            matches!(
                std::future::Future::poll(verification.as_mut(), &mut context),
                std::task::Poll::Pending
            ),
            "the first poll must start the blocking verification and stay pending"
        );
        verification_gate::wait_until_entered();

        // The cancellation a request timeout produces: only the awaiting
        // future is dropped, the blocking Argon2 task keeps running.
        drop(verification);

        assert_eq!(
            limiter.in_flight(),
            1,
            "dropping the awaiting future must not release the process-wide slot while Argon2 still runs"
        );
        assert_eq!(
            limiter.account_in_flight(account),
            1,
            "the per-account slot must follow the blocking work, not the future"
        );
        assert!(
            limiter.try_admit_login_owned(ip_addr, account).is_err(),
            "a second attempt for the same account must stay refused while the first still verifies"
        );

        // The process-wide cap must still count the parked verification: fill
        // the remaining budget and prove the next distinct account is refused
        // with `Load` instead of starting a fifth Argon2.
        let mut fillers = Vec::new();
        for index in 0..(LoginRateLimiter::max_concurrent_logins() - 1) {
            fillers.push(
                limiter
                    .try_admit_login_owned(ip_addr, &format!("filler-{index}@example.com"))
                    .expect("the remaining global budget must be available"),
            );
        }
        assert_eq!(
            limiter.in_flight(),
            LoginRateLimiter::max_concurrent_logins(),
            "the cancelled-but-running verification must consume one global slot"
        );
        let overflow = limiter
            .try_admit_login_owned(ip_addr, "overflow@example.com")
            .err()
            .expect("the process-wide cap must still refuse a fifth verification");
        assert_eq!(overflow.scope, ThrottleScope::Load);
        drop(fillers);

        verification_gate::release();
        for _ in 0..200 {
            if limiter.in_flight() == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        assert_eq!(
            limiter.in_flight(),
            0,
            "the completed blocking task must release the process-wide slot"
        );
        assert_eq!(limiter.account_in_flight(account), 0);
        assert_eq!(
            limiter.count_account(account),
            1,
            "a verification that finished after the future was cancelled must charge exactly one failure"
        );
        assert_eq!(limiter.count_ip(ip_addr), 1);
    }

    /// A normal (non-cancelled) attempt still resolves exactly once: one
    /// failure on a rejected password, a cleared account bucket on success,
    /// and no leaked slot on either path.
    #[tokio::test]
    async fn admitted_verification_resolves_exactly_once_without_leaking_the_slot() {
        use crate::auth::password::hash_password;

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let account = "resolved@example.com";
        let ip_addr = ip("203.0.113.78");
        let hash = hash_password("right-password").expect("hash");

        let admission = limiter
            .try_admit_login_owned(ip_addr, account)
            .expect("first admission");
        assert!(
            !verify_credentials("wrong-password", Some((&hash, true)), admission).await,
            "a wrong password must not authenticate"
        );
        assert_eq!(limiter.in_flight(), 0, "no slot may leak after a failure");
        assert_eq!(limiter.count_account(account), 1, "one failure must be charged");
        assert_eq!(limiter.count_ip(ip_addr), 1);

        let admission = limiter
            .try_admit_login_owned(ip_addr, account)
            .expect("a single failure must not lock the account");
        assert!(
            verify_credentials("right-password", Some((&hash, true)), admission).await,
            "the correct password must authenticate"
        );
        assert_eq!(limiter.in_flight(), 0, "no slot may leak after a success");
        assert_eq!(
            limiter.count_account(account),
            0,
            "a success clears exactly the account bucket"
        );
        assert_eq!(limiter.count_ip(ip_addr), 1, "the IP bucket is untouched by success");
    }

    /// S4: the per-account slot must stay held across the blocking
    /// verification, so a second attempt for the same identity cannot start a
    /// second Argon2 while the first is still running — and it must be
    /// released when the handler returns (exactly one verification for the
    /// whole interleaving).
    #[tokio::test(flavor = "current_thread")]
    async fn login_holds_the_account_slot_across_the_blocking_verification() {
        use crate::auth::password::{reset_verify_count, verify_count};
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP login_holds_the_account_slot_across_the_blocking_verification: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "slot-held").await;
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter.clone(),
        };
        let account = LoginRateLimiter::normalize_account(&email);

        reset_verify_count();
        let first_body = LoginRequest {
            email: email.clone(),
            password: password.clone(),
            remember_me: false,
        };
        let first_state = state.clone();
        let first = tokio::spawn(async move {
            login_handler(
                State(first_state),
                PeerAddr(None),
                HeaderMap::new(),
                Json(first_body),
            )
            .await
        });
        // Let the first attempt reach its first await: the admission is taken
        // before any DB or Argon2 work, so the slot is occupied from here on.
        tokio::task::yield_now().await;
        assert_eq!(
            limiter.account_in_flight(&account),
            1,
            "the first attempt must hold the account slot across its awaits"
        );

        let second = login_handler(
            State(state.clone()),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await;
        assert!(
            matches!(second, Err(AppError::RateLimited(_))),
            "a parallel attempt for the same account must be refused while the first verifies: {second:?}"
        );
        assert_eq!(
            verify_count(),
            0,
            "the refused attempt must not have verified anything yet"
        );

        assert!(
            first.await.expect("the first attempt joins").is_ok(),
            "the admitted attempt must still log in"
        );
        assert_eq!(
            verify_count(),
            1,
            "exactly one verification for the admitted attempt"
        );
        assert_eq!(
            limiter.in_flight(),
            0,
            "the process-wide slot must be released when the handler returns"
        );
        assert_eq!(
            limiter.account_in_flight(&account),
            0,
            "the account slot must be released when the handler returns"
        );
        cleanup_user(&pool, user_id).await;
    }

    // -- A3: exactly one Argon2 verification on every valid login path --

    #[tokio::test]
    async fn verify_credentials_always_runs_exactly_one_argon2_verify() {
        use crate::auth::password::{hash_password, reset_verify_count, verify_count};
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let hash = hash_password("secret").expect("hash");

        reset_verify_count();
        assert!(!verify_credentials("secret", None, admit(&limiter, "unknown@example.com")).await);
        assert_eq!(verify_count(), 1, "unknown user must verify against the dummy hash");

        assert!(
            !verify_credentials(
                "secret",
                Some((&hash, false)),
                admit(&limiter, "inactive@example.com"),
            )
            .await
        );
        assert_eq!(verify_count(), 2, "inactive user must still verify");

        assert!(
            !verify_credentials(
                "wrong",
                Some((&hash, true)),
                admit(&limiter, "wrong@example.com"),
            )
            .await
        );
        assert_eq!(verify_count(), 3, "wrong password must verify once");

        assert!(
            verify_credentials(
                "secret",
                Some((&hash, true)),
                admit(&limiter, "correct@example.com"),
            )
            .await
        );
        assert_eq!(verify_count(), 4, "correct password must verify once");
    }

    #[tokio::test]
    async fn verify_credentials_never_authenticates_a_missing_or_inactive_row() {
        use crate::auth::password::hash_password;
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let hash = hash_password("secret").expect("hash");
        assert!(!verify_credentials("secret", None, admit(&limiter, "unknown@example.com")).await);
        assert!(
            !verify_credentials(
                "secret",
                Some((&hash, false)),
                admit(&limiter, "inactive@example.com"),
            )
            .await
        );
        assert!(
            verify_credentials(
                "secret",
                Some((&hash, true)),
                admit(&limiter, "active@example.com"),
            )
            .await
        );
    }

    #[tokio::test]
    async fn missing_or_oversized_input_is_422_before_argon2() {
        use crate::auth::password::{reset_verify_count, verify_count};
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter);
        let cases = [
            LoginRequest {
                email: "".into(),
                password: "x".into(),
                remember_me: false,
            },
            LoginRequest {
                email: "user@example.com".into(),
                password: "".into(),
                remember_me: false,
            },
            LoginRequest {
                email: format!("{}@example.com", "a".repeat(320)),
                password: "x".into(),
                remember_me: false,
            },
            LoginRequest {
                email: "user@example.com".into(),
                password: "p".repeat(1025),
                remember_me: false,
            },
        ];
        for body in cases {
            reset_verify_count();
            let res = login_handler(
                State(state.clone()),
                PeerAddr(Some(peer("198.51.100.4"))),
                HeaderMap::new(),
                Json(body),
            )
            .await;
            assert!(
                matches!(res, Err(AppError::Validation(_))),
                "missing/oversized input must be 422: {res:?}"
            );
            assert_eq!(verify_count(), 0, "the 422 path must short-circuit before Argon2");
        }
    }

    async fn auth_error_parts(err: AppError) -> (axum::http::StatusCode, String) {
        use axum::response::IntoResponse;
        let res = err.into_response();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .expect("read error body");
        (
            status,
            String::from_utf8(bytes.to_vec()).expect("error body is UTF-8 JSON"),
        )
    }

    #[tokio::test]
    async fn unknown_inactive_and_wrong_password_share_one_verify_and_one_generic_401() {
        use crate::auth::password::{hash_password, reset_verify_count, verify_count};
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP unknown_inactive_and_wrong_password_share_one_verify_and_one_generic_401: no DATABASE_URL"
            );
            return;
        };
        let active_email = format!("login-active-{}@example.com", uuid::Uuid::new_v4());
        let inactive_email = format!("login-inactive-{}@example.com", uuid::Uuid::new_v4());
        let unknown_email = format!("login-missing-{}@example.com", uuid::Uuid::new_v4());
        let password = "correct horse battery staple";
        let hash = hash_password(password).expect("hash password");
        let active_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&active_email)
        .bind(&hash)
        .bind("login active test")
        .fetch_one(&pool)
        .await
        .expect("seed active user");
        let inactive_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name, is_active) VALUES ($1,$2,$3,false) RETURNING id",
        )
        .bind(&inactive_email)
        .bind(&hash)
        .bind("login inactive test")
        .fetch_one(&pool)
        .await
        .expect("seed inactive user");

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        };
        let attempt = |email: String, password: String| {
            login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginRequest {
                    email,
                    password,
                    remember_me: false,
                }),
            )
        };

        reset_verify_count();
        let unknown_err = attempt(unknown_email.clone(), "whatever".into())
            .await
            .expect_err("unknown email must fail");
        assert_eq!(verify_count(), 1, "unknown email must run one dummy verify");

        reset_verify_count();
        let inactive_err = attempt(inactive_email.clone(), password.into())
            .await
            .expect_err("inactive user must fail");
        assert_eq!(verify_count(), 1, "inactive user must run one verify");

        reset_verify_count();
        let wrong_err = attempt(active_email.clone(), "wrong-password".into())
            .await
            .expect_err("wrong password must fail");
        assert_eq!(verify_count(), 1, "wrong password must run one verify");

        let unknown = auth_error_parts(unknown_err).await;
        let inactive = auth_error_parts(inactive_err).await;
        let wrong = auth_error_parts(wrong_err).await;
        assert_eq!(unknown.0, axum::http::StatusCode::UNAUTHORIZED);
        assert_eq!(inactive, unknown, "inactive must be byte-identical to unknown");
        assert_eq!(wrong, unknown, "wrong password must be byte-identical to unknown");

        cleanup_user(&pool, active_id).await;
        cleanup_user(&pool, inactive_id).await;
    }

    // -- A7: the one-shot session cookie must not be cached --

    #[tokio::test]
    async fn login_response_sets_cache_control_no_store() {
        use axum::http::header::CACHE_CONTROL;
        use axum::response::IntoResponse;
        let Some(pool) = test_pool() else {
            eprintln!("SKIP login_response_sets_cache_control_no_store: no DATABASE_URL");
            return;
        };
        let email = format!("login-no-store-{}@example.com", uuid::Uuid::new_v4());
        let password = "correct horse battery staple";
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(crate::auth::password::hash_password(password).expect("hash password"))
        .bind("login no-store test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        };
        let res = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password: password.into(),
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds")
        .into_response();
        assert_eq!(res.status(), axum::http::StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
            "the login response carries a fresh session token and must not be cached"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn correct_login_runs_exactly_one_verify() {
        use crate::auth::password::{hash_password, reset_verify_count, verify_count};
        let Some(pool) = test_pool() else {
            eprintln!("SKIP correct_login_runs_exactly_one_verify: no DATABASE_URL");
            return;
        };
        let email = format!("login-verify-{}@example.com", uuid::Uuid::new_v4());
        let password = "correct horse battery staple";
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(hash_password(password).expect("hash password"))
        .bind("login verify test")
        .fetch_one(&pool)
        .await
        .expect("seed user");

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        };
        reset_verify_count();
        let res = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(res.is_ok(), "correct login must succeed: {res:?}");
        assert_eq!(verify_count(), 1, "correct login must run exactly one verify");
        cleanup_user(&pool, user_id).await;
    }

    // -- DB-backed: failure-only accounting through the handler --

    #[tokio::test]
    async fn successful_login_clears_the_account_bucket_and_consumes_no_quota() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP successful_login_clears_the_account_bucket_and_consumes_no_quota: no DATABASE_URL"
            );
            return;
        };
        let email = format!("login-limiter-{}@example.com", uuid::Uuid::new_v4());
        let password = "correct horse battery staple";
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(crate::auth::password::hash_password(password).expect("hash password"))
        .bind("login limiter test")
        .fetch_one(&pool)
        .await
        .expect("seed user");

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let ip_addr = ip("198.51.100.7");
        for _ in 0..3 {
            limiter.record_failure(ip_addr, &email);
        }
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter.clone(),
        };
        let body = LoginRequest {
            email: email.clone(),
            password: password.into(),
            remember_me: false,
        };

        for attempt in 0..2 {
            let res = login_handler(
                State(state.clone()),
                PeerAddr(Some(peer("198.51.100.7"))),
                HeaderMap::new(),
                Json(body.clone()),
            )
            .await;
            assert!(res.is_ok(), "attempt {attempt} must succeed: {res:?}");
        }
        assert_eq!(
            limiter.count_account(&email),
            0,
            "a successful login must clear the account bucket"
        );
        assert_eq!(
            limiter.count_ip(ip_addr),
            3,
            "a successful login must not consume the IP budget"
        );
        cleanup_user(&pool, user_id).await;
    }

    // -- S5 (D3) RED: the session travels in an httpOnly cookie --

    /// Serializes tests that read or mutate `COOKIE_SECURE`.
    fn cookie_env_lock() -> std::sync::MutexGuard<'static, ()> {
        crate::config::cookie_env_test_lock()
    }

    /// Sets `COOKIE_SECURE` for the duration of a test and restores the
    /// previous value on drop (never leaks the flag into other tests).
    use crate::config::CookieSecureEnv;

    fn set_cookie(headers: &HeaderMap) -> String {
        headers
            .get(axum::http::header::SET_COOKIE)
            .expect("the login response must set the session cookie")
            .to_str()
            .expect("a Set-Cookie value is ASCII")
            .to_string()
    }

    /// Extracts the session token from a `Set-Cookie` value without naming the
    /// cookie: the emitted name follows `COOKIE_SECURE` (`__Host-pd_session` by
    /// default, `pd_session` under the LAN opt-out) and other tests flip that
    /// flag under `cookie_env_lock()`, which they cannot hold on behalf of every
    /// reader. Parsing by name would therefore flake when the suite runs in
    /// parallel; the name assertions belong to the tests that do hold the lock.
    fn cookie_token(cookie: &str) -> String {
        cookie
            .split_once('=')
            .map(|(_, rest)| rest.split(';').next().unwrap_or_default())
            .filter(|value| !value.is_empty())
            .expect("the session cookie must carry a value")
            .to_string()
    }

    #[test]
    fn cookie_token_reads_the_value_under_either_cookie_name() {
        // The emitted name follows `COOKIE_SECURE`, which other tests flip
        // while the suite runs in parallel, so the helper must not depend on
        // which name the current environment selects.
        for (name, token) in [
            (middleware::SESSION_COOKIE_NAME, "secure-token"),
            (middleware::LAN_SESSION_COOKIE_NAME, "lan-token"),
        ] {
            let cookie = format!("{name}={token}; HttpOnly; SameSite=Strict; Path=/");
            assert_eq!(cookie_token(&cookie), token);
        }
    }

    fn login_state(pool: &sqlx::PgPool, ttl_hours: u64) -> AppState {
        AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new())),
        }
    }

    #[tokio::test]
    async fn login_sets_the_http_only_same_site_strict_session_cookie() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP login_sets_the_http_only_same_site_strict_session_cookie: no DATABASE_URL"
            );
            return;
        };
        // The default flag is what this test pins; the env-flipping test below
        // takes the same lock, so the two can never interleave.
        let _guard = cookie_env_lock();
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "cookie-default").await;
        let (headers, Json(body)) = login_handler(
            State(login_state(&pool, ttl_hours)),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds");

        let cookie = set_cookie(&headers);
        assert!(
            cookie.starts_with("__Host-pd_session="),
            "the session cookie must use the __Host- name: {cookie}"
        );
        assert!(
            !cookie_token(&cookie).is_empty(),
            "the cookie must carry the session token: {cookie}"
        );
        for attribute in [
            "; HttpOnly",
            "; SameSite=Strict",
            "; Path=/",
            "; Secure",
        ] {
            assert!(
                cookie.contains(attribute),
                "the session cookie must keep {attribute}: {cookie}"
            );
        }
        assert!(
            cookie.contains(&format!("; Max-Age={}", ttl_hours * 3600)),
            "Max-Age must match the {}h session TTL: {cookie}",
            ttl_hours
        );
        assert!(
            !cookie.to_ascii_lowercase().contains("domain"),
            "the __Host- prefix forbids a Domain attribute: {cookie}"
        );

        // L4 contract change: the token leaves the JSON body, expires_at stays.
        let json = serde_json::to_value(&body).expect("LoginResponse serializes");
        assert!(
            json.get("token").is_none(),
            "the login body must not carry the session token: {json}"
        );
        assert!(
            json.get("expires_at").is_some(),
            "the login body must keep expires_at: {json}"
        );

        cleanup_user(&pool, user_id).await;
        assert_user_fully_deleted(&pool, user_id).await;
    }

    #[tokio::test]
    async fn sessions_without_idle_override_live_to_absolute_expiry_and_explicit_idle_is_enforced() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP sessions_without_idle_override_live_to_absolute_expiry_and_explicit_idle_is_enforced: no DATABASE_URL");
            return;
        };
        let _guard = crate::config::session_idle_env_test_lock();
        struct IdleEnvGuard(Option<String>);
        impl Drop for IdleEnvGuard {
            fn drop(&mut self) {
                match &self.0 {
                    Some(value) => std::env::set_var("SESSION_IDLE_MINUTES", value),
                    None => std::env::remove_var("SESSION_IDLE_MINUTES"),
                }
            }
        }
        let _idle_env = IdleEnvGuard(std::env::var("SESSION_IDLE_MINUTES").ok());
        std::env::remove_var("SESSION_IDLE_MINUTES");

        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "idle-timeout").await;
        let (headers, _) = login_handler(
            State(login_state(&pool, ttl_hours)),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds");
        let token = cookie_token(&set_cookie(&headers));
        let hash = crate::auth::tokens::hash_token(&token);

        // Default behaviour: last_seen_at is informational, so an inactive
        // session still resolves until its absolute expires_at (24h).
        sqlx::query(
            "UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE token_hash = $1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("age session");
        assert_eq!(
            crate::auth::middleware::resolve_session_token_user_id(&pool, &token)
                .await
                .expect("2-hour idle ordinary session must resolve without idle override"),
            user_id
        );

        // Absolute expiry remains mandatory: an expired session is rejected.
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE token_hash = $1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("expire session");
        assert!(
            matches!(
                crate::auth::middleware::resolve_session_token_user_id(&pool, &token).await,
                Err(AppError::Auth)
            ),
            "an absolutely expired session must still be rejected with 401"
        );

        // Remember-me lasts 72h and also ignores idle when the env is unset.
        let (headers, _) = login_handler(
            State(login_state(&pool, ttl_hours)),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: true,
            }),
        )
        .await
        .expect("remember login succeeds");
        let token = cookie_token(&set_cookie(&headers));
        let hash = crate::auth::tokens::hash_token(&token);
        sqlx::query(
            "UPDATE sessions SET last_seen_at = now() - interval '48 hours' WHERE token_hash = $1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("age remember session");
        assert_eq!(
            crate::auth::middleware::resolve_session_token_user_id(&pool, &token)
                .await
                .expect("remember-me session must last 72h without idle override"),
            user_id
        );

        // Explicit opt-in idle timeout is still enforced and still touches on
        // activity inside the window.
        std::env::set_var("SESSION_IDLE_MINUTES", "5");
        sqlx::query(
            "UPDATE sessions SET last_seen_at = now() - interval '6 minutes' WHERE token_hash = $1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("age idle session");
        let rejected =
            crate::auth::middleware::resolve_session_token_user_id(&pool, &token).await;
        assert!(
            matches!(rejected, Err(AppError::Auth)),
            "an explicitly configured idle timeout must reject idle sessions, got {rejected:?}"
        );
        sqlx::query(
            "UPDATE sessions SET last_seen_at = now() - interval '1 minute' WHERE token_hash = $1",
        )
        .bind(&hash)
        .execute(&pool)
        .await
        .expect("age session within window");
        assert_eq!(
            crate::auth::middleware::resolve_session_token_user_id(&pool, &token)
                .await
                .expect("active session must resolve inside configured idle window"),
            user_id
        );
        let refreshed: chrono::DateTime<Utc> =
            sqlx::query_scalar("SELECT last_seen_at FROM sessions WHERE token_hash = $1")
                .bind(&hash)
                .fetch_one(&pool)
                .await
                .expect("read last_seen_at");
        assert!(
            Utc::now() - refreshed < Duration::seconds(5),
            "activity must refresh last_seen_at, got {refreshed}"
        );

        cleanup_user(&pool, user_id).await;
        assert_user_fully_deleted(&pool, user_id).await;
    }

    #[tokio::test]
    async fn remember_me_login_cookie_lasts_72_hours() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP remember_me_login_cookie_lasts_72_hours: no DATABASE_URL");
            return;
        };
        let _guard = cookie_env_lock();
        let (email, password, user_id) = seed_login_user(&pool, "cookie-remember").await;
        let (headers, _) = login_handler(
            State(login_state(&pool, configured_ttl_hours())),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: true,
            }),
        )
        .await
        .expect("login succeeds");
        let cookie = set_cookie(&headers);
        assert!(
            cookie.contains(&format!("; Max-Age={}", REMEMBER_ME_TTL_HOURS * 3600)),
            "a checked Recordarme must keep the cookie for {}h: {cookie}",
            REMEMBER_ME_TTL_HOURS
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn cookie_secure_env_marks_the_session_cookie_secure() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP cookie_secure_env_marks_the_session_cookie_secure: no DATABASE_URL");
            return;
        };
        let _guard = cookie_env_lock();
        let _env = CookieSecureEnv::set(Some("true"));
        let (email, password, user_id) = seed_login_user(&pool, "cookie-secure").await;
        let (headers, _) = login_handler(
            State(login_state(&pool, 24)),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds");
        let cookie = set_cookie(&headers);
        assert!(
            cookie.contains("; Secure"),
            "COOKIE_SECURE=true must mark the cookie Secure: {cookie}"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    // The cookie mode is process-wide, so the env lock must span the handler
    // call; these tests run on their own single-threaded runtime, where holding
    // a std guard across an await cannot deadlock the worker.
    #[allow(clippy::await_holding_lock)]
    async fn cookie_secure_opt_out_keeps_the_lan_cookie_storable() {
        // The opt-out exists so plain-HTTP LAN development keeps working. A
        // `__Host-` cookie without `Secure` is rejected by browsers, so this
        // mode must fall back to the unprefixed name instead of shipping one
        // the browser would silently drop.
        let Some(pool) = test_pool() else {
            eprintln!("SKIP cookie_secure_opt_out_keeps_the_lan_cookie_storable: no DATABASE_URL");
            return;
        };
        let _guard = cookie_env_lock();
        let _env = CookieSecureEnv::set(Some("false"));
        let (email, password, user_id) = seed_login_user(&pool, "cookie-lan").await;
        let (headers, _) = login_handler(
            State(login_state(&pool, 24)),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login succeeds");
        let cookie = set_cookie(&headers);
        assert!(
            cookie.starts_with("pd_session="),
            "the LAN opt-out must use the unprefixed name: {cookie}"
        );
        assert!(
            !cookie.contains("__Host-"),
            "a __Host- cookie without Secure would be discarded by the browser: {cookie}"
        );
        assert!(
            !cookie.contains("; Secure"),
            "COOKIE_SECURE=false must not mark the cookie Secure: {cookie}"
        );
        for attribute in ["; HttpOnly", "; SameSite=Strict", "; Path=/"] {
            assert!(
                cookie.contains(attribute),
                "the LAN cookie must keep {attribute}: {cookie}"
            );
        }
        assert!(
            !cookie.to_ascii_lowercase().contains("domain"),
            "neither cookie mode may carry a Domain attribute: {cookie}"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn failed_login_records_one_failure_in_both_buckets() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP failed_login_records_one_failure_in_both_buckets: no DATABASE_URL");
            return;
        };
        let email = format!("login-fail-{}@example.com", uuid::Uuid::new_v4());
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(
            crate::auth::password::hash_password("right-password").expect("hash password"),
        )
        .bind("login failure test")
        .fetch_one(&pool)
        .await
        .expect("seed user");

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter.clone(),
        };
        let ip_addr = ip("198.51.100.8");

        let res = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("198.51.100.8"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password: "wrong-password".into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(matches!(res, Err(AppError::Auth)));

        let unknown = format!("missing-{}@example.com", uuid::Uuid::new_v4());
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.8"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: unknown.clone(),
                password: "whatever".into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(matches!(res, Err(AppError::Auth)));

        assert_eq!(limiter.count_account(&email), 1);
        assert_eq!(limiter.count_account(&unknown), 1);
        assert_eq!(limiter.count_ip(ip_addr), 2);
        cleanup_user(&pool, user_id).await;
    }

    // -- S2 (L4) RED: the account budget must gate BEFORE verification --

    /// Pre-change the account budget was consulted only after a failed Argon2
    /// verification (audit F-12), so a paced account still reached the database
    /// and burned one verification per request. `test_state` uses a lazy pool,
    /// so reaching the DB answers 500: a paced account must instead get 429
    /// before any DB or Argon2 work.
    #[tokio::test]
    async fn paced_account_is_throttled_before_the_database_is_touched() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter.clone());
        for i in 0..5u8 {
            limiter.record_failure(ip(&format!("10.9.0.{i}")), "Paced@Example.com");
        }

        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.90"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: "paced@example.com".into(),
                password: "whatever".into(),
                remember_me: false,
            }),
        )
        .await;

        assert!(
            matches!(res, Err(AppError::RateLimited(secs)) if secs >= 1),
            "a paced account must be refused before any DB/Argon2 work, got {res:?}"
        );
    }

    /// The same rule for an account that does not exist. Pacing is keyed on the
    /// submitted identity, never on the row, so the refusal cannot tell an
    /// attacker whether the account is real (unknown/inactive parity).
    #[tokio::test]
    async fn paced_unknown_account_is_throttled_before_the_database_is_touched() {
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = test_state(limiter.clone());
        for i in 0..5u8 {
            limiter.record_failure(ip(&format!("10.9.1.{i}")), "ghost-never-seeded@example.com");
        }

        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.91"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: "ghost-never-seeded@example.com".into(),
                password: "whatever".into(),
                remember_me: false,
            }),
        )
        .await;

        assert!(
            matches!(res, Err(AppError::RateLimited(secs)) if secs >= 1),
            "an unknown account must be paced exactly like a known one, got {res:?}"
        );
    }

    // -- S1/S3: device metadata and structured security events --

    #[test]
    fn session_insert_persists_the_device_metadata() {
        assert!(
            INSERT_SESSION_SQL.contains("user_agent"),
            "S1: the login insert must persist the sanitized device/browser, got: {INSERT_SESSION_SQL}"
        );
        assert!(INSERT_SESSION_SQL.contains("ip_address"));
        assert!(
            INSERT_SESSION_SQL.contains("$5"),
            "the sanitized user agent must be bound, got: {INSERT_SESSION_SQL}"
        );
        assert!(
            INSERT_SESSION_SQL.contains("RETURNING id"),
            "the audit event needs the session id, got: {INSERT_SESSION_SQL}"
        );
    }

    fn user_agent_headers(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(axum::http::header::USER_AGENT, value.parse().unwrap());
        headers
    }

    fn bearer_headers(raw: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {raw}").parse().unwrap(),
        );
        headers
    }

    /// S1 end to end: the login row carries a bounded, sanitized device string
    /// and the sessions screen returns exactly what was stored.
    #[tokio::test]
    async fn login_stores_bounded_device_metadata_and_lists_it_back() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP login_stores_bounded_device_metadata_and_lists_it_back: no DATABASE_URL");
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "device").await;
        let long_agent = format!("Mozilla/5.0 (X11; Linux x86_64) {}", "x".repeat(4096));
        security_events::clear_events();

        let (response_headers, _) = login_handler(
            State(login_state(&pool, ttl_hours)),
            PeerAddr(Some(peer("198.51.100.44"))),
            user_agent_headers(&long_agent),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login must succeed");
        let raw = cookie_token(&set_cookie(&response_headers));
        let hash = crate::auth::tokens::hash_token(&raw);
        let (stored_agent, stored_ip): (Option<String>, Option<String>) = sqlx::query_as(
            "SELECT user_agent, host(ip_address) FROM sessions WHERE token_hash = $1",
        )
        .bind(&hash)
        .fetch_one(&pool)
        .await
        .expect("read the stored session metadata");

        let stored_agent = stored_agent.expect("S1: the session must persist the device/browser");
        assert!(
            stored_agent.chars().count() <= security_events::MAX_USER_AGENT_LEN,
            "the stored user agent must stay bounded, got {} chars",
            stored_agent.chars().count()
        );
        assert!(
            stored_agent.starts_with("Mozilla/5.0"),
            "the stored value must keep the useful prefix, got {stored_agent:?}"
        );
        assert_eq!(stored_ip.as_deref(), Some("198.51.100.44"));

        let listed = crate::routes::sessions::list_sessions_handler(
            State(login_state(&pool, ttl_hours)),
            bearer_headers(&raw),
        )
        .await
        .expect("the sessions screen must read the row")
        .0;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].user_agent.as_deref(), Some(stored_agent.as_str()));

        let events = security_events::take_events();
        assert!(
            events.iter().any(|event| matches!(
                event,
                SecurityEvent::LoginSuccess { user_id: id, user_agent: Some(agent), .. }
                    if *id == user_id && agent == &stored_agent
            )),
            "the success event must carry the same bounded metadata, got {events:?}"
        );
        cleanup_user(&pool, user_id).await;
    }

    /// An absent device string must stay NULL (unknown), never a fabricated or
    /// empty value.
    #[tokio::test]
    async fn login_without_a_user_agent_stores_null() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP login_without_a_user_agent_stores_null: no DATABASE_URL");
            return;
        };
        let (email, password, user_id) = seed_login_user(&pool, "no-device").await;
        let (response_headers, _) = login_handler(
            State(login_state(&pool, configured_ttl_hours())),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("login must succeed");
        let raw = cookie_token(&set_cookie(&response_headers));
        let stored: Option<String> =
            sqlx::query_scalar("SELECT user_agent FROM sessions WHERE token_hash = $1")
                .bind(crate::auth::tokens::hash_token(&raw))
                .fetch_one(&pool)
                .await
                .expect("read user_agent");
        assert_eq!(stored, None, "an absent User-Agent must stay NULL");
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn throttled_login_emits_a_structured_event_without_secrets() {
        security_events::clear_events();
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, ip("198.51.100.11"), 10);
        let password = "UltraSecret!Passw0rd";
        let mut headers = user_agent_headers("curl/8.5.0");
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer never-logged".parse().unwrap(),
        );

        let res = login_handler(
            State(test_state(limiter)),
            PeerAddr(Some(peer("198.51.100.11"))),
            headers,
            Json(LoginRequest {
                email: "audit-check@example.com".into(),
                password: password.into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(matches!(res, Err(AppError::RateLimited(_))));

        let events = security_events::take_events();
        assert_eq!(events.len(), 1, "one refusal must emit one event: {events:?}");
        match &events[0] {
            SecurityEvent::LoginThrottled {
                account_ref,
                scope,
                retry_after_secs,
                ..
            } => {
                assert_eq!(*scope, ThrottleScope::Ip);
                assert!(*retry_after_secs >= 1);
                assert_eq!(account_ref.chars().count(), security_events::ACCOUNT_REF_LEN);
                assert!(
                    !account_ref.contains("audit-check"),
                    "the event must carry the pseudonym, not the address: {account_ref}"
                );
            }
            other => panic!("unexpected event: {other:?}"),
        }
        let rendered = format!("{events:?}");
        for forbidden in [password, "never-logged", "audit-check@example.com", "Bearer"] {
            assert!(
                !rendered.contains(forbidden),
                "the event payload leaked {forbidden:?}: {rendered}"
            );
        }
    }

    /// Captures what the process log actually receives, so a future field that
    /// serializes the body or a header is caught by a test instead of a review.
    #[derive(Clone, Default)]
    struct CapturedLogs(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for CapturedLogs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .expect("log buffer lock")
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl CapturedLogs {
        fn contents(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().expect("log buffer lock")).to_string()
        }
    }

    #[tokio::test]
    async fn security_log_line_contains_no_password_token_or_email() {
        security_events::install_test_log_floor();
        let logs = CapturedLogs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, ip("198.51.100.12"), 10);
        let password = "Sup3rSecret!Value";
        let mut headers = user_agent_headers("Mozilla/5.0 audit");
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer raw-session-token".parse().unwrap(),
        );
        header_cookie(
            &mut headers,
            &format!("{}={}", middleware::SESSION_COOKIE_NAME, "raw-cookie-token"),
        );
        let _ = login_handler(
            State(test_state(limiter)),
            PeerAddr(Some(peer("198.51.100.12"))),
            headers,
            Json(LoginRequest {
                email: "log-check@example.com".into(),
                password: password.into(),
                remember_me: false,
            }),
        )
        .await;

        let captured = logs.contents();
        assert!(
            captured.contains("login.throttled"),
            "the security event must reach the process log: {captured}"
        );
        for forbidden in [
            password,
            "raw-session-token",
            "raw-cookie-token",
            "Bearer",
            "log-check@example.com",
        ] {
            assert!(
                !captured.contains(forbidden),
                "the log leaked {forbidden:?}: {captured}"
            );
        }
    }

    fn header_cookie(headers: &mut HeaderMap, value: &str) {
        headers.insert(axum::http::header::COOKIE, value.parse().unwrap());
    }

    /// The pacing is bounded: before the pace the attempt is refused without
    /// touching the DB, and after it the attempt is admitted again. Together
    /// with `owner_recovers_after_the_pacing_window_elapses` this proves the
    /// control is a delay, never a permanent lockout.
    #[tokio::test]
    async fn paced_account_reopens_after_the_pace() {
        let limiter = Arc::new(LoginRateLimiter::with_login_policy(
            Vec::new(),
            std::time::Duration::from_millis(50),
            std::time::Duration::from_millis(100),
            std::time::Duration::from_secs(60),
        ));
        let state = test_state(limiter.clone());
        for i in 0..5u8 {
            limiter.record_failure(ip(&format!("10.9.2.{i}")), "owner@example.com");
        }
        let body = Json(LoginRequest {
            email: "owner@example.com".into(),
            password: "whatever".into(),
            remember_me: false,
        });
        let refused = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("198.51.100.92"))),
            HeaderMap::new(),
            body.clone(),
        )
        .await;
        assert!(
            matches!(refused, Err(AppError::RateLimited(secs)) if secs >= 1),
            "inside the pace the attempt must be refused, got {refused:?}"
        );

        tokio::time::sleep(std::time::Duration::from_millis(70)).await;
        let reopened = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.92"))),
            HeaderMap::new(),
            body,
        )
        .await;
        assert!(
            matches!(reopened, Err(AppError::Internal)),
            "after the pace the attempt must reach the DB again, got {reopened:?}"
        );
    }

    /// Anti-enumeration under throttling: a real, an inactive and a
    /// non-existent account get the same status and the same bounded
    /// `Retry-After`. The gate runs before any row is read, so activity can
    /// never change the answer.
    #[tokio::test]
    async fn known_and_unknown_accounts_receive_identical_throttling() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP known_and_unknown_accounts_receive_identical_throttling: no DATABASE_URL");
            return;
        };
        let (email, _password, user_id) = seed_login_user(&pool, "parity").await;
        let inactive_email = format!("login-inactive-parity-{}@example.com", uuid::Uuid::new_v4());
        let inactive_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name, is_active) VALUES ($1,$2,$3,false) RETURNING id",
        )
        .bind(&inactive_email)
        .bind("not-a-real-hash")
        .bind("login parity inactive")
        .fetch_one(&pool)
        .await
        .expect("seed inactive user");
        let limiter = Arc::new(LoginRateLimiter::with_login_policy(
            Vec::new(),
            std::time::Duration::from_secs(30),
            std::time::Duration::from_secs(30),
            std::time::Duration::from_secs(900),
        ));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: limiter.clone(),
        };
        let unknown = format!("ghost-{}@example.com", uuid::Uuid::new_v4());
        for i in 0..5u8 {
            limiter.record_failure(ip(&format!("10.9.3.{i}")), &email);
            limiter.record_failure(ip(&format!("10.9.4.{i}")), &inactive_email);
            limiter.record_failure(ip(&format!("10.9.5.{i}")), &unknown);
        }

        let attempt = |account: String, source: &'static str| {
            login_handler(
                State(state.clone()),
                PeerAddr(Some(peer(source))),
                HeaderMap::new(),
                Json(LoginRequest {
                    email: account,
                    password: "whatever".into(),
                    remember_me: false,
                }),
            )
        };
        let know_retry = match attempt(email, "198.51.100.95").await {
            Err(AppError::RateLimited(secs)) => secs,
            other => panic!("a paced real account must be throttled, got {other:?}"),
        };
        let inactive_retry = match attempt(inactive_email, "198.51.100.97").await {
            Err(AppError::RateLimited(secs)) => secs,
            other => panic!("a paced inactive account must be throttled, got {other:?}"),
        };
        let unknown_retry = match attempt(unknown, "198.51.100.96").await {
            Err(AppError::RateLimited(secs)) => secs,
            other => panic!("a paced unknown account must be throttled, got {other:?}"),
        };
        for retry in [know_retry, inactive_retry, unknown_retry] {
            assert!((1..=30).contains(&retry), "bounded retry, got {retry}");
        }
        let spread = know_retry
            .max(inactive_retry)
            .max(unknown_retry)
            - know_retry.min(inactive_retry).min(unknown_retry);
        assert!(
            spread <= 1,
            "the answers must be indistinguishable, got {know_retry}, {inactive_retry}, {unknown_retry}"
        );
        cleanup_user(&pool, user_id).await;
        cleanup_user(&pool, inactive_id).await;
    }

    /// Owner availability: after the bounded pace the correct password is
    /// accepted again and the pacing bucket is cleared.
    #[tokio::test]
    async fn owner_recovers_after_the_pacing_window_elapses() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP owner_recovers_after_the_pacing_window_elapses: no DATABASE_URL");
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "owner-recovery").await;
        let limiter = Arc::new(LoginRateLimiter::with_login_policy(
            Vec::new(),
            std::time::Duration::from_millis(150),
            std::time::Duration::from_millis(150),
            std::time::Duration::from_secs(900),
        ));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter.clone(),
        };
        for _ in 0..5 {
            let res = login_handler(
                State(state.clone()),
                PeerAddr(None),
                HeaderMap::new(),
                Json(LoginRequest {
                    email: email.clone(),
                    password: "wrong-password".into(),
                    remember_me: false,
                }),
            )
            .await;
            assert!(
                matches!(res, Err(AppError::Auth) | Err(AppError::RateLimited(_))),
                "a wrong password must fail, got {res:?}"
            );
        }
        let delayed = login_handler(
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
            matches!(delayed, Err(AppError::RateLimited(_))),
            "inside the pace even the owner is delayed, got {delayed:?}"
        );

        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let res = login_handler(
            State(state),
            PeerAddr(None),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password,
                remember_me: false,
            }),
        )
        .await;
        assert!(
            res.is_ok(),
            "the owner must get in after the bounded pace, got {res:?}"
        );
        assert_eq!(
            limiter.count_account(&email),
            0,
            "a successful login must clear the pacing bucket"
        );
        cleanup_user(&pool, user_id).await;
    }

    // -- S5/S6 (round 10): durable security events and durable login lockout --

    #[tokio::test]
    async fn durable_security_events_persist_login_failure_and_success_without_secrets() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP durable_security_events_persist_login_failure_and_success_without_secrets: no DATABASE_URL"
            );
            return;
        };
        type StoredEvent = (
            String,
            Option<uuid::Uuid>,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
            serde_json::Value,
        );

        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "audit-persist").await;
        let acct_ref = security_events::account_ref(&email);
        cleanup_security_events_for_account(&pool, &acct_ref).await;

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };
        let wrong_password = "Wrong!Persist?Secret#1";
        let mut headers = user_agent_headers("Mozilla/5.0 audit-agent/1.0");
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer header-token-must-not-persist".parse().unwrap(),
        );
        header_cookie(
            &mut headers,
            &format!(
                "{}={}",
                middleware::SESSION_COOKIE_NAME, "cookie-token-must-not-persist"
            ),
        );

        let failed = login_handler(
            State(state.clone()),
            PeerAddr(Some(peer("203.0.113.201"))),
            headers.clone(),
            Json(LoginRequest {
                email: email.clone(),
                password: wrong_password.into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(
            matches!(failed, Err(AppError::Auth)),
            "wrong password must stay a generic 401: {failed:?}"
        );

        let (response_headers, _) = login_handler(
            State(state),
            PeerAddr(Some(peer("203.0.113.201"))),
            headers,
            Json(LoginRequest {
                email: email.clone(),
                password: password.clone(),
                remember_me: false,
            }),
        )
        .await
        .expect("correct login must succeed");
        let raw_session_token = cookie_token(&set_cookie(&response_headers));
        let session_token_hash = tokens::hash_token(&raw_session_token);

        let rows: Vec<StoredEvent> = sqlx::query_as(
            "SELECT event, user_id, account_ref, ip, user_agent, success, detail \
             FROM security_events WHERE account_ref = $1 ORDER BY id ASC",
        )
        .bind(&acct_ref)
        .fetch_all(&pool)
        .await
        .expect("read persisted login security events");
        assert_eq!(
            rows.len(),
            2,
            "one persisted failure and one persisted success expected: {rows:?}"
        );

        let (event, user, stored_account, stored_ip, agent, success, detail) = &rows[0];
        assert_eq!(event, "login.failure");
        assert_eq!(*user, None, "failures stay unattributed");
        assert_eq!(stored_account.as_deref(), Some(acct_ref.as_str()));
        assert_eq!(stored_ip.as_deref(), Some("203.0.113.201"));
        assert_eq!(agent.as_deref(), Some("Mozilla/5.0 audit-agent/1.0"));
        assert!(!*success);
        assert_eq!(*detail, serde_json::json!({}));

        let (event, user, stored_account, stored_ip, agent, success, detail) = &rows[1];
        assert_eq!(event, "login.success");
        assert_eq!(*user, Some(user_id));
        assert_eq!(stored_account.as_deref(), Some(acct_ref.as_str()));
        assert_eq!(stored_ip.as_deref(), Some("203.0.113.201"));
        assert_eq!(agent.as_deref(), Some("Mozilla/5.0 audit-agent/1.0"));
        assert!(*success);
        let session_id: uuid::Uuid =
            sqlx::query_scalar("SELECT id FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("read created session id");
        assert_eq!(
            *detail,
            serde_json::json!({
                "session_id": session_id,
                "ttl_hours": ttl_hours as i64,
            })
        );

        let rendered = format!("{rows:?}");
        for forbidden in [
            wrong_password,
            password.as_str(),
            raw_session_token.as_str(),
            session_token_hash.as_str(),
            "header-token-must-not-persist",
            "cookie-token-must-not-persist",
            email.as_str(),
        ] {
            assert!(
                !rendered.contains(forbidden),
                "persisted security events leaked {forbidden:?}: {rendered}"
            );
        }

        cleanup_security_events_for_account(&pool, &acct_ref).await;
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn ten_persisted_login_failures_lock_the_account_before_argon2() {
        use crate::auth::password::{reset_verify_count, verify_count};
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP ten_persisted_login_failures_lock_the_account_before_argon2: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "durable-lock").await;
        let acct_ref = security_events::account_ref(&email);
        cleanup_security_events_for_account(&pool, &acct_ref).await;
        for _ in 0..10 {
            sqlx::query(
                "INSERT INTO security_events (event, account_ref, ip, success, detail) \
                 VALUES ('login.failure', $1, '198.51.100.210', false, '{}'::jsonb)",
            )
            .bind(&acct_ref)
            .execute(&pool)
            .await
            .expect("seed a recent persisted login failure");
        }
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };
        security_events::clear_events();
        reset_verify_count();
        let err = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.210"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.clone(),
                password,
                remember_me: false,
            }),
        )
        .await
        .expect_err("ten recent persisted failures must lock the account");
        let response = axum::response::IntoResponse::into_response(err);
        assert_eq!(
            response.status(),
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "a durably locked account must answer 429"
        );
        assert_eq!(
            response
                .headers()
                .get(axum::http::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok()),
            Some("900"),
            "the durable lockout must advertise the 15-minute retry window"
        );
        assert_eq!(
            verify_count(),
            0,
            "the durable lockout must skip Argon2 verification"
        );
        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 0, "a locked login must not create a session");
        let persisted: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE account_ref = $1",
        )
        .bind(&acct_ref)
        .fetch_one(&pool)
        .await
        .expect("count persisted security events");
        assert_eq!(
            persisted, 10,
            "the durable pre-check must not persist its own throttle rows"
        );

        let events = security_events::take_events();
        assert_eq!(events.len(), 1, "one sync refusal event expected: {events:?}");
        assert!(
            matches!(
                &events[0],
                SecurityEvent::LoginThrottled {
                    account_ref,
                    scope: ThrottleScope::Account,
                    retry_after_secs,
                    ..
                } if account_ref == &acct_ref && *retry_after_secs == 900
            ),
            "unexpected durable lockout event: {:?}",
            events[0]
        );

        cleanup_security_events_for_account(&pool, &acct_ref).await;
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn persisted_login_failures_older_than_fifteen_minutes_do_not_lock_the_account() {
        use crate::auth::password::{reset_verify_count, verify_count};
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP persisted_login_failures_older_than_fifteen_minutes_do_not_lock_the_account: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (email, password, user_id) = seed_login_user(&pool, "durable-old").await;
        let acct_ref = security_events::account_ref(&email);
        cleanup_security_events_for_account(&pool, &acct_ref).await;
        for _ in 0..10 {
            sqlx::query(
                "INSERT INTO security_events (event, account_ref, ip, success, detail, occurred_at) \
                 VALUES ('login.failure', $1, '198.51.100.211', false, '{}'::jsonb, now() - interval '16 minutes')",
            )
            .bind(&acct_ref)
            .execute(&pool)
            .await
            .expect("seed an expired persisted login failure");
        }
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };
        reset_verify_count();
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.211"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email,
                password,
                remember_me: false,
            }),
        )
        .await;
        assert!(
            res.is_ok(),
            "failures older than 15 minutes must not lock the account: {res:?}"
        );
        assert_eq!(verify_count(), 1, "an unlocked login verifies exactly once");
        let sessions: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sessions WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&pool)
                .await
                .expect("count sessions");
        assert_eq!(sessions, 1, "the unlocked correct login must create a session");
        cleanup_security_events_for_account(&pool, &acct_ref).await;
        cleanup_user(&pool, user_id).await;
    }

    // -- Round 11: local canonical account identity and pre-admission refusal --

    #[test]
    fn canonical_account_is_local_and_folds_u0130_like_citext() {
        let variant = "  P\u{0130}ng@Example.COM ";
        assert_eq!(canonical_account(variant), "ping@example.com");
        assert_eq!(
            canonical_account(variant),
            LoginRateLimiter::normalize_account(variant)
        );
    }

    #[tokio::test]
    async fn non_ascii_admission_refusal_does_not_wait_for_pre_admission_db_work() {
        use crate::auth::password::{reset_verify_count, verify_count};

        // A TCP listener that accepts and never answers: any PostgreSQL query
        // attempted before admission blocks until its 500 ms timeout. The
        // refusal itself must happen before that (only the best-effort audit
        // persist may wait), so a pre-admission round trip is observable as a
        // second timeout.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind hanging postgres stub");
        let addr = listener.local_addr().expect("stub addr");
        let stub = tokio::spawn(async move {
            let mut held = Vec::new();
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => held.push(stream),
                    Err(_) => break,
                }
            }
            drop(held);
        });
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let email = "\u{0130}anced-\u{0130}ser@Example.com";
        for i in 0..5u8 {
            limiter.record_failure(ip(&format!("10.9.3.{i}")), email);
        }
        let state = AppState {
            pool: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy(&format!("postgres://postgres:test@{addr}/unused"))
                .expect("lazy stub pool"),
            session_ttl_hours: 24,
            rate_limiter: limiter.clone(),
        };
        reset_verify_count();
        let started = std::time::Instant::now();
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.92"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: email.into(),
                password: "whatever".into(),
                remember_me: false,
            }),
        )
        .await;
        let elapsed = started.elapsed();
        stub.abort();
        assert!(
            matches!(res, Err(AppError::RateLimited(secs)) if secs >= 1),
            "a paced non-ASCII account must be throttled before verification, got {res:?}"
        );
        assert_eq!(
            verify_count(),
            0,
            "a refused non-ASCII attempt must not run Argon2"
        );
        assert_eq!(limiter.count_account(email), 5);
        assert!(
            elapsed < std::time::Duration::from_millis(800),
            "admission refusal must not query the database first, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn non_ascii_login_enforces_ip_admission_before_verification() {
        use crate::auth::password::{reset_verify_count, verify_count};

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        block_ip(&limiter, ip("198.51.100.93"), 10);
        let state = test_state(limiter);
        reset_verify_count();
        let res = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.93"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: "v\u{0130}ct\u{0130}m@example.com".into(),
                password: "whatever".into(),
                remember_me: false,
            }),
        )
        .await;
        assert!(
            matches!(res, Err(AppError::RateLimited(secs)) if secs >= 1),
            "a blocked source must throttle a non-ASCII email too, got {res:?}"
        );
        assert_eq!(verify_count(), 0, "a throttled attempt must not verify");
    }

    // -- Round 11: CITEXT canonical account identity --

    #[tokio::test]
    async fn citext_case_variants_share_one_limiter_and_lockout_identity_db() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP citext_case_variants_share_one_limiter_and_lockout_identity_db: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let (stored_email, password, user_id) = seed_login_user(&pool, "citext-key").await;
        // U+0130 (capital dotted I) folds to ASCII i under the test DB's
        // CITEXT collation, while Rust's full to_lowercase expands it to i +
        // combining dot. Both spellings select the same users row.
        let variant_email = stored_email.replace('i', "\u{0130}");
        // The pre-admission key is derived locally (no DB query before
        // admission) and must still match the DB's CITEXT lowercase mapping.
        assert_eq!(canonical_account(&stored_email), canonical_account(&variant_email));
        let citext_equal: bool = sqlx::query_scalar("SELECT $1::citext = $2::citext")
            .bind(&stored_email)
            .bind(&variant_email)
            .fetch_one(&pool)
            .await
            .expect("check CITEXT equality");
        if !citext_equal {
            eprintln!(
                "SKIP citext_case_variants_share_one_limiter_and_lockout_identity_db: test collation does not fold U+0130 to i"
            );
            cleanup_user(&pool, user_id).await;
            return;
        }
        let canonical: String = sqlx::query_scalar("SELECT lower($1::citext)::text")
            .bind(&stored_email)
            .fetch_one(&pool)
            .await
            .expect("canonical stored email");
        let canonical_variant: String = sqlx::query_scalar("SELECT lower($1::citext)::text")
            .bind(&variant_email)
            .fetch_one(&pool)
            .await
            .expect("canonical variant email");
        assert_eq!(canonical, canonical_variant);
        assert_eq!(
            canonical_account(&variant_email),
            canonical,
            "the local pre-admission key must match the CITEXT lower() identity"
        );
        let canonical_ref = security_events::account_ref(&canonical);
        let stored_ref = security_events::account_ref(&stored_email);
        let variant_ref = security_events::account_ref(&variant_email);
        assert_eq!(stored_ref, canonical_ref);
        assert_eq!(variant_ref, canonical_ref);
        for reference in [&canonical_ref, &stored_ref, &variant_ref] {
            cleanup_security_events_for_account(&pool, reference).await;
        }

        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };
        // Five failures split across the two CITEXT-equivalent spellings and
        // distinct source addresses must burn ONE account budget.
        for attempt in 0..5u8 {
            let email = if attempt % 2 == 0 {
                stored_email.clone()
            } else {
                variant_email.clone()
            };
            let source = format!("198.51.100.{}", 120 + attempt);
            let err = login_handler(
                State(state.clone()),
                PeerAddr(Some(peer(&source))),
                HeaderMap::new(),
                Json(LoginRequest {
                    email,
                    password: "wrong-password".into(),
                    remember_me: false,
                }),
            )
            .await
            .expect_err("wrong password must fail");
            assert!(
                matches!(err, AppError::Auth | AppError::RateLimited(_)),
                "failure {attempt} must stay a generic auth/throttle answer, got {err:?}"
            );
        }
        let err = login_handler(
            State(state),
            PeerAddr(Some(peer("198.51.100.126"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: variant_email.clone(),
                password: "wrong-password".into(),
                remember_me: false,
            }),
        )
        .await
        .expect_err("the shared account budget must pace the sixth attempt");
        assert!(
            matches!(err, AppError::RateLimited(_)),
            "both CITEXT spellings must share one pacing budget, got {err:?}"
        );

        let (failure_rows, distinct_refs): (i64, i64) = sqlx::query_as(
            "SELECT count(*), count(DISTINCT account_ref) FROM security_events \
             WHERE event = 'login.failure' AND account_ref = $1",
        )
        .bind(&canonical_ref)
        .fetch_one(&pool)
        .await
        .expect("count canonical failure rows");
        assert_eq!(
            (failure_rows, distinct_refs),
            (5, 1),
            "all five failures must persist under one canonical account_ref"
        );

        // ASCII login still works after a fresh limiter is used (the durable
        // lockout threshold of ten failures has not been reached).
        let fresh_state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new())),
        };
        let _ = login_handler(
            State(fresh_state),
            PeerAddr(Some(peer("198.51.100.127"))),
            HeaderMap::new(),
            Json(LoginRequest {
                email: stored_email.clone(),
                password,
                remember_me: false,
            }),
        )
        .await
        .expect("ASCII login must keep working");

        for reference in [&canonical_ref, &stored_ref, &variant_ref] {
            cleanup_security_events_for_account(&pool, reference).await;
        }
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn repeated_throttled_login_persists_bounded_throttle_rows_db() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP repeated_throttled_login_persists_bounded_throttle_rows_db: no DATABASE_URL"
            );
            return;
        };
        let ttl_hours = configured_ttl_hours();
        let email = format!("login-throttle-bound-{}@example.com", uuid::Uuid::new_v4());
        let acct_ref = security_events::account_ref(&email);
        cleanup_security_events_for_account(&pool, &acct_ref).await;
        let limiter = Arc::new(LoginRateLimiter::with_trusted_proxies(Vec::new()));
        let source = "198.51.100.230";
        block_ip(&limiter, ip(source), 10);
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: ttl_hours,
            rate_limiter: limiter,
        };
        for _ in 0..12 {
            let res = login_handler(
                State(state.clone()),
                PeerAddr(Some(peer(source))),
                HeaderMap::new(),
                Json(LoginRequest {
                    email: email.clone(),
                    password: "whatever".into(),
                    remember_me: false,
                }),
            )
            .await;
            assert!(
                matches!(res, Err(AppError::RateLimited(_))),
                "a blocked source must answer 429, got {res:?}"
            );
        }
        let persisted: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM security_events WHERE event = 'login.throttled' AND account_ref = $1",
        )
        .bind(&acct_ref)
        .fetch_one(&pool)
        .await
        .expect("count persisted throttle rows");
        assert!(
            persisted <= 1,
            "repeated throttled login attempts must persist bounded throttle rows, got {persisted}"
        );
        assert_eq!(
            persisted, 1,
            "the first throttle refusal must still leave one persisted audit row"
        );
        cleanup_security_events_for_account(&pool, &acct_ref).await;
    }
}
