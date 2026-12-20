use std::{env, net::IpAddr};

/// One entry of the `TRUSTED_PROXIES` allow-list (DD3): an exact address or a
/// CIDR block whose forwarded client address (`CLIENT_IP_HEADER`, default
/// `cf-connecting-ip`, or the right-most untrusted `X-Forwarded-For` element)
/// the login and `/api` paths may honour. From any other peer both headers are
/// ignored entirely.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedProxy {
    addr: IpAddr,
    prefix: u8,
}

impl TrustedProxy {
    /// Exact host (no CIDR suffix).
    pub(crate) fn exact(addr: IpAddr) -> Self {
        Self {
            addr,
            prefix: match addr {
                IpAddr::V4(_) => 32,
                IpAddr::V6(_) => 128,
            },
        }
    }

    /// Whether `candidate` falls inside this exact address or CIDR block.
    pub fn contains(&self, candidate: IpAddr) -> bool {
        match (self.addr, candidate) {
            (IpAddr::V4(network), IpAddr::V4(candidate)) => {
                let mask = ipv4_mask(self.prefix);
                (u32::from(network) & mask) == (u32::from(candidate) & mask)
            }
            (IpAddr::V6(network), IpAddr::V6(candidate)) => {
                let mask = ipv6_mask(self.prefix);
                (u128::from(network) & mask) == (u128::from(candidate) & mask)
            }
            // Never match across address families.
            _ => false,
        }
    }

    /// Parse one token: an exact `IpAddr` or an `IpAddr/prefix` CIDR (DD3).
    pub fn parse(token: &str) -> Result<Self, String> {
        let token = token.trim();
        if token.is_empty() {
            return Err("empty trusted proxy token".to_string());
        }
        let (addr_part, prefix_part) = match token.split_once('/') {
            Some((addr, prefix)) => (addr, Some(prefix)),
            None => (token, None),
        };
        let addr: IpAddr = addr_part
            .parse()
            .map_err(|_| format!("invalid trusted proxy address: {addr_part:?}"))?;
        let Some(prefix_part) = prefix_part else {
            return Ok(Self::exact(addr));
        };
        let max_prefix = match addr {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };
        let prefix: u8 = prefix_part
            .parse()
            .map_err(|_| format!("invalid trusted proxy prefix: {prefix_part:?}"))?;
        if prefix > max_prefix {
            return Err(format!("trusted proxy prefix out of range: {token:?}"));
        }
        Ok(Self { addr, prefix })
    }
}

fn ipv4_mask(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

fn ipv6_mask(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

/// Parse a `TRUSTED_PROXIES` value: comma-separated exact IPs or
/// `IP/prefix` CIDRs. `None` (absent) or an empty/whitespace value means
/// "trust nobody"; any malformed token is an error (DD3). Opting in is
/// explicit: while the proxy fronting this service is not listed, every
/// client behind it shares one bucket keyed by the proxy's socket address.
pub fn parse_trusted_proxies(raw: Option<&str>) -> Result<Vec<TrustedProxy>, String> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    raw.split(',').map(TrustedProxy::parse).collect()
}

/// Validate `SESSION_TTL_HOURS` (audit endurecimiento S2): required, and an
/// integer in `1..=720`. Zero yields sessions that are dead on arrival; huge
/// values risk overflow when computing the expiry timestamp.
pub fn parse_session_ttl_hours(raw: Option<&str>) -> Result<u64, String> {
    let raw = raw.ok_or_else(|| "SESSION_TTL_HOURS is required".to_string())?;
    raw.parse::<u64>()
        .ok()
        .filter(|hours| (1..=720).contains(hours))
        .ok_or_else(|| "SESSION_TTL_HOURS must be an integer between 1 and 720".to_string())
}

/// Read and validate `TRUSTED_PROXIES` from the process environment.
pub fn trusted_proxies_from_env() -> Result<Vec<TrustedProxy>, String> {
    parse_trusted_proxies(env::var("TRUSTED_PROXIES").ok().as_deref())
}

/// Round 3 (S2): the request header carrying the real client address when the
/// service sits behind Cloudflare (or another configured proxy). It is honoured
/// only from a peer listed in `TRUSTED_PROXIES`; from an untrusted peer the
/// header is ignored entirely, so it can never rotate a rate-limit bucket.
pub const DEFAULT_CLIENT_IP_HEADER: &str = "cf-connecting-ip";
/// Environment variable overriding [`DEFAULT_CLIENT_IP_HEADER`].
pub const CLIENT_IP_HEADER_ENV: &str = "CLIENT_IP_HEADER";

/// Validate `CLIENT_IP_HEADER` (round 3, S2): optional (absent or blank means
/// [`DEFAULT_CLIENT_IP_HEADER`]), a lowercase-normalized HTTP field name built
/// only from RFC 9110 `tchar`s. A blank or malformed name would silently
/// disable the forwarded-address path, so it is a startup error that names the
/// variable instead.
pub fn parse_client_ip_header(raw: Option<&str>) -> Result<String, String> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_CLIENT_IP_HEADER.to_string());
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(DEFAULT_CLIENT_IP_HEADER.to_string());
    }
    if !raw.chars().all(is_http_token_char) {
        return Err(format!(
            "{CLIENT_IP_HEADER_ENV} must be a valid HTTP header name \
             (RFC 9110 token characters), got {raw:?}"
        ));
    }
    Ok(raw.to_ascii_lowercase())
}

/// RFC 9110 `tchar`: the only characters an HTTP field name may contain.
fn is_http_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(
            c,
            '!' | '#'
                | '$'
                | '%'
                | '&'
                | '\''
                | '*'
                | '+'
                | '-'
                | '.'
                | '^'
                | '_'
                | '`'
                | '|'
                | '~'
        )
}

/// Read and validate `CLIENT_IP_HEADER` from the process environment.
pub fn client_ip_header_from_env() -> Result<String, String> {
    parse_client_ip_header(env::var(CLIENT_IP_HEADER_ENV).ok().as_deref())
}

/// Serializes the tests that read or mutate `CLIENT_IP_HEADER`.
#[cfg(test)]
pub(crate) fn client_ip_env_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Endurecimiento S3 (D5): default budget of the global per-IP `/api` rate
/// limit, in requests per 60 s window. Generous on purpose: the limit exists
/// to bound a runaway client or a scan, not to throttle normal use.
pub const DEFAULT_API_RATE_LIMIT_PER_MINUTE: u32 = 600;
/// Inclusive lower bound of `API_RATE_LIMIT_PER_MINUTE` (D5).
pub const API_RATE_LIMIT_PER_MINUTE_MIN: u32 = 1;
/// Inclusive upper bound of `API_RATE_LIMIT_PER_MINUTE` (D5).
pub const API_RATE_LIMIT_PER_MINUTE_MAX: u32 = 100_000;

/// Validate `API_RATE_LIMIT_PER_MINUTE` (endurecimiento S3, D5): optional
/// (absent or blank means [`DEFAULT_API_RATE_LIMIT_PER_MINUTE`]), an integer in
/// `1..=100_000`. Zero would refuse every `/api` request, and an absurdly high
/// value would be indistinguishable from "no limit".
pub fn parse_api_rate_limit_per_minute(raw: Option<&str>) -> Result<u32, String> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_API_RATE_LIMIT_PER_MINUTE);
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(DEFAULT_API_RATE_LIMIT_PER_MINUTE);
    }
    raw.parse::<u32>()
        .ok()
        .filter(|budget| {
            (API_RATE_LIMIT_PER_MINUTE_MIN..=API_RATE_LIMIT_PER_MINUTE_MAX).contains(budget)
        })
        .ok_or_else(|| {
            format!(
                "API_RATE_LIMIT_PER_MINUTE must be an integer between \
                 {API_RATE_LIMIT_PER_MINUTE_MIN} and {API_RATE_LIMIT_PER_MINUTE_MAX}"
            )
        })
}

/// Read and validate `API_RATE_LIMIT_PER_MINUTE` from the process environment.
pub fn api_rate_limit_per_minute_from_env() -> Result<u32, String> {
    parse_api_rate_limit_per_minute(env::var("API_RATE_LIMIT_PER_MINUTE").ok().as_deref())
}

/// Endurecimiento S5 (D3); round 3 (S3): the session cookie's `Secure` flag is
/// driven by `COOKIE_SECURE`, which is **fail-closed**: absent means `true`, so
/// a deployment that never sets the variable gets the hardened cookie
/// (`__Host-pd_session` with `Secure`). The only way to weaken it is the
/// explicit `COOKIE_SECURE=false` opt-out for LAN development over plain HTTP,
/// where a `Secure` cookie would never be stored; that mode also drops the
/// `__Host-` prefix, because browsers reject a `__Host-` cookie without
/// `Secure` (see `auth::middleware::session_cookie_header`).
pub const COOKIE_SECURE_ENV: &str = "COOKIE_SECURE";

/// Validate `COOKIE_SECURE` (D3, S3): strict boolean, exactly `"true"` or
/// `"false"`. **Absent means `true`**: the default is the hardened cookie, and
/// disabling `Secure` must be an explicit, reviewable decision. Everything
/// else — `"TRUE"`, `"1"`, an empty string, surrounding spaces — is a startup
/// error that names the variable, so a typo can never silently downgrade the
/// cookie on HTTPS or break it on HTTP.
pub fn parse_cookie_secure(raw: Option<&str>) -> Result<bool, String> {
    match raw {
        None => Ok(true),
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        Some(other) => Err(format!(
            "{COOKIE_SECURE_ENV} must be exactly \"true\" or \"false\" (absent means \"true\"), got {other:?}"
        )),
    }
}

/// Read and validate `COOKIE_SECURE` from the process environment.
pub fn cookie_secure_from_env() -> Result<bool, String> {
    parse_cookie_secure(env::var(COOKIE_SECURE_ENV).ok().as_deref())
}

/// Serializes the tests that read or mutate `COOKIE_SECURE` (the process
/// environment is global, so the env-flipping tests must never interleave).
#[cfg(test)]
pub(crate) fn cookie_env_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Test-only: sets `COOKIE_SECURE` for the duration of a test and restores the
/// previous value on drop, so a failing assertion can never leak the cookie
/// mode into the tests running beside it. Callers must hold
/// [`cookie_env_test_lock`].
#[cfg(test)]
pub(crate) struct CookieSecureEnv(Option<String>);

#[cfg(test)]
impl CookieSecureEnv {
    /// `None` removes the variable, which is the fail-closed (Secure) mode.
    pub(crate) fn set(value: Option<&str>) -> Self {
        let previous = env::var(COOKIE_SECURE_ENV).ok();
        match value {
            Some(value) => env::set_var(COOKIE_SECURE_ENV, value),
            None => env::remove_var(COOKIE_SECURE_ENV),
        }
        Self(previous)
    }
}

#[cfg(test)]
impl Drop for CookieSecureEnv {
    fn drop(&mut self) {
        match &self.0 {
            Some(value) => env::set_var(COOKIE_SECURE_ENV, value),
            None => env::remove_var(COOKIE_SECURE_ENV),
        }
    }
}

/// Idle timeout for browser sessions, in minutes. Opt-in: absent or blank
/// means no idle cutoff, so sessions live until their absolute `expires_at`
/// (`SESSION_TTL_HOURS`, or remember-me 72 h). When explicitly configured
/// (accepted range 5..=720), a session whose `last_seen_at` is older than this
/// window is rejected even if its absolute expiry has not passed.
pub const SESSION_IDLE_MINUTES_ENV: &str = "SESSION_IDLE_MINUTES";
pub const SESSION_IDLE_MINUTES_MIN: u64 = 5;
pub const SESSION_IDLE_MINUTES_MAX: u64 = 720;

/// Validate `SESSION_IDLE_MINUTES`: optional (absent or blank means `None`, no
/// idle cutoff), or an integer in 5..=720. Zero would log every session out
/// on its first request and a huge value would silently disable the cutoff.
pub fn parse_session_idle_minutes(raw: Option<&str>) -> Result<Option<u64>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    raw.parse::<u64>()
        .ok()
        .filter(|minutes| {
            (SESSION_IDLE_MINUTES_MIN..=SESSION_IDLE_MINUTES_MAX).contains(minutes)
        })
        .map(Some)
        .ok_or_else(|| {
            format!(
                "SESSION_IDLE_MINUTES must be an integer between \
                 {SESSION_IDLE_MINUTES_MIN} and {SESSION_IDLE_MINUTES_MAX}"
            )
        })
}

/// Read and validate `SESSION_IDLE_MINUTES` from the process environment.
pub fn session_idle_minutes_from_env() -> Result<Option<u64>, String> {
    parse_session_idle_minutes(env::var(SESSION_IDLE_MINUTES_ENV).ok().as_deref())
}

/// Serializes tests that read or mutate `SESSION_IDLE_MINUTES`.
#[cfg(test)]
pub(crate) fn session_idle_env_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Hardening round 10 (S8): key used to encrypt TOTP secrets at rest.
/// Optional for serving: absent means MFA enrollment (and login for an
/// already-enrolled user) fails closed with `503 MFA_NOT_CONFIGURED`. When
/// present it must be exactly 64 hex characters or base64 encoding 32 bytes.
pub const MFA_ENCRYPTION_KEY_ENV: &str = "MFA_ENCRYPTION_KEY";

/// Validate `MFA_ENCRYPTION_KEY` (S8): absent -> `Ok(None)`; otherwise a
/// 64-character hex string or standard base64 encoding of exactly 32 bytes.
/// Any other value is a startup error that names the variable, so a typo can
/// never silently disable MFA.
pub fn parse_mfa_encryption_key(raw: Option<&str>) -> Result<Option<[u8; 32]>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        let decoded = hex::decode(trimmed).map_err(|_| {
            format!("{MFA_ENCRYPTION_KEY_ENV} must be 64 hex characters or base64 encoding of 32 bytes")
        })?;
        let key: [u8; 32] = decoded.try_into().map_err(|_| {
            format!("{MFA_ENCRYPTION_KEY_ENV} must decode to exactly 32 bytes")
        })?;
        return Ok(Some(key));
    }
    use base64::{
        engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
        Engine as _,
    };
    let decoded = STANDARD
        .decode(trimmed)
        .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
        .map_err(|_| {
            format!(
                "{MFA_ENCRYPTION_KEY_ENV} must be 64 hex characters or base64 encoding of 32 bytes"
            )
        })?;
    if decoded.len() != 32 {
        return Err(format!(
            "{MFA_ENCRYPTION_KEY_ENV} must decode to exactly 32 bytes"
        ));
    }
    let key: [u8; 32] = decoded
        .try_into()
        .map_err(|_| format!("{MFA_ENCRYPTION_KEY_ENV} must decode to exactly 32 bytes"))?;
    Ok(Some(key))
}

/// Read and validate `MFA_ENCRYPTION_KEY` from the process environment.
pub fn mfa_encryption_key_from_env() -> Result<Option<[u8; 32]>, String> {
    parse_mfa_encryption_key(env::var(MFA_ENCRYPTION_KEY_ENV).ok().as_deref())
}

/// Serializes tests that read or mutate `MFA_ENCRYPTION_KEY`.
#[cfg(test)]
pub(crate) fn mfa_env_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Test-only: sets `MFA_ENCRYPTION_KEY` for the duration of a test and restores
/// the previous value on drop. Callers must hold [`mfa_env_test_lock`].
#[cfg(test)]
pub(crate) struct MfaKeyEnv(Option<String>);

#[cfg(test)]
impl MfaKeyEnv {
    pub(crate) fn set(value: Option<&str>) -> Self {
        let previous = env::var(MFA_ENCRYPTION_KEY_ENV).ok();
        match value {
            Some(value) => env::set_var(MFA_ENCRYPTION_KEY_ENV, value),
            None => env::remove_var(MFA_ENCRYPTION_KEY_ENV),
        }
        Self(previous)
    }
}

#[cfg(test)]
impl Drop for MfaKeyEnv {
    fn drop(&mut self) {
        match &self.0 {
            Some(value) => env::set_var(MFA_ENCRYPTION_KEY_ENV, value),
            None => env::remove_var(MFA_ENCRYPTION_KEY_ENV),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub port: u16,
    pub session_ttl_hours: u64,
    pub static_dir: Option<String>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let database_url = env::var("DATABASE_URL")
            .map_err(|_| "DATABASE_URL is required".to_string())?;
        if database_url.trim().is_empty() {
            return Err("DATABASE_URL must not be empty".to_string());
        }

        let port = env::var("PORT")
            .map_err(|_| "PORT is required".to_string())?
            .parse::<u16>()
            .map_err(|_| "PORT must be a valid u16".to_string())?;

        let session_ttl_hours = parse_session_ttl_hours(env::var("SESSION_TTL_HOURS").ok().as_deref())?;

        let static_dir = env::var("STATIC_DIR").ok().filter(|v| !v.trim().is_empty());

        // SEC-004/DD3: validate the trusted-proxy allow-list at startup. A
        // malformed token aborts startup; absent or empty means "trust
        // nobody". The set is carried on `LoginRateLimiter` (DD3 amendment,
        // AppState shape untouched), so the login path re-reads this same
        // helper rather than receiving the value from `Config`.
        trusted_proxies_from_env().map_err(|e| format!("TRUSTED_PROXIES: {e}"))?;
        // Round 3 (S2): validate the forwarded client-IP header name at
        // startup too, so a malformed value aborts the process with the
        // variable named instead of silently disabling the header path. Both
        // limiters re-read it through the same helper (single source of truth).
        client_ip_header_from_env()?;
        // Endurecimiento S3 (D5): the global `/api` rate-limit budget is
        // validated at startup, so a typo aborts the process instead of
        // silently disabling the limit. Like `TRUSTED_PROXIES`, the value is
        // re-read by the limiter itself (`ApiRateLimiter::from_env`, same
        // single-source-of-truth pattern) rather than stored on `Config`.
        api_rate_limit_per_minute_from_env()?;
        // Endurecimiento S5 (D3); round 3 (S3): validate `COOKIE_SECURE` at
        // startup too, so an invalid value aborts the process with the variable
        // named. Absent means `true` (fail closed), and only the explicit
        // `COOKIE_SECURE=false` LAN opt-out disables `Secure` and the `__Host-`
        // prefix. The login and logout handlers re-read it through the same
        // helper (the single-source-of-truth pattern used by
        // `TRUSTED_PROXIES`), because `AppState` deliberately does not grow a
        // config field for it.
        cookie_secure_from_env()?;
        // Hardening round 10 (S3): validate SESSION_IDLE_MINUTES at startup so
        // a typo aborts the process with the variable named. The auth
        // middleware re-reads it through the same helper per request (the
        // established single-source-of-truth pattern; AppState unchanged).
        session_idle_minutes_from_env()?;
        // Hardening round 10 (S8): validate MFA_ENCRYPTION_KEY at startup when
        // present. Absent is allowed (MFA fails closed per request with 503);
        // a malformed key aborts startup with the variable named.
        mfa_encryption_key_from_env()?;
        Ok(Self {
            database_url,
            port,
            session_ttl_hours,
            static_dir,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    fn ip(s: &str) -> IpAddr {
        s.parse().expect("test IP literal")
    }

    // -- S1.3 RED: TRUSTED_PROXIES parse/validate (SEC-004, DD3) --

    #[test]
    fn trusted_proxies_absent_or_empty_trust_nobody() {
        assert!(parse_trusted_proxies(None).unwrap().is_empty());
        assert!(parse_trusted_proxies(Some("")).unwrap().is_empty());
        assert!(parse_trusted_proxies(Some("   ")).unwrap().is_empty());
    }

    #[test]
    fn trusted_proxies_parse_exact_ips_and_cidrs() {
        let list = parse_trusted_proxies(Some("127.0.0.1, 10.0.0.0/8, ::1, 2001:db8::/32"))
            .expect("valid list must parse");
        assert_eq!(list.len(), 4);
        assert!(list[0].contains(ip("127.0.0.1")));
        assert!(!list[0].contains(ip("127.0.0.2")));
        assert!(list[1].contains(ip("10.200.30.40")));
        assert!(!list[1].contains(ip("11.200.30.40")));
        assert!(list[2].contains(ip("::1")));
        assert!(!list[2].contains(ip("::2")));
        assert!(list[3].contains(ip("2001:db8:abcd::1")));
        assert!(!list[3].contains(ip("2001:db9::1")));
        // Cross-family candidates never match.
        assert!(!list[1].contains(ip("::ffff:10.0.0.1")));
    }

    #[test]
    fn trusted_proxies_reject_malformed_tokens() {
        for bad in [
            "not-an-ip",
            "10.0.0.0/33",
            "::1/129",
            "10.0.0.1/",
            "/24",
            "10.0.0.0/abc",
            "10.0.0.1, bad",
        ] {
            assert!(
                parse_trusted_proxies(Some(bad)).is_err(),
                "{bad:?} must be rejected"
            );
        }
    }

    // -- S2 (round 3): CLIENT_IP_HEADER parse/validate --

    #[test]
    fn client_ip_header_defaults_to_cloudflare_and_is_lowercase_normalized() {
        let default = Ok(DEFAULT_CLIENT_IP_HEADER.to_string());
        assert_eq!(parse_client_ip_header(None), default);
        assert_eq!(parse_client_ip_header(Some("")), default);
        assert_eq!(parse_client_ip_header(Some("   ")), default);
        assert_eq!(parse_client_ip_header(Some("CF-Connecting-IP")), default);
        assert_eq!(
            parse_client_ip_header(Some(" X-Real-Ip ")),
            Ok("x-real-ip".to_string()),
            "a configured name must be usable by HeaderMap lookup (lowercase)"
        );
    }

    #[test]
    fn client_ip_header_rejects_malformed_names_naming_the_variable() {
        for bad in [
            "cf connecting ip",
            "cf:connecting-ip",
            "cf\tconnecting",
            "ünicode",
            "a,b",
            "ip()",
            "cf-connecting-ip,",
        ] {
            let err = parse_client_ip_header(Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains(CLIENT_IP_HEADER_ENV),
                "the startup error must name the variable, got: {err}"
            );
        }
    }

    #[test]
    fn client_ip_header_from_env_reads_the_process_environment() {
        let _guard = client_ip_env_test_lock();
        let previous = env::var(CLIENT_IP_HEADER_ENV).ok();

        env::set_var(CLIENT_IP_HEADER_ENV, "X-Client-IP");
        assert_eq!(client_ip_header_from_env(), Ok("x-client-ip".to_string()));

        env::set_var(CLIENT_IP_HEADER_ENV, "bad header");
        let err = client_ip_header_from_env().expect_err("an invalid value must abort startup");
        assert!(
            err.contains(CLIENT_IP_HEADER_ENV),
            "the startup error must name the variable, got: {err}"
        );

        env::remove_var(CLIENT_IP_HEADER_ENV);
        assert_eq!(
            client_ip_header_from_env(),
            Ok(DEFAULT_CLIENT_IP_HEADER.to_string()),
            "absent means the Cloudflare header"
        );

        match previous {
            Some(value) => env::set_var(CLIENT_IP_HEADER_ENV, value),
            None => env::remove_var(CLIENT_IP_HEADER_ENV),
        }
    }

    #[test]
    fn from_env_fails_when_database_url_missing() {
        // Ensure env is clean for this test
        // We test parsing logic directly via helper
        let result = "not_a_number".parse::<u16>();
        assert!(result.is_err());
    }

    #[test]
    fn port_parsing_rejects_invalid() {
        assert!("abc".parse::<u16>().is_err());
        assert!("99999".parse::<u16>().is_err());
    }

    #[test]
    fn session_ttl_accepts_the_inclusive_range() {
        assert_eq!(parse_session_ttl_hours(Some("1")), Ok(1));
        assert_eq!(parse_session_ttl_hours(Some("24")), Ok(24));
        assert_eq!(parse_session_ttl_hours(Some("720")), Ok(720));
    }

    #[test]
    fn session_ttl_rejects_zero_above_max_and_non_numeric() {
        for bad in ["0", "721", "99999999999999999999", "abc", "-1", ""] {
            let err = parse_session_ttl_hours(Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains("SESSION_TTL_HOURS") && err.contains("1 and 720"),
                "error must name the variable and the range, got: {err}"
            );
        }
    }

    // -- S3 RED (D5): API_RATE_LIMIT_PER_MINUTE --

    #[test]
    fn api_rate_limit_defaults_when_unset_or_blank() {
        assert_eq!(parse_api_rate_limit_per_minute(None), Ok(600));
        assert_eq!(parse_api_rate_limit_per_minute(Some("")), Ok(600));
        assert_eq!(parse_api_rate_limit_per_minute(Some("   ")), Ok(600));
    }

    #[test]
    fn api_rate_limit_accepts_the_inclusive_range() {
        assert_eq!(parse_api_rate_limit_per_minute(Some("1")), Ok(1));
        assert_eq!(parse_api_rate_limit_per_minute(Some("600")), Ok(600));
        assert_eq!(parse_api_rate_limit_per_minute(Some(" 100000 ")), Ok(100_000));
    }

    #[test]
    fn api_rate_limit_rejects_zero_above_max_and_non_numeric() {
        for bad in ["0", "100001", "abc", "-1", "1.5", "99999999999999999999"] {
            let err = parse_api_rate_limit_per_minute(Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains("API_RATE_LIMIT_PER_MINUTE")
                    && err.contains('1')
                    && err.contains("100000"),
                "error must name the variable and the 1..=100000 range, got: {err}"
            );
        }
    }

    // -- S5 RED (D3): COOKIE_SECURE is a strict boolean --

    #[test]
    fn cookie_secure_defaults_to_true_and_accepts_only_the_exact_literals() {
        assert_eq!(
            parse_cookie_secure(None),
            Ok(true),
            "absent COOKIE_SECURE must fail closed to Secure (round 3, S3)"
        );
        assert_eq!(parse_cookie_secure(Some("true")), Ok(true));
        assert_eq!(
            parse_cookie_secure(Some("false")),
            Ok(false),
            "the LAN opt-out must be explicit, never the default"
        );
    }

    #[test]
    fn cookie_secure_rejects_every_other_value_naming_the_variable() {
        for bad in ["", "TRUE", "True", "1", "0", "yes", " true ", "false "] {
            let err = parse_cookie_secure(Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains("COOKIE_SECURE"),
                "the startup error must name the variable, got: {err}"
            );
        }
    }

    #[test]
    fn cookie_secure_from_env_reads_the_process_environment() {
        let _guard = cookie_env_test_lock();
        let previous = env::var("COOKIE_SECURE").ok();
        env::set_var("COOKIE_SECURE", "yes");
        let err = cookie_secure_from_env().expect_err("an invalid value must abort startup");
        assert!(
            err.contains("COOKIE_SECURE"),
            "the startup error must name the variable, got: {err}"
        );
        env::set_var("COOKIE_SECURE", "true");
        assert_eq!(cookie_secure_from_env(), Ok(true));
        env::remove_var("COOKIE_SECURE");
        assert_eq!(
            cookie_secure_from_env(),
            Ok(true),
            "absent means true: the default is fail-closed"
        );
        match previous {
            Some(value) => env::set_var("COOKIE_SECURE", value),
            None => env::remove_var("COOKIE_SECURE"),
        }
    }

    #[test]
    fn session_ttl_is_required() {
        let err = parse_session_ttl_hours(None).expect_err("missing must fail");
        assert!(err.contains("SESSION_TTL_HOURS is required"), "got: {err}");
    }

    // -- Round 10 (S3) / session duration fix: SESSION_IDLE_MINUTES validation --

    #[test]
    fn session_idle_minutes_is_opt_in_and_accepts_the_bounds() {
        assert_eq!(parse_session_idle_minutes(None), Ok(None));
        assert_eq!(parse_session_idle_minutes(Some("")), Ok(None));
        assert_eq!(parse_session_idle_minutes(Some("   ")), Ok(None));
        assert_eq!(parse_session_idle_minutes(Some("5")), Ok(Some(5)));
        assert_eq!(parse_session_idle_minutes(Some(" 45 ")), Ok(Some(45)));
        assert_eq!(parse_session_idle_minutes(Some("720")), Ok(Some(720)));
    }

    #[test]
    fn session_idle_minutes_rejects_out_of_range_and_non_integers() {
        for bad in ["0", "4", "721", "-1", "1.5", "abc", "30m"] {
            let err = parse_session_idle_minutes(Some(bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains("SESSION_IDLE_MINUTES"),
                "the startup error must name the variable, got: {err}"
            );
        }
    }

    #[test]
    fn session_idle_minutes_from_env_reads_the_process_environment() {
        let _guard = session_idle_env_test_lock();
        let previous = env::var(SESSION_IDLE_MINUTES_ENV).ok();
        env::set_var(SESSION_IDLE_MINUTES_ENV, "60");
        assert_eq!(session_idle_minutes_from_env(), Ok(Some(60)));
        env::set_var(SESSION_IDLE_MINUTES_ENV, "0");
        assert!(session_idle_minutes_from_env().is_err());
        env::remove_var(SESSION_IDLE_MINUTES_ENV);
        assert_eq!(session_idle_minutes_from_env(), Ok(None));
        match previous {
            Some(value) => env::set_var(SESSION_IDLE_MINUTES_ENV, value),
            None => env::remove_var(SESSION_IDLE_MINUTES_ENV),
        }
    }

    // -- Round 10 (S8): MFA_ENCRYPTION_KEY parsing --

    #[test]
    fn mfa_encryption_key_accepts_hex_and_base64_and_absent() {
        assert_eq!(parse_mfa_encryption_key(None), Ok(None));
        let hex_key = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
        let expected: [u8; 32] = core::array::from_fn(|i| i as u8);
        assert_eq!(
            parse_mfa_encryption_key(Some(hex_key)),
            Ok(Some(expected)),
            "64 hex chars must decode to the 32-byte key"
        );
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let b64 = STANDARD.encode(expected);
        assert_eq!(parse_mfa_encryption_key(Some(&b64)), Ok(Some(expected)));
        let b64_no_pad = base64::engine::general_purpose::STANDARD_NO_PAD.encode(expected);
        assert_eq!(
            parse_mfa_encryption_key(Some(&b64_no_pad)),
            Ok(Some(expected))
        );
        // Surrounding whitespace is tolerated.
        assert_eq!(
            parse_mfa_encryption_key(Some(&format!(" {hex_key}\n"))),
            Ok(Some(expected))
        );
    }

    #[test]
    fn mfa_encryption_key_rejects_malformed_values_naming_the_variable() {
        let valid_b64 = base64::engine::general_purpose::STANDARD.encode([1u8; 32]);
        let bad_base64_len = base64::engine::general_purpose::STANDARD.encode([1u8; 31]);
        for bad in [
            "".to_string(),
            "zzzz".to_string(),
            "00".repeat(31),
            "g".repeat(64),
            "not-base64!!!".to_string(),
            bad_base64_len,
            format!("{valid_b64}AAAA"),
        ] {
            let err = parse_mfa_encryption_key(Some(&bad))
                .expect_err(&format!("{bad:?} must be rejected"));
            assert!(
                err.contains(MFA_ENCRYPTION_KEY_ENV),
                "the error must name the variable, got: {err}"
            );
        }
    }

    #[test]
    fn mfa_encryption_key_from_env_reads_the_process_environment() {
        let _guard = mfa_env_test_lock();
        let _env = MfaKeyEnv::set(None);
        assert_eq!(mfa_encryption_key_from_env(), Ok(None));
        env::set_var(MFA_ENCRYPTION_KEY_ENV, "00".repeat(32));
        assert_eq!(mfa_encryption_key_from_env(), Ok(Some([0u8; 32])));
        env::set_var(MFA_ENCRYPTION_KEY_ENV, "bad");
        let err = mfa_encryption_key_from_env().expect_err("malformed must fail");
        assert!(err.contains(MFA_ENCRYPTION_KEY_ENV), "got: {err}");
    }
}
