//! Structured security events (S3): login success/failure/throttling, logout,
//! session revocation and API-token lifecycle.
//!
//! Everything here emits a `tracing` event on the `security` target with static
//! field names, so an operator can grep/filter one target and correlate an
//! incident without joining free text. Each event is also pushed into a
//! test-only sink, which is how the suite asserts field content and the
//! absence of sensitive material.
//!
//! Redaction contract:
//!
//! - never a password, a raw session/API token, a token hash, an
//!   `Authorization`/`Cookie` header, or a request body;
//! - the e-mail is reduced to [`account_ref`]: an unsalted truncated SHA-256 of
//!   the normalized address. That is pseudonymization for correlation, not
//!   anonymization: a low-entropy address stays recoverable by a dictionary
//!   attack on the hash, and the only guarantee is that the raw address does
//!   not appear in the log line;
//! - client text is bounded and control characters are stripped by
//!   [`sanitize_user_agent`] before it reaches a row or a log line, so a
//!   hostile header can neither inject log lines nor grow storage without
//!   bound;
//! - the API-token display prefix (`pd_` + 5 chars) is logged because it is
//!   already stored for the UI and is useless for authentication.
//!
//! Emitted payload per event (this exact list is asserted by the suite):
//!
//! - `login.success`: `user_id`, `session_id`, `account_ref`, `ip`,
//!   `user_agent`, `ttl_hours`;
//! - `login.failure`: `account_ref`, `ip`, `user_agent` (no reason field, so an
//!   unknown, an inactive and a wrong-password account stay indistinguishable);
//! - `login.throttled`: `account_ref`, `ip`, `scope`, `retry_after_secs`;
//! - `logout`: `user_id`, `revoked` (false for an idempotent repeat);
//! - `sessions.revoked`: `user_id`, `revoked` (sibling sessions closed);
//! - `token.created`: `user_id`, `token_id`, `prefix`, `expires_at`;
//! - `token.revoked`: `user_id`, `token_id`;
//! - `tokens.revoked_all`: `user_id`, `revoked` (tokens closed);
//! - `mfa.enabled`: `user_id`;
//! - `mfa.disabled`: `user_id`;
//! - `mfa.failure`: `user_id`, `throttled`, `retry_after_secs` (no code,
//!   token or secret);
//!
//! Limitations (documented on purpose, not a complete audit solution):
//!
//! - events are emitted to the process `tracing` log and, on request paths
//!   that call the `persist_*` wrappers, written best-effort to the
//!   `security_events` table (migration 0021). A failed insert is logged at
//!   WARN on the `security` target and never breaks the auth flow, so delivery
//!   is best-effort and not transactional with the auth action;
//! - retention, shipping and access to the persisted rows are operator
//!   decisions; this module only writes rows and never deletes them;
//! - events capture what the application observes. A trial-verified audit
//!   trail needs clock-synchronized hosts, a retained sink and the owner's
//!   retention decision;
//! - none of these events can prove a login is legitimate, only what the
//!   server saw (source address, bounded client string, account pseudonym).

use std::net::IpAddr;

use axum::http::{header, HeaderMap};
use chrono::{DateTime, Utc};
use serde_json::json;
use uuid::Uuid;

use crate::auth::{rate_limit::ThrottleScope, tokens};

/// Hard cap for the stored/logged User-Agent, in characters. Long enough for a
/// real browser string, short enough that a hostile header cannot bloat the
/// session row or the log.
pub const MAX_USER_AGENT_LEN: usize = 256;
/// Length (hex chars) of the pseudonymous account reference: 64 bits, enough
/// to correlate events across one incident. The hash is unsalted and truncated,
/// so this is pseudonymous, never anonymous.
pub const ACCOUNT_REF_LEN: usize = 16;

/// Safe, bounded device/browser string from the request headers, or `None`
/// when the header is absent, blank, or not valid visible ASCII.
///
/// The same value is stored in `sessions.user_agent` and logged, so the
/// sessions screen, the audit trail and the database always agree.
pub fn sanitize_user_agent(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .and_then(sanitize_user_agent_str)
}

/// Sanitize a raw User-Agent: strip control characters (CR/LF log injection,
/// terminal escapes), bound the length and trim; blank input becomes `None`.
pub fn sanitize_user_agent_str(raw: &str) -> Option<String> {
    let mut kept = 0usize;
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_control() {
            continue;
        }
        if kept == MAX_USER_AGENT_LEN {
            break;
        }
        out.push(ch);
        kept += 1;
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Stable pseudonymous reference for an account: a truncated SHA-256 of the
/// normal (trimmed, lowercased) address. Never the address itself.
pub fn account_ref(account: &str) -> String {
    let normalized = crate::auth::rate_limit::LoginRateLimiter::normalize_account(account);
    tokens::hash_token(&normalized)
        .chars()
        .take(ACCOUNT_REF_LEN)
        .collect()
}

/// One security-relevant fact, already redacted when constructed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityEvent {
    /// Credentials were accepted and a session was created.
    LoginSuccess {
        user_id: Uuid,
        session_id: Uuid,
        account_ref: String,
        ip: IpAddr,
        user_agent: Option<String>,
        ttl_hours: i64,
    },
    /// Credentials were rejected. Deliberately no reason field: an unknown
    /// account, an inactive account and a wrong password must stay
    /// indistinguishable in the log too.
    LoginFailure {
        account_ref: String,
        ip: IpAddr,
        user_agent: Option<String>,
    },
    /// An admission (before verification) or a failed verification was
    /// answered with `429` + `Retry-After`.
    LoginThrottled {
        account_ref: String,
        ip: IpAddr,
        scope: ThrottleScope,
        retry_after_secs: u64,
    },
    /// A session was revoked by its own credential. `revoked` is false for an
    /// idempotent repeat (the session was already revoked/expired).
    Logout { user_id: Uuid, revoked: bool },
    /// Every other session of the caller was revoked.
    SessionsRevoked { user_id: Uuid, revoked: u64 },
    /// An API token was minted. `prefix` is the non-secret display prefix.
    TokenCreated {
        user_id: Uuid,
        token_id: Uuid,
        prefix: String,
        expires_at: Option<DateTime<Utc>>,
    },
    /// One API token was revoked (a repeat emits again: the call is idempotent).
    TokenRevoked { user_id: Uuid, token_id: Uuid },
    /// Every still-live API token of the caller was revoked.
    TokensRevoked { user_id: Uuid, revoked: u64 },
    /// MFA enrollment was confirmed and activated.
    MfaEnabled { user_id: Uuid },
    /// MFA was disabled after password + factor verification.
    MfaDisabled { user_id: Uuid },
    /// A second-factor check or MFA-management verification failed, or was
    /// refused by the MFA failure budget. The code/token/secret are never
    /// part of this event; `retry_after_secs` is present only for a throttle.
    MfaFailure {
        user_id: Uuid,
        retry_after_secs: Option<u64>,
    },
}

/// Event names persisted in `security_events.event`.
pub(crate) const EVENT_LOGIN_SUCCESS: &str = "login.success";
pub(crate) const EVENT_LOGIN_FAILURE: &str = "login.failure";
pub(crate) const EVENT_LOGIN_THROTTLED: &str = "login.throttled";
pub(crate) const EVENT_LOGOUT: &str = "logout";
pub(crate) const EVENT_SESSIONS_REVOKED: &str = "sessions.revoked";
pub(crate) const EVENT_TOKEN_CREATED: &str = "token.created";
pub(crate) const EVENT_TOKEN_REVOKED: &str = "token.revoked";
pub(crate) const EVENT_TOKENS_REVOKED: &str = "tokens.revoked_all";
pub(crate) const EVENT_MFA_ENABLED: &str = "mfa.enabled";
pub(crate) const EVENT_MFA_DISABLED: &str = "mfa.disabled";
pub(crate) const EVENT_MFA_FAILURE: &str = "mfa.failure";

/// Coalescing window for attacker-driven throttled events: at most one
/// persisted row per key inside this window while tracing still receives every
/// occurrence. Keeps repeated already-throttled requests from growing the
/// audit table without bound.
const THROTTLE_PERSIST_COOLDOWN: std::time::Duration =
    std::time::Duration::from_secs(15 * 60);
/// Hard cap for the throttle-persist dedupe table, so distinct spoofed keys
/// cannot grow process memory without bound either.
const MAX_THROTTLE_PERSIST_KEYS: usize = 4096;

/// Bounded dedupe table for throttled audit rows (round 11, JD-A-004 /
/// JD-B-002 / JD-B-003). A claimed key is inserted before the INSERT so
/// concurrent refusals coalesce; on a failed/timed-out persist the caller
/// releases it so the cooldown does not outlive a failed audit write. At the
/// hard cap the oldest key is evicted instead of suppressing every new key.
#[derive(Debug)]
struct ThrottlePersistDedupe {
    seen: std::collections::HashMap<String, std::time::Instant>,
    cap: usize,
    cooldown: std::time::Duration,
}

impl ThrottlePersistDedupe {
    fn new(cap: usize, cooldown: std::time::Duration) -> Self {
        Self {
            seen: std::collections::HashMap::new(),
            cap,
            cooldown,
        }
    }

    fn claim(&mut self, key: &str, now: std::time::Instant) -> bool {
        // Hot path O(1): a live key inside its cooldown stays coalesced and
        // an expired existing key reclaims its own slot in place.
        if let Some(seen_at) = self.seen.get_mut(key) {
            if now.duration_since(*seen_at) < self.cooldown {
                return false;
            }
            *seen_at = now;
            return true;
        }
        if self.seen.len() >= self.cap {
            // Lazy cap-only pruning: drop expired keys only when a new key
            // would exceed the cap, then evict the oldest live timestamp if
            // the table is still full.
            self.seen
                .retain(|_, seen| now.duration_since(*seen) < self.cooldown);
            if self.seen.len() >= self.cap {
                let Some(victim) = self
                    .seen
                    .iter()
                    .min_by_key(|(_, seen)| **seen)
                    .map(|(key, _)| key.clone())
                else {
                    return false;
                };
                self.seen.remove(&victim);
            }
        }
        self.seen.insert(key.to_string(), now);
        true
    }

    fn release(&mut self, key: &str) {
        self.seen.remove(key);
    }
}

fn throttle_persist_dedupe() -> &'static std::sync::Mutex<ThrottlePersistDedupe> {
    use std::sync::{Mutex, OnceLock};

    static SEEN: OnceLock<Mutex<ThrottlePersistDedupe>> = OnceLock::new();
    SEEN.get_or_init(|| {
        Mutex::new(ThrottlePersistDedupe::new(
            MAX_THROTTLE_PERSIST_KEYS,
            THROTTLE_PERSIST_COOLDOWN,
        ))
    })
}

/// Claim the right to persist a throttled event for `key` in the current
/// cooldown window. Returns `false` when this key already persisted recently,
/// in which case the caller still emitted the tracing event but skips the
/// INSERT. When the bounded table is full the oldest key is evicted so new
/// audit events are not permanently suppressed.
fn claim_throttle_persist(key: &str) -> bool {
    let mut dedupe = throttle_persist_dedupe()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    dedupe.claim(key, std::time::Instant::now())
}

/// Release a claimed key after its audit persist failed or timed out, so a
/// later retry after recovery can still persist the event.
fn release_throttle_persist(key: &str) {
    let mut dedupe = throttle_persist_dedupe()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    dedupe.release(key);
}

const INSERT_SECURITY_EVENT_SQL: &str = "INSERT INTO security_events (event, user_id, account_ref, ip, user_agent, success, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)";
/// Upper bound on the best-effort audit insert, so a sick/unreachable database
/// logs a warning and lets the auth flow finish instead of stalling it until
/// the API timeout. A healthy insert completes in well under a millisecond.
const PERSIST_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(500);

fn login_success_event(
    user_id: Uuid,
    session_id: Uuid,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
    ttl_hours: i64,
) -> SecurityEvent {
    SecurityEvent::LoginSuccess {
        user_id,
        session_id,
        account_ref: account_ref(account),
        ip,
        user_agent: user_agent.map(str::to_string),
        ttl_hours,
    }
}

fn login_failure_event(account: &str, ip: IpAddr, user_agent: Option<&str>) -> SecurityEvent {
    SecurityEvent::LoginFailure {
        account_ref: account_ref(account),
        ip,
        user_agent: user_agent.map(str::to_string),
    }
}

fn login_throttled_event(
    account: &str,
    ip: IpAddr,
    scope: ThrottleScope,
    retry_after_secs: u64,
) -> SecurityEvent {
    SecurityEvent::LoginThrottled {
        account_ref: account_ref(account),
        ip,
        scope,
        retry_after_secs,
    }
}

fn token_created_event(
    user_id: Uuid,
    token_id: Uuid,
    prefix: &str,
    expires_at: Option<DateTime<Utc>>,
) -> SecurityEvent {
    SecurityEvent::TokenCreated {
        user_id,
        token_id,
        // Defence in depth: even the display prefix is re-bounded here, so a
        // future caller cannot log a whole secret through this field.
        prefix: prefix.chars().take(8).collect(),
        expires_at,
    }
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn login_success(
    user_id: Uuid,
    session_id: Uuid,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
    ttl_hours: i64,
) {
    emit(login_success_event(
        user_id,
        session_id,
        account,
        ip,
        user_agent,
        ttl_hours,
    ));
}

/// Emit `login.success` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_login_success(
    pool: &sqlx::PgPool,
    user_id: Uuid,
    session_id: Uuid,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
    ttl_hours: i64,
) {
    let event = login_success_event(
        user_id,
        session_id,
        account,
        ip,
        user_agent,
        ttl_hours,
    );
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn login_failure(account: &str, ip: IpAddr, user_agent: Option<&str>) {
    emit(login_failure_event(account, ip, user_agent));
}

/// Emit `login.failure` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_login_failure(
    pool: &sqlx::PgPool,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
) {
    let event = login_failure_event(account, ip, user_agent);
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn login_throttled(account: &str, ip: IpAddr, scope: ThrottleScope, retry_after_secs: u64) {
    emit(login_throttled_event(
        account,
        ip,
        scope,
        retry_after_secs,
    ));
}

/// Emit `login.throttled` to tracing/the test sink and persist it (S5),
/// coalescing repeat refusals for the same source/scope inside the cooldown
/// window so an already-throttled flood cannot insert a row per request
/// (round 11, F-85881e1309 / JD-A-004 / JD-B-002 / JD-B-003). The key is
/// source-IP-oriented so one source rotating e-mail addresses cannot fill the
/// bounded dedupe table; the persisted event keeps the same redacted
/// `account_ref` fields. A failed persist releases the claim for retry. The
/// tracing event still fires every time.
pub(crate) async fn persist_login_throttled(
    pool: &sqlx::PgPool,
    account: &str,
    ip: IpAddr,
    scope: ThrottleScope,
    retry_after_secs: u64,
) {
    let event = login_throttled_event(account, ip, scope, retry_after_secs);
    emit(event.clone());
    let dedupe_key = format!("login.throttled:{}:{}", ip, scope.as_str());
    if !claim_throttle_persist(&dedupe_key) {
        return;
    }
    if !persist_event(pool, &event).await {
        release_throttle_persist(&dedupe_key);
    }
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn logout(user_id: Uuid, revoked: bool) {
    emit(SecurityEvent::Logout { user_id, revoked });
}

/// Emit `logout` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_logout(pool: &sqlx::PgPool, user_id: Uuid, revoked: bool) {
    let event = SecurityEvent::Logout { user_id, revoked };
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn sessions_revoked(user_id: Uuid, revoked: u64) {
    emit(SecurityEvent::SessionsRevoked { user_id, revoked });
}

/// Emit `sessions.revoked` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_sessions_revoked(
    pool: &sqlx::PgPool,
    user_id: Uuid,
    revoked: u64,
) {
    let event = SecurityEvent::SessionsRevoked { user_id, revoked };
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn token_created(
    user_id: Uuid,
    token_id: Uuid,
    prefix: &str,
    expires_at: Option<DateTime<Utc>>,
) {
    emit(token_created_event(user_id, token_id, prefix, expires_at));
}

/// Emit `token.created` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_token_created(
    pool: &sqlx::PgPool,
    user_id: Uuid,
    token_id: Uuid,
    prefix: &str,
    expires_at: Option<DateTime<Utc>>,
) {
    let event = token_created_event(user_id, token_id, prefix, expires_at);
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn token_revoked(user_id: Uuid, token_id: Uuid) {
    emit(SecurityEvent::TokenRevoked { user_id, token_id });
}

/// Emit `token.revoked` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_token_revoked(pool: &sqlx::PgPool, user_id: Uuid, token_id: Uuid) {
    let event = SecurityEvent::TokenRevoked { user_id, token_id };
    emit(event.clone());
    persist(pool, &event).await;
}

#[allow(dead_code)] // synchronous emitter kept for tests/tracing callers
pub fn tokens_revoked(user_id: Uuid, revoked: u64) {
    emit(SecurityEvent::TokensRevoked { user_id, revoked });
}

/// Emit `tokens.revoked_all` to tracing/the test sink and persist it (S5).
pub(crate) async fn persist_tokens_revoked(pool: &sqlx::PgPool, user_id: Uuid, revoked: u64) {
    let event = SecurityEvent::TokensRevoked { user_id, revoked };
    emit(event.clone());
    persist(pool, &event).await;
}

/// Emit `mfa.enabled` to tracing/the test sink and persist it (round 10).
pub(crate) async fn persist_mfa_enabled(pool: &sqlx::PgPool, user_id: Uuid) {
    let event = SecurityEvent::MfaEnabled { user_id };
    emit(event.clone());
    persist(pool, &event).await;
}

/// Emit `mfa.disabled` to tracing/the test sink and persist it (round 10).
pub(crate) async fn persist_mfa_disabled(pool: &sqlx::PgPool, user_id: Uuid) {
    let event = SecurityEvent::MfaDisabled { user_id };
    emit(event.clone());
    persist(pool, &event).await;
}

/// Emit `mfa.failure` to tracing/the test sink and persist it (round 11).
/// Failed factor checks are bounded by the per-user failure budget; throttled
/// refusals are coalesced per user/cooldown so repeated rejected requests
/// cannot insert unbounded rows. No code, token or secret is ever included.
pub(crate) async fn persist_mfa_failure(
    pool: &sqlx::PgPool,
    user_id: Uuid,
    retry_after_secs: Option<u64>,
) {
    let event = SecurityEvent::MfaFailure {
        user_id,
        retry_after_secs,
    };
    emit(event.clone());
    if retry_after_secs.is_some() {
        let dedupe_key = format!("mfa.failure.throttled:{user_id}");
        if !claim_throttle_persist(&dedupe_key) {
            return;
        }
        if !persist_event(pool, &event).await {
            release_throttle_persist(&dedupe_key);
        }
    } else {
        persist(pool, &event).await;
    }
}

/// Persist one already-redacted event to `security_events` (S5).
///
/// The mapping is total and fixed, so only the documented fields ever reach a
/// row: no password, raw token, token hash, cookie, Authorization header or
/// request body exists in [`SecurityEvent`] to begin with. A database failure
/// is logged at WARN on the `security` target and swallowed: an audit sink
/// outage must never break the auth flow.
pub(crate) async fn persist(pool: &sqlx::PgPool, event: &SecurityEvent) {
    let _ = persist_event(pool, event).await;
}

/// Persist one event and report whether the INSERT committed, so deduped
/// callers can release a claim on failure/timeout instead of suppressing the
/// cooldown after recovery.
async fn persist_event(pool: &sqlx::PgPool, event: &SecurityEvent) -> bool {
    let (event_name, user_id, account_ref, ip, user_agent, success, detail) = match event {
        SecurityEvent::LoginSuccess {
            user_id,
            session_id,
            account_ref,
            ip,
            user_agent,
            ttl_hours,
        } => (
            EVENT_LOGIN_SUCCESS,
            Some(*user_id),
            Some(account_ref.clone()),
            Some(ip.to_string()),
            user_agent.clone(),
            true,
            json!({
                "session_id": session_id,
                "ttl_hours": ttl_hours,
            }),
        ),
        SecurityEvent::LoginFailure {
            account_ref,
            ip,
            user_agent,
        } => (
            EVENT_LOGIN_FAILURE,
            None,
            Some(account_ref.clone()),
            Some(ip.to_string()),
            user_agent.clone(),
            false,
            json!({}),
        ),
        SecurityEvent::LoginThrottled {
            account_ref,
            ip,
            scope,
            retry_after_secs,
        } => (
            EVENT_LOGIN_THROTTLED,
            None,
            Some(account_ref.clone()),
            Some(ip.to_string()),
            None,
            false,
            json!({
                "scope": scope.as_str(),
                "retry_after_secs": retry_after_secs,
            }),
        ),
        SecurityEvent::Logout { user_id, revoked } => (
            EVENT_LOGOUT,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({ "revoked": revoked }),
        ),
        SecurityEvent::SessionsRevoked { user_id, revoked } => (
            EVENT_SESSIONS_REVOKED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({ "revoked": revoked }),
        ),
        SecurityEvent::TokenCreated {
            user_id,
            token_id,
            prefix,
            expires_at,
        } => (
            EVENT_TOKEN_CREATED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({
                "token_id": token_id,
                "prefix": prefix,
                "expires_at": expires_at,
            }),
        ),
        SecurityEvent::TokenRevoked { user_id, token_id } => (
            EVENT_TOKEN_REVOKED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({ "token_id": token_id }),
        ),
        SecurityEvent::TokensRevoked { user_id, revoked } => (
            EVENT_TOKENS_REVOKED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({ "revoked": revoked }),
        ),
        SecurityEvent::MfaEnabled { user_id } => (
            EVENT_MFA_ENABLED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({}),
        ),
        SecurityEvent::MfaDisabled { user_id } => (
            EVENT_MFA_DISABLED,
            Some(*user_id),
            None,
            None,
            None,
            true,
            json!({}),
        ),
        SecurityEvent::MfaFailure {
            user_id,
            retry_after_secs,
        } => (
            EVENT_MFA_FAILURE,
            Some(*user_id),
            None,
            None,
            None,
            false,
            match retry_after_secs {
                Some(secs) => json!({
                    "throttled": true,
                    "retry_after_secs": secs,
                }),
                None => json!({}),
            },
        ),
    };

    let insert = sqlx::query(INSERT_SECURITY_EVENT_SQL)
        .bind(event_name)
        .bind(user_id)
        .bind(account_ref)
        .bind(ip)
        .bind(user_agent)
        .bind(success)
        .bind(detail)
        .execute(pool);
    match tokio::time::timeout(PERSIST_TIMEOUT, insert).await {
        Ok(Ok(_)) => true,
        Ok(Err(error)) => {
            tracing::warn!(
                target: "security",
                event = "security.persist_failed",
                persisted_event = event_name,
                %error,
                "failed to persist security event"
            );
            false
        }
        Err(_) => {
            tracing::warn!(
                target: "security",
                event = "security.persist_failed",
                persisted_event = event_name,
                "timed out persisting security event"
            );
            false
        }
    }
}

fn emit(event: SecurityEvent) {
    #[cfg(test)]
    test_sink::push(event.clone());
    match event {
        SecurityEvent::LoginSuccess {
            user_id,
            session_id,
            account_ref,
            ip,
            user_agent,
            ttl_hours,
        } => tracing::info!(
            target: "security",
            event = "login.success",
            %user_id,
            %session_id,
            account_ref = %account_ref,
            %ip,
            ttl_hours,
            user_agent = user_agent.as_deref().unwrap_or(""),
            "login succeeded"
        ),
        SecurityEvent::LoginFailure {
            account_ref,
            ip,
            user_agent,
        } => tracing::warn!(
            target: "security",
            event = "login.failure",
            account_ref = %account_ref,
            %ip,
            user_agent = user_agent.as_deref().unwrap_or(""),
            "login rejected"
        ),
        SecurityEvent::LoginThrottled {
            account_ref,
            ip,
            scope,
            retry_after_secs,
        } => tracing::warn!(
            target: "security",
            event = "login.throttled",
            account_ref = %account_ref,
            %ip,
            scope = scope.as_str(),
            retry_after_secs,
            "login throttled"
        ),
        SecurityEvent::Logout { user_id, revoked } => tracing::info!(
            target: "security",
            event = "logout",
            %user_id,
            revoked,
            "session logout"
        ),
        SecurityEvent::SessionsRevoked { user_id, revoked } => tracing::info!(
            target: "security",
            event = "sessions.revoked",
            %user_id,
            revoked,
            "other sessions revoked"
        ),
        SecurityEvent::TokenCreated {
            user_id,
            token_id,
            prefix,
            expires_at,
        } => tracing::info!(
            target: "security",
            event = "token.created",
            %user_id,
            %token_id,
            prefix = %prefix,
            expires_at = expires_at.map(|at| at.to_rfc3339()).unwrap_or_default(),
            "api token created"
        ),
        SecurityEvent::TokenRevoked { user_id, token_id } => tracing::info!(
            target: "security",
            event = "token.revoked",
            %user_id,
            %token_id,
            "api token revoked"
        ),
        SecurityEvent::TokensRevoked { user_id, revoked } => tracing::info!(
            target: "security",
            event = "tokens.revoked_all",
            %user_id,
            revoked,
            "all api tokens revoked"
        ),
        SecurityEvent::MfaEnabled { user_id } => tracing::info!(
            target: "security",
            event = "mfa.enabled",
            %user_id,
            "mfa enabled"
        ),
        SecurityEvent::MfaDisabled { user_id } => tracing::info!(
            target: "security",
            event = "mfa.disabled",
            %user_id,
            "mfa disabled"
        ),
        SecurityEvent::MfaFailure {
            user_id,
            retry_after_secs,
        } => tracing::warn!(
            target: "security",
            event = "mfa.failure",
            %user_id,
            throttled = retry_after_secs.is_some(),
            retry_after_secs = retry_after_secs.unwrap_or(0),
            "mfa verification failed"
        ),
    }
}

/// Thread-local sink so a test observes only the events it caused, no matter
/// how many tests run in parallel.
#[cfg(test)]
mod test_sink {
    use super::SecurityEvent;
    use std::cell::RefCell;

    thread_local! {
        static EVENTS: RefCell<Vec<SecurityEvent>> = const { RefCell::new(Vec::new()) };
    }

    pub(super) fn push(event: SecurityEvent) {
        EVENTS.with(|events| events.borrow_mut().push(event));
    }

    pub(super) fn take() -> Vec<SecurityEvent> {
        EVENTS.with(|events| std::mem::take(&mut *events.borrow_mut()))
    }

    pub(super) fn clear() {
        EVENTS.with(|events| events.borrow_mut().clear());
    }
}

/// Drain the events emitted on this thread (tests).
#[cfg(test)]
pub(crate) fn take_events() -> Vec<SecurityEvent> {
    test_sink::take()
}

/// Forget the events emitted on this thread (tests).
#[cfg(test)]
pub(crate) fn clear_events() {
    test_sink::clear();
}

/// Test-only floor for the process-wide `tracing` max level.
///
/// Capture tests install scoped subscribers from parallel test threads, and a
/// scoped filter that hides INFO (for example `RUST_LOG=error`) can recompute
/// the global max-level hint below INFO, silently disabling INFO callsites for
/// another test's capture. This installs, exactly once, a silent global
/// subscriber whose hint is INFO, so the floor can never fall below the level
/// the security events use. It also replaces the no-op subscriber for tests
/// that emit events without capturing them.
#[cfg(test)]
pub(crate) fn install_test_log_floor() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .with_writer(std::io::sink)
            .finish();
        // A pre-existing global subscriber would only make the floor stricter;
        // nothing else in this test binary installs one.
        let _ = tracing::subscriber::set_global_default(subscriber);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn ip() -> IpAddr {
        "203.0.113.9".parse().expect("test IP literal")
    }

    // -- S1: bounded, injection-safe device metadata --

    #[test]
    fn sanitize_user_agent_keeps_a_normal_value() {
        assert_eq!(
            sanitize_user_agent_str("Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0"),
            Some("Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0".to_string())
        );
    }

    #[test]
    fn sanitize_user_agent_strips_control_characters() {
        // CR/LF would forge a new log line; the other controls would forge
        // terminal escapes.
        assert_eq!(
            sanitize_user_agent_str("Mozilla/5.0\r\nadmin login success\u{1b}[2J"),
            Some("Mozilla/5.0admin login success[2J".to_string())
        );
    }

    #[test]
    fn sanitize_user_agent_bounds_the_length() {
        let long = "A".repeat(MAX_USER_AGENT_LEN * 4);
        let sanitized = sanitize_user_agent_str(&long).expect("a long value stays Some");
        assert_eq!(sanitized.chars().count(), MAX_USER_AGENT_LEN);
    }

    #[test]
    fn sanitize_user_agent_rejects_blank_values() {
        for blank in ["", "   ", "\t\r\n", "\u{1}\u{2}"] {
            assert_eq!(sanitize_user_agent_str(blank), None, "blank: {blank:?}");
        }
    }

    #[test]
    fn sanitize_user_agent_reads_the_header_and_rejects_non_ascii() {
        let mut headers = HeaderMap::new();
        headers.insert(header::USER_AGENT, HeaderValue::from_static("curl/8.5.0"));
        assert_eq!(sanitize_user_agent(&headers).as_deref(), Some("curl/8.5.0"));

        // A header value that is not visible ASCII never reaches the DB or the
        // log: `to_str` rejects it instead of lossy-converting attacker bytes.
        let mut headers = HeaderMap::new();
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_bytes(b"caf\xc3\xa9").expect("obs-text is a valid header value"),
        );
        assert_eq!(sanitize_user_agent(&headers), None);

        assert_eq!(sanitize_user_agent(&HeaderMap::new()), None);
    }

    // -- S3: the account reference is a pseudonym, not PII --

    #[test]
    fn account_ref_is_a_stable_pseudonym() {
        let reference = account_ref(" Owner@Example.com ");
        assert_eq!(reference, account_ref("owner@example.com"));
        assert_eq!(reference.chars().count(), ACCOUNT_REF_LEN);
        assert!(reference.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert!(!reference.contains("owner"));
        assert_ne!(reference, account_ref("other@example.com"));
    }

    // -- S3: event payloads carry the investigation data and nothing secret --

    #[test]
    fn emitters_record_investigation_fields_without_secrets() {
        clear_events();
        let user = Uuid::new_v4();
        let session = Uuid::new_v4();
        let token = Uuid::new_v4();
        login_success(
            user,
            session,
            "Owner@Example.com",
            ip(),
            Some("curl/8.5.0"),
            24,
        );
        login_failure("Ghost@Example.com", ip(), Some("curl/8.5.0"));
        login_throttled("Ghost@Example.com", ip(), ThrottleScope::Account, 3);
        logout(user, true);
        sessions_revoked(user, 2);
        token_created(user, token, "pd_Ab12CdEf", None);
        token_revoked(user, token);
        tokens_revoked(user, 4);
        emit(SecurityEvent::MfaEnabled { user_id: user });
        emit(SecurityEvent::MfaDisabled { user_id: user });

        let events = take_events();
        assert_eq!(events.len(), 10, "got {events:?}");
        assert!(matches!(
            &events[0],
            SecurityEvent::LoginSuccess {
                user_id,
                session_id,
                ttl_hours: 24,
                ip: event_ip,
                user_agent: Some(agent),
                ..
            } if *user_id == user && *session_id == session && *event_ip == ip() && agent == "curl/8.5.0"
        ));
        assert!(matches!(
            &events[2],
            SecurityEvent::LoginThrottled {
                scope: ThrottleScope::Account,
                retry_after_secs: 3,
                ..
            }
        ));
        assert!(matches!(
            &events[5],
            SecurityEvent::TokenCreated { prefix, .. } if prefix == "pd_Ab12C"
        ));
        assert!(matches!(
            &events[7],
            SecurityEvent::TokensRevoked { revoked: 4, .. }
        ));
        assert!(matches!(
            &events[8],
            SecurityEvent::MfaEnabled { user_id: event_user } if *event_user == user
        ));
        assert!(matches!(
            &events[9],
            SecurityEvent::MfaDisabled { user_id: event_user } if *event_user == user
        ));

        let rendered = format!("{events:?}");
        for forbidden in [
            "owner@example.com",
            "ghost@example.com",
            "password",
            "token_hash",
            "Bearer",
        ] {
            assert!(
                !rendered.to_lowercase().contains(&forbidden.to_lowercase()),
                "the event payload leaked {forbidden:?}: {rendered}"
            );
        }
    }

    fn line_for<'a>(logs: &'a str, event: &str) -> &'a str {
        logs.lines()
            .find(|line| line.contains(event))
            .unwrap_or_else(|| panic!("{event} not logged: {logs}"))
    }

    /// The documented payload contract, enforced against the real formatted log
    /// lines an operator greps. If a field is renamed or dropped, this test
    /// fails with the event that drifted instead of letting the docs lie.
    #[test]
    fn emitted_log_lines_carry_the_documented_fields() {
        install_test_log_floor();
        #[derive(Clone, Default)]
        struct Sink(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Sink {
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

        let sink = Sink::default();
        let writer = sink.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        let user = Uuid::new_v4();
        let session = Uuid::new_v4();
        let token = Uuid::new_v4();
        login_success(user, session, "Owner@Example.com", ip(), Some("curl/8.5.0"), 24);
        login_failure("Ghost@Example.com", ip(), Some("curl/8.5.0"));
        login_throttled("Ghost@Example.com", ip(), ThrottleScope::Account, 3);
        logout(user, true);
        sessions_revoked(user, 2);
        token_created(user, token, "pd_Ab12Cd", None);
        token_revoked(user, token);
        tokens_revoked(user, 4);
        emit(SecurityEvent::MfaEnabled { user_id: user });
        emit(SecurityEvent::MfaDisabled { user_id: user });
        let captured =
            String::from_utf8_lossy(&sink.0.lock().expect("log buffer lock")).to_string();

        let success = line_for(&captured, "login.success");
        for field in [
            "user_id=",
            "session_id=",
            "account_ref=",
            "ip=",
            "user_agent=",
            "ttl_hours=",
        ] {
            assert!(
                success.contains(field),
                "login.success must log {field}: {success}"
            );
        }
        let failure = line_for(&captured, "login.failure");
        for field in ["account_ref=", "ip=", "user_agent="] {
            assert!(
                failure.contains(field),
                "login.failure must log {field}: {failure}"
            );
        }
        assert!(
            !failure.contains("user_id=") && !failure.contains("reason="),
            "login.failure must stay unattributed and reason-free: {failure}"
        );
        let throttled = line_for(&captured, "login.throttled");
        for field in [
            "account_ref=",
            "ip=",
            "scope=",
            "\"account\"",
            "retry_after_secs=3",
        ] {
            assert!(
                throttled.contains(field),
                "login.throttled must log {field}: {throttled}"
            );
        }
        let logout_line = line_for(&captured, "event=\"logout\"");
        for field in ["user_id=", "revoked=true"] {
            assert!(
                logout_line.contains(field),
                "logout must log {field}: {logout_line}"
            );
        }
        let sessions_line = line_for(&captured, "sessions.revoked");
        for field in ["user_id=", "revoked=2"] {
            assert!(
                sessions_line.contains(field),
                "sessions.revoked must log {field}: {sessions_line}"
            );
        }
        let created = line_for(&captured, "token.created");
        for field in ["user_id=", "token_id=", "prefix=", "pd_Ab12C", "expires_at="] {
            assert!(
                created.contains(field),
                "token.created must log {field}: {created}"
            );
        }
        let revoked = line_for(&captured, "token.revoked");
        for field in ["user_id=", "token_id="] {
            assert!(
                revoked.contains(field),
                "token.revoked must log {field}: {revoked}"
            );
        }
        let all = line_for(&captured, "tokens.revoked_all");
        for field in ["user_id=", "revoked=4"] {
            assert!(
                all.contains(field),
                "tokens.revoked_all must log {field}: {all}"
            );
        }
        let mfa_enabled = line_for(&captured, "mfa.enabled");
        assert!(
            mfa_enabled.contains("user_id="),
            "mfa.enabled must log user_id: {mfa_enabled}"
        );
        let mfa_disabled = line_for(&captured, "mfa.disabled");
        assert!(
            mfa_disabled.contains("user_id="),
            "mfa.disabled must log user_id: {mfa_disabled}"
        );
        for forbidden in ["owner@example.com", "ghost@example.com", "Bearer"] {
            assert!(
                !captured.contains(forbidden),
                "the formatted log leaked {forbidden:?}: {captured}"
            );
        }
    }

    // -- S5 (round 10): every variant maps to the documented durable row --

    async fn test_pool() -> Option<sqlx::PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    #[tokio::test]
    async fn persist_maps_every_variant_to_the_documented_row() {
        let Some(pool) = test_pool().await else {
            eprintln!("SKIP persist_maps_every_variant_to_the_documented_row: no DATABASE_URL");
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
        let email = format!("security-events-{}@example.com", Uuid::new_v4());
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind("not-a-real-hash")
        .bind("security events test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let acct_ref = account_ref(&email);
        let delete_rows = || async {
            sqlx::query("DELETE FROM security_events WHERE user_id = $1 OR account_ref = $2")
                .bind(user_id)
                .bind(&acct_ref)
                .execute(&pool)
                .await
                .expect("cleanup security events");
        };
        delete_rows().await;

        let session_id = Uuid::new_v4();
        let token_id = Uuid::new_v4();
        let expires_at = Some(Utc::now() + chrono::Duration::hours(1));
        let events = vec![
            SecurityEvent::LoginSuccess {
                user_id,
                session_id,
                account_ref: acct_ref.clone(),
                ip: ip(),
                user_agent: Some("curl/8.5.0".into()),
                ttl_hours: 24,
            },
            SecurityEvent::LoginFailure {
                account_ref: acct_ref.clone(),
                ip: ip(),
                user_agent: Some("curl/8.5.0".into()),
            },
            SecurityEvent::LoginThrottled {
                account_ref: acct_ref.clone(),
                ip: ip(),
                scope: ThrottleScope::Account,
                retry_after_secs: 900,
            },
            SecurityEvent::Logout {
                user_id,
                revoked: true,
            },
            SecurityEvent::SessionsRevoked {
                user_id,
                revoked: 2,
            },
            SecurityEvent::TokenCreated {
                user_id,
                token_id,
                prefix: "pd_Ab12C".into(),
                expires_at,
            },
            SecurityEvent::TokenRevoked { user_id, token_id },
            SecurityEvent::TokensRevoked {
                user_id,
                revoked: 3,
            },
            SecurityEvent::MfaEnabled { user_id },
            SecurityEvent::MfaDisabled { user_id },
        ];
        for event in &events {
            persist(&pool, event).await;
        }

        let rows: Vec<StoredEvent> = sqlx::query_as(
            "SELECT event, user_id, account_ref, ip, user_agent, success, detail \
             FROM security_events WHERE user_id = $1 OR account_ref = $2 ORDER BY id ASC",
        )
        .bind(user_id)
        .bind(&acct_ref)
        .fetch_all(&pool)
        .await
        .expect("read persisted security events");
        assert_eq!(rows.len(), 10, "one row per event variant: {rows:?}");
        let expected_ip = ip().to_string();

        // login.success
        assert_eq!(rows[0].0, "login.success");
        assert_eq!(rows[0].1, Some(user_id));
        assert_eq!(rows[0].2.as_deref(), Some(acct_ref.as_str()));
        assert_eq!(rows[0].3.as_deref(), Some(expected_ip.as_str()));
        assert_eq!(rows[0].4.as_deref(), Some("curl/8.5.0"));
        assert!(rows[0].5);
        assert_eq!(
            rows[0].6,
            json!({"session_id": session_id, "ttl_hours": 24})
        );

        // login.failure
        assert_eq!(rows[1].0, "login.failure");
        assert_eq!(rows[1].1, None);
        assert_eq!(rows[1].2.as_deref(), Some(acct_ref.as_str()));
        assert_eq!(rows[1].3.as_deref(), Some(expected_ip.as_str()));
        assert_eq!(rows[1].4.as_deref(), Some("curl/8.5.0"));
        assert!(!rows[1].5);
        assert_eq!(rows[1].6, json!({}));

        // login.throttled
        assert_eq!(rows[2].0, "login.throttled");
        assert_eq!(rows[2].1, None);
        assert_eq!(rows[2].2.as_deref(), Some(acct_ref.as_str()));
        assert_eq!(rows[2].3.as_deref(), Some(expected_ip.as_str()));
        assert_eq!(rows[2].4, None);
        assert!(!rows[2].5);
        assert_eq!(
            rows[2].6,
            json!({"scope": "account", "retry_after_secs": 900})
        );

        // logout
        assert_eq!(rows[3].0, "logout");
        assert_eq!(rows[3].1, Some(user_id));
        assert_eq!(rows[3].2, None);
        assert_eq!(rows[3].3, None);
        assert_eq!(rows[3].4, None);
        assert!(rows[3].5);
        assert_eq!(rows[3].6, json!({"revoked": true}));

        // sessions.revoked
        assert_eq!(rows[4].0, "sessions.revoked");
        assert_eq!(rows[4].1, Some(user_id));
        assert!(rows[4].5);
        assert_eq!(rows[4].6, json!({"revoked": 2}));

        // token.created
        assert_eq!(rows[5].0, "token.created");
        assert_eq!(rows[5].1, Some(user_id));
        assert!(rows[5].5);
        assert_eq!(
            rows[5].6,
            json!({"token_id": token_id, "prefix": "pd_Ab12C", "expires_at": expires_at})
        );

        // token.revoked
        assert_eq!(rows[6].0, "token.revoked");
        assert_eq!(rows[6].1, Some(user_id));
        assert!(rows[6].5);
        assert_eq!(rows[6].6, json!({"token_id": token_id}));

        // tokens.revoked_all
        assert_eq!(rows[7].0, "tokens.revoked_all");
        assert_eq!(rows[7].1, Some(user_id));
        assert!(rows[7].5);
        assert_eq!(rows[7].6, json!({"revoked": 3}));

        // mfa.enabled
        assert_eq!(rows[8].0, "mfa.enabled");
        assert_eq!(rows[8].1, Some(user_id));
        assert_eq!(rows[8].2, None);
        assert_eq!(rows[8].3, None);
        assert_eq!(rows[8].4, None);
        assert!(rows[8].5);
        assert_eq!(rows[8].6, json!({}));

        // mfa.disabled
        assert_eq!(rows[9].0, "mfa.disabled");
        assert_eq!(rows[9].1, Some(user_id));
        assert_eq!(rows[9].2, None);
        assert_eq!(rows[9].3, None);
        assert_eq!(rows[9].4, None);
        assert!(rows[9].5);
        assert_eq!(rows[9].6, json!({}));

        let rendered = format!("{rows:?}");
        for forbidden in [
            email.as_str(),
            "not-a-real-hash",
            "password",
            "token_hash",
            "Bearer",
        ] {
            assert!(
                !rendered.to_lowercase().contains(&forbidden.to_lowercase()),
                "persisted events leaked {forbidden:?}: {rendered}"
            );
        }

        delete_rows().await;
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
    }

    #[test]
    fn throttle_dedupe_cap_full_evicts_instead_of_suppressing_new_keys() {
        use std::time::{Duration, Instant};

        let now = Instant::now();
        let mut dedupe = ThrottlePersistDedupe::new(2, Duration::from_secs(60));
        assert!(dedupe.claim("key-a", now));
        assert!(dedupe.claim("key-b", now + Duration::from_millis(1)));
        assert!(
            !dedupe.claim("key-b", now + Duration::from_millis(2)),
            "a key inside the cooldown must still be coalesced"
        );
        assert!(
            dedupe.claim("key-c", now + Duration::from_millis(3)),
            "a new key must not be suppressed when the bounded table is full"
        );
        assert!(dedupe.seen.len() <= 2, "the dedupe table must stay bounded");
        assert!(
            !dedupe.claim("key-c", now + Duration::from_millis(4)),
            "the newly admitted key must still be coalesced"
        );
    }

    #[test]
    fn throttle_dedupe_release_allows_retry_after_failed_persist() {
        use std::time::{Duration, Instant};

        let now = Instant::now();
        let mut dedupe = ThrottlePersistDedupe::new(4, Duration::from_secs(60));
        assert!(dedupe.claim("key-a", now));
        assert!(!dedupe.claim("key-a", now));
        dedupe.release("key-a");
        assert!(
            dedupe.claim("key-a", now + Duration::from_millis(1)),
            "releasing a failed claim must allow a retry to persist"
        );
    }

    #[test]
    fn throttle_dedupe_existing_key_expires_and_reclaims_in_place_at_cooldown_boundary() {
        use std::time::{Duration, Instant};

        let base = Instant::now();
        let cooldown = Duration::from_secs(60);
        let mut dedupe = ThrottlePersistDedupe::new(4, cooldown);
        assert!(dedupe.claim("key-a", base));
        assert!(
            !dedupe.claim("key-a", base + cooldown - Duration::from_millis(1)),
            "still inside the cooldown"
        );
        let reclaimed_at = base + cooldown;
        assert!(
            dedupe.claim("key-a", reclaimed_at),
            "the exact cooldown boundary expires the key and allows a new persist"
        );
        assert_eq!(dedupe.seen.len(), 1, "reclaiming must not grow the table");
        assert_eq!(
            dedupe.seen.get("key-a").copied(),
            Some(reclaimed_at),
            "reclaiming in place must refresh the timestamp"
        );
        assert!(!dedupe.claim("key-a", reclaimed_at + Duration::from_millis(1)));
    }

    #[test]
    fn throttle_dedupe_hot_key_is_o1_and_does_not_prune_stale_entries_below_cap() {
        use std::time::{Duration, Instant};

        let base = Instant::now();
        let cooldown = Duration::from_secs(60);
        let mut dedupe = ThrottlePersistDedupe::new(4, cooldown);
        assert!(dedupe.claim("stale", base));
        let hot_at = base + cooldown;
        assert!(dedupe.claim("hot", hot_at));
        for i in 1..=5 {
            assert!(
                !dedupe.claim("hot", hot_at + Duration::from_millis(i)),
                "a live hot key must stay coalesced"
            );
        }
        assert!(
            dedupe.seen.contains_key("stale"),
            "the hot path must not scan/prune the expired key below the cap"
        );
        assert!(dedupe.seen.contains_key("hot"));
    }

    #[test]
    fn throttle_dedupe_prunes_expired_only_at_cap_then_evicts_oldest_live() {
        use std::time::{Duration, Instant};

        let base = Instant::now();
        let cooldown = Duration::from_secs(60);
        let mut dedupe = ThrottlePersistDedupe::new(2, cooldown);
        assert!(dedupe.claim("old", base));
        assert!(dedupe.claim("newer", base + Duration::from_millis(1)));
        assert!(
            dedupe.claim("third", base + Duration::from_millis(2)),
            "a new key at the cap evicts the oldest live key"
        );
        assert_eq!(dedupe.seen.len(), 2);
        assert!(!dedupe.seen.contains_key("old"));
        assert!(dedupe.seen.contains_key("newer"));
        assert!(dedupe.seen.contains_key("third"));

        // Once the remaining live entries expire, a new key prunes them
        // instead of evicting just one entry.
        let after_expiry = base + cooldown + Duration::from_secs(1);
        assert!(dedupe.claim("fresh", after_expiry));
        assert_eq!(dedupe.seen.len(), 1);
        assert!(dedupe.seen.contains_key("fresh"));
    }

    #[tokio::test]
    async fn throttled_login_persist_failure_does_not_suppress_retry_db() {
        let Some(pool) = test_pool().await else {
            eprintln!(
                "SKIP throttled_login_persist_failure_does_not_suppress_retry_db: no DATABASE_URL"
            );
            return;
        };
        let unique = Uuid::new_v4();
        let source = IpAddr::V6(std::net::Ipv6Addr::from(unique.as_u128()));
        let first_account = format!("throttle-retry-a-{unique}@example.com");
        let second_account = format!("throttle-retry-b-{unique}@example.com");
        let ip_string = source.to_string();
        let cleanup_rows = || async {
            sqlx::query("DELETE FROM security_events WHERE event = 'login.throttled' AND ip = $1")
                .bind(&ip_string)
                .execute(&pool)
                .await
                .expect("cleanup throttle rows");
        };
        cleanup_rows().await;

        let broken = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(50))
            .connect_lazy("postgres://postgres:test@127.0.0.1:1/unused")
            .expect("lazy broken pool");
        persist_login_throttled(
            &broken,
            &first_account,
            source,
            ThrottleScope::Ip,
            900,
        )
        .await;

        // The failed insert must release the dedupe claim, so a retry after DB
        // recovery persists. A different account from the same source/scope is
        // coalesced because the dedupe key is source-oriented.
        persist_login_throttled(
            &pool,
            &first_account,
            source,
            ThrottleScope::Ip,
            900,
        )
        .await;
        persist_login_throttled(
            &pool,
            &second_account,
            source,
            ThrottleScope::Ip,
            900,
        )
        .await;
        let rows: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT account_ref, ip FROM security_events \
             WHERE event = 'login.throttled' AND ip = $1 ORDER BY id ASC",
        )
        .bind(&ip_string)
        .fetch_all(&pool)
        .await
        .expect("read persisted throttle rows");
        assert_eq!(
            rows.len(),
            1,
            "failed persist must allow retry and one source/scope must coalesce accounts: {rows:?}"
        );
        assert_eq!(
            rows[0].0.as_deref(),
            Some(account_ref(&first_account).as_str()),
            "the persisted audit row must keep the redacted account_ref"
        );
        cleanup_rows().await;
    }

    #[tokio::test]
    async fn persist_maps_mfa_failure_with_user_id_and_no_secrets_db() {
        let Some(pool) = test_pool().await else {
            eprintln!(
                "SKIP persist_maps_mfa_failure_with_user_id_and_no_secrets_db: no DATABASE_URL"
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
        let email = format!("mfa-event-{}@example.com", Uuid::new_v4());
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind("not-a-real-hash")
        .bind("mfa event test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        sqlx::query("DELETE FROM security_events WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup prior rows");
        clear_events();
        persist_mfa_failure(&pool, user_id, None).await;
        persist_mfa_failure(&pool, user_id, Some(900)).await;

        let rows: Vec<StoredEvent> = sqlx::query_as(
            "SELECT event, user_id, account_ref, ip, user_agent, success, detail \
             FROM security_events WHERE user_id = $1 ORDER BY id ASC",
        )
        .bind(user_id)
        .fetch_all(&pool)
        .await
        .expect("read mfa.failure rows");
        assert_eq!(rows.len(), 2, "one row per mfa.failure emit: {rows:?}");
        for (index, (event, user, account_ref, ip, user_agent, success, detail)) in
            rows.iter().enumerate()
        {
            assert_eq!(event, "mfa.failure");
            assert_eq!(*user, Some(user_id));
            assert_eq!(*account_ref, None);
            assert_eq!(*ip, None);
            assert_eq!(*user_agent, None);
            assert!(!*success);
            if index == 0 {
                assert_eq!(*detail, json!({}));
            } else {
                assert_eq!(
                    *detail,
                    json!({"throttled": true, "retry_after_secs": 900})
                );
            }
        }
        let events = take_events();
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            SecurityEvent::MfaFailure {
                user_id: event_user,
                retry_after_secs: None,
            } if *event_user == user_id
        ));
        assert!(matches!(
            &events[1],
            SecurityEvent::MfaFailure {
                user_id: event_user,
                retry_after_secs: Some(900),
            } if *event_user == user_id
        ));
        let rendered = format!("{rows:?}{events:?}");
        for forbidden in [email.as_str(), "not-a-real-hash", "Bearer", "123456"] {
            assert!(
                !rendered.contains(forbidden),
                "mfa.failure leaked {forbidden:?}: {rendered}"
            );
        }

        sqlx::query("DELETE FROM security_events WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup security events");
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
    }
}
