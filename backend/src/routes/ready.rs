use std::{
    future::Future,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use axum::{Json, extract::State, http::StatusCode, response::IntoResponse};
use serde_json::json;
use tokio::time::timeout;

use crate::state::AppState;

/// Bounded probe: a database that is unreachable must not hold the health
/// check open longer than this.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a follower waits for the in-flight probe before giving up.
const FOLLOWER_WAIT: Duration = Duration::from_secs(3);
/// Default reuse window for a successful probe.
const DEFAULT_CACHE_SECONDS: u64 = 5;
/// Ceiling for the reuse window: a readiness answer older than this says
/// nothing useful about the next request.
const MAX_CACHE_SECONDS: u64 = 60;
const CACHE_ENV: &str = "READY_PROBE_CACHE_SECONDS";

struct Inner {
    success_until: Option<Instant>,
    /// When the probe now in flight started, so an abandoned one (panic,
    /// runtime shutdown) cannot block the endpoint forever.
    in_flight_since: Option<Instant>,
    generation: u64,
}

/// Coalescing cache for `GET /ready` (hardening round 5, spec S3).
///
/// The endpoint is unauthenticated and therefore reachable by anyone who can
/// open a socket, while the pool it borrows from has five connections shared
/// with authenticated traffic. Without this, a flood of probes holds one pool
/// waiter each and starves the real requests. Concurrent callers now share a
/// single `SELECT 1`, and a successful answer is reused for a short window.
/// Failures are never cached, so recovery is immediate.
pub struct ReadinessCache {
    ttl: Duration,
    follower_wait: Duration,
    inner: Mutex<Inner>,
    notify: tokio::sync::Notify,
}

impl ReadinessCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            follower_wait: FOLLOWER_WAIT,
            inner: Mutex::new(Inner {
                success_until: None,
                in_flight_since: None,
                generation: 0,
            }),
            notify: tokio::sync::Notify::new(),
        }
    }

    /// The reuse window configured by the operator. A value that cannot be
    /// meant (non-numeric, negative) keeps the default; a larger one is
    /// clamped, never used to disable the bound.
    pub fn ttl_from_env() -> Duration {
        let seconds = std::env::var(CACHE_ENV)
            .ok()
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .filter(|value| *value >= 0)
            .map(|value| value as u64)
            .unwrap_or(DEFAULT_CACHE_SECONDS);
        Duration::from_secs(seconds.min(MAX_CACHE_SECONDS))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn fresh(&self, inner: &Inner) -> bool {
        inner
            .success_until
            .is_some_and(|until| until > Instant::now())
    }

    fn probe_is_abandoned(&self, inner: &Inner) -> bool {
        inner
            .in_flight_since
            .is_some_and(|started| started.elapsed() > self.follower_wait)
    }

    /// Run `probe` at most once for a burst of callers.
    pub async fn check<F, Fut>(&self, probe: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = bool>,
    {
        let mut probe = Some(probe);

        let (is_leader, observed_generation) = {
            let mut inner = self.lock();
            if self.fresh(&inner) {
                return true;
            }
            if inner.in_flight_since.is_some() && !self.probe_is_abandoned(&inner) {
                (false, inner.generation)
            } else {
                inner.in_flight_since = Some(Instant::now());
                (true, inner.generation)
            }
        };

        if !is_leader {
            // Follower: wait for the probe already in flight instead of
            // opening a second connection.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let should_wait = {
                let inner = self.lock();
                inner.generation == observed_generation
            };
            if should_wait {
                let _ = timeout(self.follower_wait, notified.as_mut()).await;
            }
            return self.fresh(&self.lock());
        }

        let leader_generation = observed_generation;
        let probe = probe.take().expect("leadership implies an unused probe");
        let ok = probe().await;

        {
            let mut inner = self.lock();
            // Only this leader's completion clears the flag, and only if no
            // successor already took over an abandoned probe.
            if inner.generation == leader_generation {
                inner.in_flight_since = None;
            }
            inner.generation += 1;
            if ok {
                inner.success_until = Some(Instant::now() + self.ttl);
            }
        }
        self.notify.notify_waiters();
        ok
    }
}

fn cache() -> &'static Arc<ReadinessCache> {
    static CACHE: OnceLock<Arc<ReadinessCache>> = OnceLock::new();
    CACHE.get_or_init(|| Arc::new(ReadinessCache::new(ReadinessCache::ttl_from_env())))
}

pub async fn ready_handler(State(state): State<AppState>) -> impl IntoResponse {
    let ready = cache()
        .check(|| async {
            matches!(
                timeout(PROBE_TIMEOUT, sqlx::query("SELECT 1").execute(&state.pool)).await,
                Ok(Ok(_))
            )
        })
        .await;

    if ready {
        (StatusCode::OK, Json(json!({ "status": "ready" }))).into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "not-ready" })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    type BoxedProbe = std::pin::Pin<Box<dyn Future<Output = bool> + Send>>;

    /// Probe that counts its calls and blocks until released, so a burst is
    /// guaranteed to overlap the leader.
    fn gated_probe(
        outcome: bool,
    ) -> (Arc<AtomicUsize>, Arc<tokio::sync::Notify>, impl Fn() -> BoxedProbe + Clone) {
        let calls = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(tokio::sync::Notify::new());
        let probe = {
            let calls = Arc::clone(&calls);
            let release = Arc::clone(&release);
            move || {
                let calls = Arc::clone(&calls);
                let release = Arc::clone(&release);
                Box::pin(async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    release.notified().await;
                    outcome
                }) as BoxedProbe
            }
        };
        (calls, release, probe)
    }

    #[tokio::test]
    async fn a_burst_of_probes_opens_one_connection() {
        let cache = Arc::new(ReadinessCache::new(Duration::from_secs(60)));
        let (calls, release, probe) = gated_probe(true);

        let mut tasks = Vec::new();
        for _ in 0..20 {
            let cache = Arc::clone(&cache);
            let probe = probe.clone();
            tasks.push(tokio::spawn(async move { cache.check(probe).await }));
        }

        // The leader is parked inside the probe, so every other caller that
        // arrives now is a follower.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "only one probe may start");
        release.notify_waiters();

        let mut ready = 0;
        for task in tasks {
            if task.await.expect("probe task must not panic") {
                ready += 1;
            }
        }
        assert_eq!(ready, 20, "every caller sees the shared result");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "no straggler re-probes");
    }

    #[tokio::test]
    async fn a_successful_answer_is_reused_within_the_window() {
        let cache = ReadinessCache::new(Duration::from_secs(60));
        let calls = Arc::new(AtomicUsize::new(0));

        for _ in 0..3 {
            let calls = Arc::clone(&calls);
            let ok = cache
                .check(|| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    true
                })
                .await;
            assert!(ok);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "the window serves the rest");
    }

    #[tokio::test]
    async fn a_failure_is_never_cached() {
        let cache = ReadinessCache::new(Duration::from_secs(60));
        let calls = Arc::new(AtomicUsize::new(0));

        for _ in 0..2 {
            let calls = Arc::clone(&calls);
            let ok = cache
                .check(|| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    false
                })
                .await;
            assert!(!ok);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2, "recovery must not wait");
    }

    #[tokio::test]
    async fn a_zero_window_disables_reuse_but_still_coalesces() {
        let cache = ReadinessCache::new(Duration::ZERO);
        let calls = Arc::new(AtomicUsize::new(0));
        for _ in 0..2 {
            let calls = Arc::clone(&calls);
            assert!(cache
                .check(|| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    true
                })
                .await);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn the_window_env_keeps_a_usable_value() {
        // The variable is process-wide; other tests in this binary never read
        // it, so setting and restoring it here is safe.
        let previous = std::env::var(CACHE_ENV).ok();

        std::env::remove_var(CACHE_ENV);
        assert_eq!(ReadinessCache::ttl_from_env(), Duration::from_secs(5));

        std::env::set_var(CACHE_ENV, "0");
        assert_eq!(ReadinessCache::ttl_from_env(), Duration::ZERO);

        std::env::set_var(CACHE_ENV, "1000");
        assert_eq!(ReadinessCache::ttl_from_env(), Duration::from_secs(60));

        for raw in ["", "abc", "-3", "1.5"] {
            std::env::set_var(CACHE_ENV, raw);
            assert_eq!(
                ReadinessCache::ttl_from_env(),
                Duration::from_secs(5),
                "raw value {raw:?}"
            );
        }

        match previous {
            Some(value) => std::env::set_var(CACHE_ENV, value),
            None => std::env::remove_var(CACHE_ENV),
        }
    }
}
