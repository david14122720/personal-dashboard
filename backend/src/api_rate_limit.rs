//! Endurecimiento S3 (D5, D6): a fixed-window, per-IP rate limit over the
//! whole `/api` subtree.
//!
//! Decided in `odd/tasks/endurecimiento-fase-2.md`: one window of 60 seconds
//! per resolved client IP, applied to every `/api` request (reads and the JSON
//! 404 fallback included) and never to `/health`, `/ready` or the static
//! files. The budget comes from `API_RATE_LIMIT_PER_MINUTE` (validated at
//! startup in [`crate::config`]) and defaults to 600. Over budget the
//! middleware answers `429` with a `Retry-After` header and
//! `{"error":"rate_limited"}`.
//!
//! The client key comes from the very same derivation the login limiter uses
//! ([`crate::routes::login::rate_limit_key`]), including its
//! `LOCAL_PEER_FALLBACK` for a request without connect info (the `oneshot`
//! harness). The forwarded client address is read from the configured
//! `CLIENT_IP_HEADER` (default `cf-connecting-ip`) or, failing that, from the
//! right-most untrusted `X-Forwarded-For` element; both are honoured only
//! behind a `TRUSTED_PROXIES` entry and a missing peer address is keyed as
//! `127.0.0.1`.
//!
//! D6: the state is in-process, which assumes a single replica. The map is
//! bounded exactly like `auth::rate_limit`'s login buckets: a hot existing key
//! is handled in place in O(1), expired windows are pruned lazily only when a
//! new key would exceed `MAX_KEYS`, and if the table is still at the cap the
//! least recently started window is evicted, so a flood of unique sources can
//! neither grow memory nor add per-request prune work without bound.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

use crate::{
    config::{
        api_rate_limit_per_minute_from_env, client_ip_header_from_env, TrustedProxy,
        DEFAULT_API_RATE_LIMIT_PER_MINUTE, DEFAULT_CLIENT_IP_HEADER,
    },
    routes::login::rate_limit_key,
};

/// Fixed window per client IP (D5): one minute.
pub const WINDOW: Duration = Duration::from_secs(60);
/// Hard ceiling for distinct addresses tracked by [`ApiRateLimiter`]. Mirrors
/// `auth::rate_limit::MAX_KEYS`: the map must never grow without bound.
pub const MAX_KEYS: usize = 4096;

/// Injectable time source. Production uses [`Instant::now`]; tests hand in a
/// manual clock so the 60 s window can be crossed without sleeping.
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// One client's budget inside its current window.
#[derive(Debug, Clone, Copy)]
struct Bucket {
    window_start: Instant,
    count: u32,
}

struct Inner {
    /// Poison recovery instead of panics (SEC-005): a poisoned lock must not
    /// turn every later request into a 500.
    buckets: Mutex<HashMap<IpAddr, Bucket>>,
    budget: u32,
    window: Duration,
    max_keys: usize,
    trusted_proxies: Vec<TrustedProxy>,
    /// Request header carrying the forwarded client address (round 3, S2).
    client_ip_header: String,
    clock: Clock,
}

/// Cloneable handle to the in-process per-IP budget (the `Arc` is shared by
/// every clone, so the router and the tests observe the same buckets).
#[derive(Clone)]
pub struct ApiRateLimiter {
    inner: Arc<Inner>,
}

impl ApiRateLimiter {
    /// Production constructor: `budget` requests per [`WINDOW`], at most
    /// [`MAX_KEYS`] tracked addresses, and the trusted-proxy set shared with
    /// the login limiter (both read the same already-validated
    /// `TRUSTED_PROXIES` value; see `LoginRateLimiter::new`).
    pub fn new(budget: u32) -> Self {
        Self::with_parts(
            budget,
            WINDOW,
            MAX_KEYS,
            crate::config::trusted_proxies_from_env().unwrap_or_default(),
            client_ip_header_from_env()
                .unwrap_or_else(|_| DEFAULT_CLIENT_IP_HEADER.to_string()),
            Arc::new(Instant::now),
        )
    }

    /// Budget straight from `API_RATE_LIMIT_PER_MINUTE`. `Config::from_env`
    /// already rejected an invalid value at startup, so a malformed one here
    /// can only be an environment mutated after boot: fall back to the
    /// documented default instead of disabling the limit.
    pub fn from_env() -> Self {
        let budget = api_rate_limit_per_minute_from_env()
            .unwrap_or(DEFAULT_API_RATE_LIMIT_PER_MINUTE);
        Self::new(budget)
    }

    fn with_parts(
        budget: u32,
        window: Duration,
        max_keys: usize,
        trusted_proxies: Vec<TrustedProxy>,
        client_ip_header: String,
        clock: Clock,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                buckets: Mutex::new(HashMap::new()),
                budget,
                window,
                max_keys,
                trusted_proxies,
                client_ip_header,
                clock,
            }),
        }
    }

    /// Trusted proxies whose forwarded client address may be honoured when
    /// deriving the per-IP key (empty means trust nobody).
    pub fn trusted_proxies(&self) -> &[TrustedProxy] {
        &self.inner.trusted_proxies
    }

    /// Header carrying the forwarded client address. It is only read when the
    /// socket peer is trusted; default `cf-connecting-ip`.
    pub fn client_ip_header(&self) -> &str {
        &self.inner.client_ip_header
    }

    /// Count one request for `ip`. `Ok(())` while the budget lasts; `Err(retry)`
    /// once it is spent, where `retry` is the time until the next window
    /// starts. A refused request is not counted again, so a client hammering
    /// the endpoint cannot extend its own lockout past the window.
    pub fn check(&self, ip: IpAddr) -> Result<(), Duration> {
        let now = (self.inner.clock)();
        let mut buckets = self.inner.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(bucket) = buckets.get_mut(&ip) {
            // Hot path O(1): an existing key is updated in place. An expired
            // window is reset in place, never triggering a full-map scan.
            if now.duration_since(bucket.window_start) >= self.inner.window {
                bucket.window_start = now;
                bucket.count = 0;
            }
            if bucket.count >= self.inner.budget {
                return Err((bucket.window_start + self.inner.window)
                    .saturating_duration_since(now));
            }
            bucket.count = bucket.count.saturating_add(1);
            return Ok(());
        }
        if buckets.len() >= self.inner.max_keys {
            // Lazy cap-only pruning: drop expired buckets only when a new key
            // would push the map past its cap. If the map is still full of
            // live windows, the victim is the least recently started window.
            // There is deliberately no "blocked keys are protected"
            // preference here: every tracked key is at most one window old,
            // and refusing to evict would let a flood of unique sources grow
            // the map unbounded.
            buckets.retain(|_, bucket| {
                now.duration_since(bucket.window_start) < self.inner.window
            });
            if buckets.len() >= self.inner.max_keys {
                let victim = buckets
                    .iter()
                    .min_by_key(|(_, bucket)| bucket.window_start)
                    .map(|(key, _)| *key);
                if let Some(victim) = victim {
                    buckets.remove(&victim);
                }
            }
        }
        let bucket = buckets
            .entry(ip)
            .or_insert(Bucket { window_start: now, count: 0 });
        if bucket.count >= self.inner.budget {
            return Err((bucket.window_start + self.inner.window).saturating_duration_since(now));
        }
        bucket.count = bucket.count.saturating_add(1);
        Ok(())
    }

    /// Test-only constructor: explicit budget, window and clock.
    #[cfg(test)]
    pub(crate) fn for_tests(budget: u32, window: Duration, clock: Clock) -> Self {
        Self::with_parts(
            budget,
            window,
            MAX_KEYS,
            Vec::new(),
            DEFAULT_CLIENT_IP_HEADER.to_string(),
            clock,
        )
    }

    /// Test-only constructor with a custom key cap.
    #[cfg(test)]
    fn for_tests_with_cap(budget: u32, window: Duration, max_keys: usize, clock: Clock) -> Self {
        Self::with_parts(
            budget,
            window,
            max_keys,
            Vec::new(),
            DEFAULT_CLIENT_IP_HEADER.to_string(),
            clock,
        )
    }

    /// Test-only constructor with an explicit trusted-proxy set (the middleware
    /// tests must not depend on the process environment).
    #[cfg(test)]
    pub(crate) fn for_tests_with_trusted_proxies(
        budget: u32,
        window: Duration,
        clock: Clock,
        trusted: Vec<TrustedProxy>,
    ) -> Self {
        Self::with_parts(
            budget,
            window,
            MAX_KEYS,
            trusted,
            DEFAULT_CLIENT_IP_HEADER.to_string(),
            clock,
        )
    }

    /// Test-only constructor with an explicit trusted-proxy set and client-IP
    /// header name (S2: the configured name must be the one that is read).
    #[cfg(test)]
    pub(crate) fn for_tests_with_proxy_policy(
        budget: u32,
        window: Duration,
        clock: Clock,
        trusted: Vec<TrustedProxy>,
        client_ip_header: &str,
    ) -> Self {
        Self::with_parts(
            budget,
            window,
            MAX_KEYS,
            trusted,
            client_ip_header.to_string(),
            clock,
        )
    }

    /// Test-only snapshot of the tracked keys.
    #[cfg(test)]
    fn tracked_keys(&self) -> Vec<IpAddr> {
        self.inner
            .buckets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect()
    }
}

/// S3 middleware: one fixed window per resolved client IP across `/api`.
///
/// Applied to `api_routes` in `main::assemble`, inside the `/api` nest and
/// outside the timeout/body-limit layers, so `/health`, `/ready` and the
/// static files never see it.
pub async fn api_rate_limit_middleware(
    State(limiter): State<ApiRateLimiter>,
    req: Request,
    next: Next,
) -> Response {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    let ip = rate_limit_key(
        peer,
        req.headers(),
        limiter.trusted_proxies(),
        limiter.client_ip_header(),
    );
    match limiter.check(ip) {
        Ok(()) => next.run(req).await,
        Err(retry) => {
            // Whole seconds, at least one: "0" would invite an immediate retry
            // that is still inside the exhausted window.
            let secs = retry.as_secs().max(1);
            let mut response = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"error": "rate_limited"})),
            )
                .into_response();
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from_str(&secs.to_string()).expect("integer seconds are header-safe"),
            );
            response
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::{Ipv4Addr, Ipv6Addr},
        sync::{
            atomic::{AtomicU64, Ordering},
            Arc,
        },
    };

    fn ip_n(n: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, n))
    }

    /// Manual clock: `advance` moves the limiter's notion of "now" without
    /// sleeping, so the 60 s fixed window can be crossed instantly.
    struct ManualClock {
        start: Instant,
        offset_ms: AtomicU64,
    }

    impl ManualClock {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                start: Instant::now(),
                offset_ms: AtomicU64::new(0),
            })
        }

        fn advance(&self, delta: Duration) {
            self.offset_ms
                .fetch_add(delta.as_millis() as u64, Ordering::SeqCst);
        }

        fn clock(self: &Arc<Self>) -> Clock {
            let me = Arc::clone(self);
            Arc::new(move || me.start + Duration::from_millis(me.offset_ms.load(Ordering::SeqCst)))
        }
    }

    // -- S3 (D5): fixed 60 s window, per-IP budget --

    #[test]
    fn allows_up_to_the_budget_then_blocks_with_a_retry_after() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests(2, WINDOW, clock.clock());

        assert!(limiter.check(ip_n(1)).is_ok(), "first request is within budget");
        assert!(limiter.check(ip_n(1)).is_ok(), "second request is within budget");
        let retry = limiter
            .check(ip_n(1))
            .expect_err("the request past the budget must be refused");
        assert!(
            retry > Duration::ZERO && retry <= WINDOW,
            "retry hint must be inside the window, got {retry:?}"
        );
    }

    #[test]
    fn each_ip_keeps_its_own_budget() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests(1, WINDOW, clock.clock());

        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_err(), "one IP exhausts its own budget");
        assert!(
            limiter.check(ip_n(2)).is_ok(),
            "a different IP must not inherit the exhausted budget"
        );
        // Address families are independent keys as well.
        assert!(limiter.check(IpAddr::V6(Ipv6Addr::LOCALHOST)).is_ok());
    }

    #[test]
    fn the_window_resets_after_sixty_seconds() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests(2, WINDOW, clock.clock());

        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_err());

        clock.advance(Duration::from_secs(59));
        assert!(
            limiter.check(ip_n(1)).is_err(),
            "still inside the same window, so the budget stays spent"
        );

        clock.advance(Duration::from_secs(1));
        assert!(
            limiter.check(ip_n(1)).is_ok(),
            "a fresh 60 s window must restore the budget"
        );
    }

    #[test]
    fn expired_windows_are_evicted_and_the_map_stays_capped() {
        let clock = ManualClock::new();
        let cap = 4;
        let limiter = ApiRateLimiter::for_tests_with_cap(5, WINDOW, cap, clock.clock());

        // A flood of unique sources must never grow the map past its cap.
        for n in 0..200u16 {
            let ip = IpAddr::V4(Ipv4Addr::new(10, 2, (n & 0xff) as u8, 7));
            let _ = limiter.check(ip);
            assert!(
                limiter.tracked_keys().len() <= cap,
                "the map grew past its cap at source {n}"
            );
        }

        // Crossing the window drops every expired bucket, so the limiter
        // stays usable and does not accumulate dead keys.
        clock.advance(WINDOW);
        assert!(limiter.check(ip_n(200)).is_ok());
        assert_eq!(
            limiter.tracked_keys(),
            vec![ip_n(200)],
            "only the fresh window may survive the eviction pass"
        );
    }

    #[test]
    fn expired_existing_key_resets_in_place_after_the_window() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests(2, WINDOW, clock.clock());

        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_err());
        clock.advance(WINDOW);
        assert!(
            limiter.check(ip_n(1)).is_ok(),
            "an expired existing key must start a fresh budget"
        );
        assert_eq!(limiter.tracked_keys(), vec![ip_n(1)]);
        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_err());
    }

    #[test]
    fn repeated_hot_key_is_o1_and_does_not_prune_stale_entries_below_cap() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests_with_cap(10, WINDOW, 4, clock.clock());

        // Seed a key that is still live at the end but first seed a key that
        // will be expired when the hot key is checked repeatedly.
        assert!(limiter.check(ip_n(1)).is_ok());
        clock.advance(WINDOW / 2);
        assert!(limiter.check(ip_n(2)).is_ok());
        clock.advance(WINDOW / 2);

        for _ in 0..5 {
            assert!(limiter.check(ip_n(2)).is_ok());
        }
        let keys = limiter.tracked_keys();
        assert!(
            keys.contains(&ip_n(1)),
            "the hot path must not scan/prune the expired key below the cap: {keys:?}"
        );
        assert!(keys.contains(&ip_n(2)));
    }

    #[test]
    fn new_key_at_cap_prunes_expired_then_evicts_oldest_live_window() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests_with_cap(10, WINDOW, 2, clock.clock());

        assert!(limiter.check(ip_n(1)).is_ok());
        clock.advance(Duration::from_secs(1));
        assert!(limiter.check(ip_n(2)).is_ok());
        clock.advance(Duration::from_secs(1));
        assert!(limiter.check(ip_n(3)).is_ok());

        let keys = limiter.tracked_keys();
        assert_eq!(keys.len(), 2);
        assert!(!keys.contains(&ip_n(1)), "the oldest live window is evicted");
        assert!(keys.contains(&ip_n(2)));
        assert!(keys.contains(&ip_n(3)));

        // Once those windows expire, a new key prunes them rather than
        // evicting one live bucket at a time.
        clock.advance(WINDOW);
        assert!(limiter.check(ip_n(4)).is_ok());
        assert_eq!(limiter.tracked_keys(), vec![ip_n(4)]);
    }

    #[test]
    fn refused_requests_are_not_counted_again() {
        let clock = ManualClock::new();
        let limiter = ApiRateLimiter::for_tests(2, WINDOW, clock.clock());
        assert!(limiter.check(ip_n(1)).is_ok());
        assert!(limiter.check(ip_n(1)).is_ok());
        for _ in 0..10 {
            assert!(limiter.check(ip_n(1)).is_err());
        }
        let buckets = limiter
            .inner
            .buckets
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert_eq!(buckets.get(&ip_n(1)).expect("bucket").count, 2);
    }
}
