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
//! - `tokens.revoked_all`: `user_id`, `revoked` (tokens closed).
//!
//! Limitations (documented on purpose, not a complete audit solution):
//!
//! - events are **not durable**: they go to the process `tracing` log only.
//!   There is no database write, no shipping and no retention here, so a
//!   restart/redeploy loses anything the sink had not already shipped.
//!   `backend/migrations/0017_mcp_audit_log.sql` exists in the repository, but
//!   its own header marks it pending owner decision (not applied to
//!   production) and it is an MCP tool-audit table, not auth security events:
//!   it is not a durable store for this module even if it were applied;
//! - events capture what the application observes. A trial-verified audit
//!   trail needs clock-synchronized hosts, a retained sink and the owner's
//!   retention decision;
//! - none of these events can prove a login is legitimate, only what the
//!   server saw (source address, bounded client string, account pseudonym).

use std::net::IpAddr;

use axum::http::{header, HeaderMap};
use chrono::{DateTime, Utc};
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
}

pub fn login_success(
    user_id: Uuid,
    session_id: Uuid,
    account: &str,
    ip: IpAddr,
    user_agent: Option<&str>,
    ttl_hours: i64,
) {
    emit(SecurityEvent::LoginSuccess {
        user_id,
        session_id,
        account_ref: account_ref(account),
        ip,
        user_agent: user_agent.map(str::to_string),
        ttl_hours,
    });
}

pub fn login_failure(account: &str, ip: IpAddr, user_agent: Option<&str>) {
    emit(SecurityEvent::LoginFailure {
        account_ref: account_ref(account),
        ip,
        user_agent: user_agent.map(str::to_string),
    });
}

pub fn login_throttled(account: &str, ip: IpAddr, scope: ThrottleScope, retry_after_secs: u64) {
    emit(SecurityEvent::LoginThrottled {
        account_ref: account_ref(account),
        ip,
        scope,
        retry_after_secs,
    });
}

pub fn logout(user_id: Uuid, revoked: bool) {
    emit(SecurityEvent::Logout { user_id, revoked });
}

pub fn sessions_revoked(user_id: Uuid, revoked: u64) {
    emit(SecurityEvent::SessionsRevoked { user_id, revoked });
}

pub fn token_created(
    user_id: Uuid,
    token_id: Uuid,
    prefix: &str,
    expires_at: Option<DateTime<Utc>>,
) {
    emit(SecurityEvent::TokenCreated {
        user_id,
        token_id,
        // Defence in depth: even the display prefix is re-bounded here, so a
        // future caller cannot log a whole secret through this field.
        prefix: prefix.chars().take(8).collect(),
        expires_at,
    });
}

pub fn token_revoked(user_id: Uuid, token_id: Uuid) {
    emit(SecurityEvent::TokenRevoked { user_id, token_id });
}

pub fn tokens_revoked(user_id: Uuid, revoked: u64) {
    emit(SecurityEvent::TokensRevoked { user_id, revoked });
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

        let events = take_events();
        assert_eq!(events.len(), 8, "got {events:?}");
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
        for forbidden in ["owner@example.com", "ghost@example.com", "Bearer"] {
            assert!(
                !captured.contains(forbidden),
                "the formatted log leaked {forbidden:?}: {captured}"
            );
        }
    }
}
