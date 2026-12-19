use std::{
    collections::HashMap,
    hash::Hash,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use crate::config::{
    client_ip_header_from_env, trusted_proxies_from_env, TrustedProxy,
    DEFAULT_CLIENT_IP_HEADER,
};
use uuid::Uuid;

/// Failure budget per client IP: 10 failures / `WINDOW`.
const MAX_REQUESTS: usize = 10;
/// Failures within `WINDOW` after which one account starts pacing (S2).
///
/// This budget is consulted *before* verification by
/// [`LoginRateLimiter::try_admit_login`], which is what makes it constrain
/// distributed guessing: the key is the attempted account, not the source, so
/// rotating addresses or replicas of the client cannot bypass it. The delay
/// starts at [`ACCOUNT_PACE_BASE`] and doubles per extra failure up to
/// [`ACCOUNT_PACE_MAX`]; a successful login clears it, so the owner is
/// delayed, never permanently locked out.
const MAX_ACCOUNT_FAILURES: usize = 5;
const WINDOW: Duration = Duration::from_secs(15 * 60);
/// Hard ceiling for distinct keys retained by [`LoginRateLimiter`] (DD5),
/// applied independently to the IP map, the account map and the mint map.
const MAX_KEYS: usize = 4096;
/// First per-account pacing delay (S2): one second at the threshold, then
/// doubling per extra failure in the window.
const ACCOUNT_PACE_BASE: Duration = Duration::from_secs(1);
/// Ceiling of one per-account pacing delay (one `Retry-After`). This is NOT a
/// total-wait bound: a sustained attacker renews the gate after every admitted
/// failure, so the owner can be deferred for as long as the guessing continues.
/// No lockout state persists, the gate expires by itself, and a successful
/// login clears it; see the availability tradeoffs in the session-auth spec.
const ACCOUNT_PACE_MAX: Duration = Duration::from_secs(30);
/// Concurrent verifications admitted for one account. One means a parallel
/// burst against the same account is serialized: `N` simultaneous requests
/// produce at most one password guess at a time, so parallelism cannot
/// multiply guesses.
const MAX_CONCURRENT_PER_ACCOUNT: usize = 1;
/// Concurrent credential verifications admitted process-wide (S2). Each
/// Argon2id verification at the production parameters needs ~19 MiB and two
/// passes, so a distributed burst must never start one Argon2 per request:
/// above this cap the answer is `429`, never a queue.
const MAX_CONCURRENT_LOGINS: usize = 4;
/// `Retry-After` hint when a slot (not the clock) refused an admission.
const CONCURRENCY_RETRY: Duration = Duration::from_secs(1);
/// Mint budget per authenticated user: 10 minted API tokens / hour (T6).
///
/// Token creation is rare and human-driven (a new device, a CI secret), so a
/// tight budget never blocks legitimate use while bounding what a stolen
/// session can farm into persistent credentials. Reads (`GET /tokens`) and
/// revokes (`DELETE /tokens/{id}`) are deliberately unbudgeted: listing must
/// stay available and a revoke after a compromise must never be throttled.
const MAX_TOKEN_MINTS: usize = 10;
/// Rolling window for the per-user token-mint budget.
const TOKEN_MINT_WINDOW: Duration = Duration::from_secs(60 * 60);

/// Which budget refused an admission ([`LoginRateLimiter::try_admit_login`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThrottleScope {
    /// This source address spent its failure budget.
    Ip,
    /// The account is paced, or already has its single verification in flight.
    Account,
    /// Process-wide capacity is exhausted: the concurrent-verification cap is
    /// full, or the admission table is saturated with protected accounts.
    Load,
}

impl ThrottleScope {
    /// Stable label for the structured security event (`scope=...`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ip => "ip",
            Self::Account => "account",
            Self::Load => "load",
        }
    }
}

/// Refusal returned by [`LoginRateLimiter::try_admit_login`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoginThrottle {
    /// Which budget refused the attempt.
    pub scope: ThrottleScope,
    /// How long the caller should wait before retrying (at most the window).
    pub retry_after: Duration,
}

/// In-process fixed-window rate limiter for `POST /login`, extended in T6
/// with a per-user mint budget for `POST /api/tokens` (single-replica
/// assumption documented in design decision 5 applies to all budgets; the
/// mint budget rides on this struct so `AppState` stays unchanged).
///
/// Login admission (S2/L4) is a single atomic decision: the IP budget, the
/// process-wide concurrency cap, the per-account concurrency slot and the
/// per-account pacing gate are evaluated and reserved under one lock, so no
/// two concurrent attempts can both see a free slot. The IP bucket is what
/// bounds Argon2 work from one source; the account bucket is what bounds a
/// distributed attack against one identity (many sources). Only per-process
/// state is involved (no cross-replica protection), no persistent lockout is
/// written, and a success clears the account gate. The per-refusal wait is
/// capped at `ACCOUNT_PACE_MAX`, but a sustained attacker renews it: the
/// owner's total wait is not bounded while guessing continues (availability
/// tradeoff documented in `openspec/specs/session-auth/spec.md`, together with
/// the `429` every caller gets at process-wide saturation). Cross-account
/// credential stuffing (one guess per account from many sources) is bounded by
/// the source budget and `MAX_CONCURRENT_LOGINS`, not by the account gate; a
/// global failure budget was rejected because an attacker could then turn
/// legitimate logins into `429`s.
///
/// Token mints are the opposite: every *successful* mint consumes quota
/// (validation/DB failures mint nothing), so probing names never burns the
/// budget but farming credentials does.
pub struct LoginRateLimiter {
    inner: Mutex<LimiterState>,
    max_requests: usize,
    max_account_failures: usize,
    window: Duration,
    max_keys: usize,
    max_token_mints: usize,
    token_mint_window: Duration,
    account_pace: Duration,
    account_pace_max: Duration,
    trusted_proxies: Vec<TrustedProxy>,
    /// Request header carrying the forwarded client address (round 3, S2).
    /// Read only from a trusted peer; see `routes::login::rate_limit_key`.
    client_ip_header: String,
}

/// The maps share one mutex: every request either inspects or
/// updates them, so a single critical section keeps them consistent and makes
/// an admission atomic (no check-then-record window).
#[derive(Default)]
struct LimiterState {
    by_ip: HashMap<IpAddr, Vec<Instant>>,
    by_account: HashMap<String, AccountState>,
    by_token_minter: HashMap<Uuid, Vec<Instant>>,
    /// Admitted verifications not yet resolved, across all accounts.
    in_flight: usize,
}

/// One account's failure window plus its S2 admission state.
#[derive(Default)]
struct AccountState {
    /// Failed verifications inside `WINDOW`.
    failures: Vec<Instant>,
    /// Admitted verifications not yet resolved (bounded by
    /// `MAX_CONCURRENT_PER_ACCOUNT`).
    in_flight: usize,
    /// Earliest instant at which the next attempt may be verified.
    next_admission: Option<Instant>,
}

impl AccountState {
    fn is_paced(&self, now: Instant) -> bool {
        self.next_admission.is_some_and(|at| at > now)
    }

    fn last_failure(&self) -> Option<Instant> {
        self.failures.last().copied()
    }

    fn is_idle(&self, now: Instant) -> bool {
        self.failures.is_empty() && self.in_flight == 0 && !self.is_paced(now)
    }
}

impl Default for LoginRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl LoginRateLimiter {
    pub fn new() -> Self {
        Self::with_policy(
            // SEC-004/DD3 amendment: the trusted set lives here instead of a
            // new `AppState` field. `Config::from_env` already validated the
            // same variable at startup (a malformed token aborts the
            // process); if this constructor ever sees a malformed value it
            // fails closed to "trust nobody".
            WINDOW,
            ACCOUNT_PACE_BASE,
            ACCOUNT_PACE_MAX,
            MAX_KEYS,
            MAX_TOKEN_MINTS,
            TOKEN_MINT_WINDOW,
            trusted_proxies_from_env().unwrap_or_default(),
            client_ip_header_from_env()
                .unwrap_or_else(|_| DEFAULT_CLIENT_IP_HEADER.to_string()),
        )
    }

    /// Single constructor for every budget, so a new knob cannot be wired into
    /// production and forgotten in a test helper.
    #[allow(clippy::too_many_arguments)]
    fn with_policy(
        window: Duration,
        account_pace: Duration,
        account_pace_max: Duration,
        max_keys: usize,
        max_token_mints: usize,
        token_mint_window: Duration,
        trusted_proxies: Vec<TrustedProxy>,
        client_ip_header: String,
    ) -> Self {
        Self {
            inner: Mutex::new(LimiterState::default()),
            max_requests: MAX_REQUESTS,
            max_account_failures: MAX_ACCOUNT_FAILURES,
            window,
            max_keys,
            max_token_mints,
            token_mint_window,
            account_pace,
            account_pace_max,
            trusted_proxies,
            client_ip_header,
        }
    }

    /// Trusted proxies whose forwarded client address may be honoured when
    /// deriving the login rate-limit key (empty means trust nobody).
    pub fn trusted_proxies(&self) -> &[TrustedProxy] {
        &self.trusted_proxies
    }

    /// Header carrying the forwarded client address. It is only read when the
    /// socket peer is trusted; default `cf-connecting-ip`.
    pub fn client_ip_header(&self) -> &str {
        &self.client_ip_header
    }

    /// Test helper with custom window.
    #[cfg(test)]
    fn with_window(window: Duration) -> Self {
        Self::with_policy(
            window,
            ACCOUNT_PACE_BASE,
            ACCOUNT_PACE_MAX,
            MAX_KEYS,
            MAX_TOKEN_MINTS,
            TOKEN_MINT_WINDOW,
            Vec::new(),
            DEFAULT_CLIENT_IP_HEADER.to_string(),
        )
    }

    /// Test helper with custom window and key cap.
    #[cfg(test)]
    fn with_limits(window: Duration, max_keys: usize) -> Self {
        Self::with_policy(
            window,
            ACCOUNT_PACE_BASE,
            ACCOUNT_PACE_MAX,
            max_keys,
            MAX_TOKEN_MINTS,
            TOKEN_MINT_WINDOW,
            Vec::new(),
            DEFAULT_CLIENT_IP_HEADER.to_string(),
        )
    }

    /// Test helper with a custom token-mint budget (T6 handler tests mint
    /// against a tiny cap instead of the production 10/hour).
    #[cfg(test)]
    pub(crate) fn with_token_limits(
        token_mint_window: Duration,
        max_token_mints: usize,
        max_keys: usize,
    ) -> Self {
        Self::with_policy(
            WINDOW,
            ACCOUNT_PACE_BASE,
            ACCOUNT_PACE_MAX,
            max_keys,
            max_token_mints,
            token_mint_window,
            Vec::new(),
            DEFAULT_CLIENT_IP_HEADER.to_string(),
        )
    }

    /// Test helper with an explicit trusted-proxy set (used by the login
    /// handler tests, which must not depend on the process environment).
    #[cfg(test)]
    pub(crate) fn with_trusted_proxies(trusted: Vec<TrustedProxy>) -> Self {
        Self::with_policy(
            WINDOW,
            ACCOUNT_PACE_BASE,
            ACCOUNT_PACE_MAX,
            MAX_KEYS,
            MAX_TOKEN_MINTS,
            TOKEN_MINT_WINDOW,
            trusted,
            DEFAULT_CLIENT_IP_HEADER.to_string(),
        )
    }

    /// Test helper with a custom window and pacing policy (S2 tests use tens
    /// of milliseconds instead of the production seconds).
    #[cfg(test)]
    pub(crate) fn with_login_policy(
        trusted: Vec<TrustedProxy>,
        account_pace: Duration,
        account_pace_max: Duration,
        window: Duration,
    ) -> Self {
        Self::with_policy(
            window,
            account_pace,
            account_pace_max,
            MAX_KEYS,
            MAX_TOKEN_MINTS,
            TOKEN_MINT_WINDOW,
            trusted,
            DEFAULT_CLIENT_IP_HEADER.to_string(),
        )
    }

    /// Normalized account key: trimmed and lowercased, approximating the
    /// `CITEXT`/`lower()` lookup semantics of `users.email`.
    ///
    /// PostgreSQL `lower()` maps one code point to one code point (for example
    /// U+0130 -> `i` under the deployed UTF-8 collation), whereas Rust's full
    /// `to_lowercase()` may expand a code point into several (U+0130 -> `i` +
    /// combining dot). Keeping the first lowered scalar aligns the common
    /// discrepancy, and the login path derives the pre-admission key locally
    /// from this function (no DB query before the atomic admission decision),
    /// so the limiter and `account_ref` stay aligned with the CITEXT identity.
    pub fn normalize_account(email: &str) -> String {
        email
            .trim()
            .chars()
            .map(|ch| ch.to_lowercase().next().unwrap_or(ch))
            .collect()
    }

    /// Gate `POST /login` on the IP bucket alone, without reserving anything.
    /// Returns `None` while the source has budget left, or `Some(retry_after)`
    /// once it is spent. Kept for source-only checks; the request path uses
    /// [`Self::try_admit_login`], which applies every budget atomically.
    #[allow(dead_code)]
    pub fn check_login_ip(&self, ip: IpAddr) -> Option<Duration> {
        // SEC-005: a poisoned lock must not panic inside the request path;
        // recover the guard and keep serving.
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_ip, self.window, now);
        blocked_for(
            state.by_ip.get(&ip),
            self.max_requests,
            self.window,
            now,
        )
    }

    /// Atomically decide whether this `(source, account)` attempt may run a
    /// credential verification, reserving the slot when it may (S2/L4).
    ///
    /// The IP budget, the process-wide concurrency cap, the per-account
    /// concurrency slot and the per-account pacing gate are evaluated and the
    /// reservation recorded under one lock acquisition, so two concurrent
    /// attempts can never both observe a free slot (this closes the
    /// check-then-record window of the old failure-only accounting). Nothing
    /// is counted as a guess here: the caller resolves the returned
    /// [`LoginAdmission`] after verifying, or simply drops it when no
    /// verification happened (DB error, cancellation before the blocking task
    /// started), which releases the slot without charging the owner a failure.
    ///
    /// This borrowed guard cannot outlive the limiter, so it cannot be moved
    /// into a `spawn_blocking` closure; request paths that must keep the slot
    /// until the blocking verification actually finishes use
    /// [`Self::try_admit_login_owned`].
    #[allow(dead_code)]
    pub fn try_admit_login(
        &self,
        ip: IpAddr,
        account: &str,
    ) -> Result<LoginAdmission<'_>, LoginThrottle> {
        let (ip, account) = self.reserve_login_slot(ip, account)?;
        Ok(LoginAdmission {
            owner: AdmissionOwner::Borrowed(self),
            ip,
            account,
            resolved: false,
        })
    }

    /// Atomically admit one login attempt and return a guard that owns its
    /// reference to the limiter (`'static`), so the request path can move it
    /// into the blocking Argon2 closure (round 3, S4 corrective).
    ///
    /// The slot then belongs to the verification work itself: dropping the
    /// handler future that awaits it no longer releases capacity while Argon2
    /// keeps running, and the closure's completion is what resolves the
    /// attempt and frees the slot. If the blocking task is cancelled before it
    /// starts, the guard is dropped with the never-run closure and the slot is
    /// released without recording a guess, exactly like any other
    /// never-verified attempt.
    pub fn try_admit_login_owned(
        self: &Arc<Self>,
        ip: IpAddr,
        account: &str,
    ) -> Result<LoginAdmission<'static>, LoginThrottle> {
        let (ip, account) = self.reserve_login_slot(ip, account)?;
        Ok(LoginAdmission {
            owner: AdmissionOwner::Owned(Arc::clone(self)),
            ip,
            account,
            resolved: false,
        })
    }

    /// Shared reservation body for both admission guards. The reservation is
    /// recorded under the same lock that evaluates every budget, so the two
    /// constructors cannot drift apart.
    fn reserve_login_slot(
        &self,
        ip: IpAddr,
        account: &str,
    ) -> Result<(IpAddr, String), LoginThrottle> {
        // SEC-005: same poison-recovery discipline as every other path.
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_ip, self.window, now);
        prune_accounts(&mut state.by_account, self.window, now);
        let account = Self::normalize_account(account);

        if let Some(retry_after) = blocked_for(
            state.by_ip.get(&ip),
            self.max_requests,
            self.window,
            now,
        ) {
            return Err(LoginThrottle {
                scope: ThrottleScope::Ip,
                retry_after,
            });
        }
        if state.in_flight >= MAX_CONCURRENT_LOGINS {
            return Err(LoginThrottle {
                scope: ThrottleScope::Load,
                retry_after: CONCURRENCY_RETRY,
            });
        }
        if let Some(entry) = state.by_account.get(&account) {
            if entry.in_flight >= MAX_CONCURRENT_PER_ACCOUNT {
                return Err(LoginThrottle {
                    scope: ThrottleScope::Account,
                    retry_after: CONCURRENCY_RETRY,
                });
            }
            if entry.is_paced(now) {
                let retry_after = entry
                    .next_admission
                    .map(|at| at.saturating_duration_since(now))
                    .unwrap_or(CONCURRENCY_RETRY);
                return Err(LoginThrottle {
                    scope: ThrottleScope::Account,
                    retry_after,
                });
            }
        }

        if !bound_account_keys(
            &mut state.by_account,
            &account,
            self.max_account_failures,
            self.max_keys,
            now,
        ) {
            // Fail closed: the table is full of protected entries, and evicting
            // one would drop an in-flight/paced account (parallel verification
            // for one identity, or a reset guessing budget). New accounts wait
            // for a slot instead; the map never grows past `max_keys`.
            return Err(LoginThrottle {
                scope: ThrottleScope::Load,
                retry_after: CONCURRENCY_RETRY,
            });
        }
        state
            .by_account
            .entry(account.clone())
            .or_default()
            .in_flight += 1;
        state.in_flight += 1;
        Ok((ip, account))
    }

    /// Remaining pacing wait for the account, or `None` while it may verify
    /// again. Safe to call after a failed verification to turn the generic 401
    /// into a `429` with a `Retry-After` hint; it is the same gate
    /// [`Self::try_admit_login`] refuses with, so the hint is the truth.
    pub fn account_retry(&self, account: &str) -> Option<Duration> {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune_accounts(&mut state.by_account, self.window, now);
        let entry = state.by_account.get(&Self::normalize_account(account))?;
        if !entry.is_paced(now) {
            return None;
        }
        entry
            .next_admission
            .map(|at| at.saturating_duration_since(now))
    }

    /// Record one failed authentication against both buckets. Request paths
    /// must go through [`Self::try_admit_login`] and
    /// [`LoginAdmission::failure`] so a failure can never be recorded without
    /// an admission; this method is the resolution path (and the suite).
    #[allow(dead_code)]
    pub fn record_failure(&self, ip: IpAddr, account: &str) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_ip, self.window, now);
        prune_accounts(&mut state.by_account, self.window, now);
        self.note_failure(&mut state, ip, account, now);
    }

    /// Clear the account bucket after a successful login: failures, pacing and
    /// any stale gate disappear, so an owner who authenticates is never
    /// punished by earlier guesses. The IP bucket is deliberately untouched:
    /// failures from a source stay visible even when a later account on it
    /// succeeds.
    #[allow(dead_code)]
    pub fn record_success(&self, account: &str) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune_accounts(&mut state.by_account, self.window, now);
        self.note_success(&mut state, account, now);
    }

    fn note_failure(&self, state: &mut LimiterState, ip: IpAddr, account: &str, now: Instant) {
        bound_keys(&mut state.by_ip, &ip, self.max_requests, self.max_keys);
        state.by_ip.entry(ip).or_default().push(now);
        let account = Self::normalize_account(account);
        // The source failure above always counts. The account failure is only
        // stored when the table can make room without evicting protected
        // state: at saturation it is dropped instead (an explicit, bounded
        // tradeoff) so an actively paced/in-flight account never loses its
        // gate to an unrelated newcomer.
        if !bound_account_keys(
            &mut state.by_account,
            &account,
            self.max_account_failures,
            self.max_keys,
            now,
        ) {
            return;
        }
        let entry = state.by_account.entry(account).or_default();
        entry.failures.retain(|t| now.duration_since(*t) < self.window);
        entry.failures.push(now);
        // Pacing is derived from the failures still inside the window, so it
        // drains on its own and there is no streak counter that could go stale.
        if entry.failures.len() >= self.max_account_failures {
            entry.next_admission = Some(now + self.account_delay(entry.failures.len()));
        }
    }

    fn note_success(&self, state: &mut LimiterState, account: &str, now: Instant) {
        let key = Self::normalize_account(account);
        let mut idle = false;
        if let Some(entry) = state.by_account.get_mut(&key) {
            entry.failures.clear();
            entry.next_admission = None;
            idle = entry.is_idle(now);
        }
        if idle {
            state.by_account.remove(&key);
        }
    }

    /// Pacing delay after `failures` failures inside the window:
    /// `base * 2^(failures - threshold)`, capped by `account_pace_max` and by
    /// the window itself.
    fn account_delay(&self, failures: usize) -> Duration {
        let steps = failures
            .saturating_sub(self.max_account_failures)
            .min(16) as u32;
        self.account_pace
            .saturating_mul(1u32 << steps)
            .min(self.account_pace_max)
            .min(self.window)
    }

    /// Resolve an admission in a single critical section: record the outcome
    /// and release the in-flight slot together, so a concurrent attempt can
    /// never be admitted between the two.
    fn resolve_admission(&self, ip: IpAddr, account: &str, success: bool) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_ip, self.window, now);
        prune_accounts(&mut state.by_account, self.window, now);
        if success {
            self.note_success(&mut state, account, now);
        } else {
            self.note_failure(&mut state, ip, account, now);
        }
        self.release_slot(&mut state, account, now);
    }

    /// Release an admission that produced no verdict (DB error, cancellation).
    fn release_admission(&self, account: &str) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune_accounts(&mut state.by_account, self.window, now);
        self.release_slot(&mut state, account, now);
    }

    fn release_slot(&self, state: &mut LimiterState, account: &str, now: Instant) {
        let key = Self::normalize_account(account);
        let mut idle = false;
        if let Some(entry) = state.by_account.get_mut(&key) {
            entry.in_flight = entry.in_flight.saturating_sub(1);
            idle = entry.is_idle(now);
        }
        if idle {
            state.by_account.remove(&key);
        }
        state.in_flight = state.in_flight.saturating_sub(1);
    }

    /// Reserve one slot in the caller's mint budget for `POST /api/tokens`.
    ///
    /// The budget check and the reservation happen under a single lock
    /// acquisition, so concurrent creates from one session cannot all observe
    /// free budget before any of them records (check-then-record TOCTOU,
    /// J-01). Returns `Err(retry_after)` once `max_token_mints` reservations
    /// are recorded, or `Ok(reservation)` otherwise; the reservation counts
    /// from this instant, before the insert.
    ///
    /// Call this after auth+validation (401/422 must never consume quota) and
    /// before the insert. Call [`TokenMintReservation::commit`] once the
    /// insert succeeds; dropping the reservation without committing releases
    /// the slot, so validation failures, name collisions (409), and DB errors
    /// never consume quota.
    pub fn reserve_token_mint(&self, user_id: Uuid) -> Result<TokenMintReservation<'_>, Duration> {
        // SEC-005: same poison-recovery discipline as the login paths.
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_token_minter, self.token_mint_window, now);
        if let Some(retry) = blocked_for(
            state.by_token_minter.get(&user_id),
            self.max_token_mints,
            self.token_mint_window,
            now,
        ) {
            return Err(retry);
        }
        bound_keys(
            &mut state.by_token_minter,
            &user_id,
            self.max_token_mints,
            self.max_keys,
        );
        state.by_token_minter.entry(user_id).or_default().push(now);
        Ok(TokenMintReservation {
            limiter: self,
            user_id,
            reserved_at: now,
            committed: false,
        })
    }

    /// Release a reservation that never became a credential. Removes exactly
    /// one entry at the reserved instant; timestamps are interchangeable for
    /// the window count, so removing one matching entry keeps the multiset
    /// exact even when another request reserved at the same instant.
    fn release_token_mint(&self, user_id: Uuid, reserved_at: Instant) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        prune(&mut state.by_token_minter, self.token_mint_window, now);
        let mut empty = false;
        if let Some(entries) = state.by_token_minter.get_mut(&user_id) {
            if let Some(pos) = entries.iter().position(|t| *t == reserved_at) {
                entries.remove(pos);
            }
            empty = entries.is_empty();
        }
        if empty {
            state.by_token_minter.remove(&user_id);
        }
    }

    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn count_ip(&self, ip: IpAddr) -> usize {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.by_ip.get(&ip).map_or(0, |v| v.len())
    }

    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn count_account(&self, account: &str) -> usize {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state
            .by_account
            .get(&Self::normalize_account(account))
            .map_or(0, |entry| entry.failures.len())
    }

    /// Admitted verifications not yet resolved, across all accounts (S4
    /// round 3). The login handler must leave this at zero on every exit path,
    /// including the ones that leave through an error after awaiting the
    /// blocking verification.
    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn in_flight(&self) -> usize {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).in_flight
    }

    /// Admitted verifications for one account, so a test can prove the
    /// per-account slot is held across the handler's awaits.
    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn account_in_flight(&self, account: &str) -> usize {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state
            .by_account
            .get(&Self::normalize_account(account))
            .map_or(0, |entry| entry.in_flight)
    }

    /// The process-wide verification cap, exposed so tests never hard-code a
    /// second copy of the production policy number.
    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn max_concurrent_logins() -> usize {
        MAX_CONCURRENT_LOGINS
    }

    #[allow(dead_code)]
    #[cfg(test)]
    pub(crate) fn count_token_mints(&self, user_id: Uuid) -> usize {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.by_token_minter.get(&user_id).map_or(0, |v| v.len())
    }

    #[allow(dead_code)]
    #[cfg(test)]
    fn key_count_ip(&self) -> usize {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).by_ip.len()
    }

    #[allow(dead_code)]
    #[cfg(test)]
    fn key_count_account(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .by_account
            .len()
    }

    #[allow(dead_code)]
    #[cfg(test)]
    fn key_count_token_minters(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .by_token_minter
            .len()
    }
}

/// A token-mint slot already counted against the per-user budget.
///
/// Returned by [`LoginRateLimiter::reserve_token_mint`]. Call
/// [`commit`](Self::commit) once the credential is inserted; dropping the
/// reservation without committing releases the slot, so a failed insert
/// (409/500) never consumes quota. The `Drop` path also covers panics
/// between reservation and insert.
pub struct TokenMintReservation<'a> {
    limiter: &'a LoginRateLimiter,
    user_id: Uuid,
    reserved_at: Instant,
    committed: bool,
}

impl TokenMintReservation<'_> {
    /// Keep the reserved slot: the credential was inserted successfully.
    pub fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for TokenMintReservation<'_> {
    fn drop(&mut self) {
        if !self.committed {
            self.limiter
                .release_token_mint(self.user_id, self.reserved_at);
        }
    }
}

/// One admitted credential verification (S2/L4).
///
/// Holding this guard means the `(source, account)` slot is reserved: no other
/// request can start a parallel verification for the same account, and the
/// process-wide cap counts it. The request path must call exactly one of
/// [`success`](Self::success) or [`failure`](Self::failure) once it has a
/// verdict; dropping the guard without resolving it (DB error, cancellation
/// before the blocking verification starts, panic) releases the slot without
/// charging a failed guess against the owner.
///
/// The handler uses the owned form ([`LoginRateLimiter::try_admit_login_owned`])
/// and moves it into the blocking verification closure, so a cancelled request
/// cannot release the slot while Argon2 is still running.
pub struct LoginAdmission<'a> {
    owner: AdmissionOwner<'a>,
    ip: IpAddr,
    account: String,
    resolved: bool,
}

/// How a [`LoginAdmission`] reaches its limiter. The request path needs the
/// owned form because `spawn_blocking` requires a `'static` closure; the
/// borrowed form keeps the limiter-level tests ergonomic.
enum AdmissionOwner<'a> {
    #[allow(dead_code)]
    Borrowed(&'a LoginRateLimiter),
    Owned(Arc<LoginRateLimiter>),
}

impl AdmissionOwner<'_> {
    fn limiter(&self) -> &LoginRateLimiter {
        match self {
            Self::Borrowed(limiter) => limiter,
            Self::Owned(limiter) => limiter.as_ref(),
        }
    }
}

impl LoginAdmission<'_> {
    /// The credentials were accepted: clear the account's failures and pacing.
    pub fn success(mut self) {
        self.owner
            .limiter()
            .resolve_admission(self.ip, &self.account, true);
        self.resolved = true;
    }

    /// The credentials were rejected: count the guess and set the pacing gate.
    pub fn failure(mut self) {
        self.owner
            .limiter()
            .resolve_admission(self.ip, &self.account, false);
        self.resolved = true;
    }
}

impl Drop for LoginAdmission<'_> {
    fn drop(&mut self) {
        if !self.resolved {
            self.owner.limiter().release_admission(&self.account);
        }
    }
}

/// Drop attempts outside the window and any key left empty, so neither map
/// can accrete stale keys.
fn prune<K>(map: &mut HashMap<K, Vec<Instant>>, window: Duration, now: Instant) {
    map.retain(|_, entries| {
        entries.retain(|t| now.duration_since(*t) < window);
        !entries.is_empty()
    });
}

/// Drop account entries that are neither failing, verified nor paced. A future
/// `next_admission` keeps a key alive even after its failure window drained:
/// that gate is the pacing the account is currently under.
fn prune_accounts(map: &mut HashMap<String, AccountState>, window: Duration, now: Instant) {
    map.retain(|_, entry| {
        entry.failures.retain(|t| now.duration_since(*t) < window);
        !entry.is_idle(now)
    });
}

/// Remaining lockout for one bucket, or `None` when it still has room.
/// The value is the true remaining window (at most `WINDOW`); the handler
/// rounds it up to at least one second for the `Retry-After` header.
fn blocked_for(
    entries: Option<&Vec<Instant>>,
    limit: usize,
    window: Duration,
    now: Instant,
) -> Option<Duration> {
    let entries = entries?;
    if entries.len() < limit {
        return None;
    }
    let oldest = entries.iter().min().copied().unwrap_or(now);
    Some((oldest + window).saturating_duration_since(now))
}

/// Bound the number of distinct keys in one map. Prefer evicting the least
/// recently active key that is not currently blocked. When every tracked key
/// is blocked there is no safe victim left, so the least recently active key
/// is evicted anyway: the map must never exceed `max_keys`, otherwise unique
/// sources could grow it (and the per-request prune cost) without bound.
fn bound_keys<K: Eq + Hash + Clone>(
    map: &mut HashMap<K, Vec<Instant>>,
    incoming: &K,
    key_limit: usize,
    max_keys: usize,
) {
    if map.contains_key(incoming) || map.len() < max_keys {
        return;
    }
    let unblocked = map
        .iter()
        .filter(|(_, entries)| entries.len() < key_limit)
        .min_by_key(|(_, entries)| entries.last().copied())
        .map(|(key, _)| key.clone());
    let victim = unblocked.or_else(|| {
        map.iter()
            .min_by_key(|(_, entries)| entries.last().copied())
            .map(|(key, _)| key.clone())
    });
    if let Some(victim) = victim {
        map.remove(&victim);
    }
}

/// Make room for `incoming` in the account map, evicting only the least
/// recently failing *unprotected* key when the map is full.
///
/// Returns `false` when the map is at `max_keys` and every entry is protected
/// (a verification in flight, a pending pacing gate, or an exhausted failure
/// budget). The caller must then fail closed: evicting protected state would
/// allow two verifications for one account to run at once and silently reset a
/// budget that is actively under attack. The map therefore never exceeds
/// `max_keys` and no protected entry is dropped by eviction; the availability
/// cost is an explicit `429` for new accounts while the table is saturated.
fn bound_account_keys(
    map: &mut HashMap<String, AccountState>,
    incoming: &str,
    key_limit: usize,
    max_keys: usize,
    now: Instant,
) -> bool {
    if map.contains_key(incoming) || map.len() < max_keys {
        return true;
    }
    let protected = |entry: &AccountState| {
        entry.is_paced(now) || entry.in_flight > 0 || entry.failures.len() >= key_limit
    };
    let victim = map
        .iter()
        .filter(|(_, entry)| !protected(entry))
        .min_by_key(|(_, entry)| entry.last_failure())
        .map(|(key, _)| key.clone());
    match victim {
        Some(victim) => {
            map.remove(&victim);
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn ip() -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))
    }

    fn ip_n(n: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, n))
    }

    // -- A2: failure-only counting --

    #[test]
    fn checks_do_not_consume_quota() {
        // The old limiter recorded every `check`; the new one only inspects.
        let limiter = LoginRateLimiter::new();
        for _ in 0..(MAX_REQUESTS + 5) {
            assert!(limiter.check_login_ip(ip()).is_none());
            assert!(limiter.account_retry("user@example.com").is_none());
        }
        assert_eq!(limiter.count_ip(ip()), 0);
        assert_eq!(limiter.count_account("user@example.com"), 0);
    }

    #[test]
    fn successful_login_does_not_consume_quota() {
        // A successful login clears only the account bucket and never blocks
        // the IP: repeated successes must keep succeeding.
        let limiter = LoginRateLimiter::new();
        for _ in 0..15 {
            assert!(limiter.check_login_ip(ip()).is_none());
            limiter.record_success("user@example.com");
        }
        assert_eq!(limiter.count_ip(ip()), 0);
        assert_eq!(limiter.count_account("user@example.com"), 0);
    }

    #[test]
    fn blocks_the_11th_failure_from_one_ip() {
        let limiter = LoginRateLimiter::new();
        for i in 0..MAX_REQUESTS {
            // Distinct accounts keep the account bucket out of this assertion.
            limiter.record_failure(ip(), &format!("victim-{i}@example.com"));
        }
        let retry = limiter.check_login_ip(ip()).unwrap();
        assert!(retry > Duration::from_secs(0));
        assert!(retry <= WINDOW);
    }

    #[test]
    fn the_account_budget_reports_pressure_but_never_blocks_the_ip() {
        // F-12: the 6th guess for one account must not refuse the source. It
        // only upgrades the next *failed* answer from 401 to 429; the IP gate
        // stays open so the owner's correct password still gets verified.
        let limiter = LoginRateLimiter::new();
        for _ in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip(), "owner@example.com");
        }
        assert_eq!(limiter.count_ip(ip()), MAX_ACCOUNT_FAILURES);
        assert!(
            limiter.account_retry("owner@example.com").is_some(),
            "an exhausted account budget must report a retry hint"
        );
        assert!(
            limiter.check_login_ip(ip()).is_none(),
            "the account budget must never block a correct password"
        );
        assert!(
            limiter.account_retry("other@example.com").is_none(),
            "another account keeps its own budget"
        );
    }

    #[test]
    fn a_burned_account_budget_still_lets_the_owner_in() {
        // F-12 end to end at the limiter level: an attacker fills the account
        // budget, the owner's attempt is still admitted by the gate, and the
        // successful login clears the bucket.
        let limiter = LoginRateLimiter::new();
        for _ in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip_n(9), "owner@example.com");
        }
        assert!(limiter.account_retry("owner@example.com").is_some());
        assert!(limiter.check_login_ip(ip()).is_none());
        limiter.record_success("owner@example.com");
        assert!(limiter.account_retry("owner@example.com").is_none());
    }

    #[test]
    fn different_ips_are_independent() {
        let limiter = LoginRateLimiter::new();
        let blocked = ip_n(1);
        let other = ip_n(2);
        for i in 0..MAX_REQUESTS {
            limiter.record_failure(blocked, &format!("blocked-{i}@example.com"));
        }
        assert!(limiter.check_login_ip(blocked).is_some());
        assert!(limiter.check_login_ip(other).is_none());
    }

    #[test]
    fn retry_after_is_positive_and_within_the_window() {
        let limiter = LoginRateLimiter::new();
        for _ in 0..MAX_REQUESTS {
            limiter.record_failure(ip(), "user@example.com");
        }
        let retry = limiter.check_login_ip(ip()).unwrap();
        assert!(retry > Duration::from_secs(0));
        assert!(retry <= WINDOW);
    }

    #[test]
    fn self_lockout_expires_no_later_than_the_window() {
        let limiter = LoginRateLimiter::with_window(Duration::from_millis(50));
        for _ in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip(), "owner@example.com");
        }
        let retry = limiter.account_retry("owner@example.com").unwrap();
        assert!(retry <= Duration::from_millis(50));
        std::thread::sleep(Duration::from_millis(60));
        assert!(
            limiter.account_retry("owner@example.com").is_none(),
            "the bucket must drain within the window"
        );
    }

    #[test]
    fn success_clears_only_the_account_bucket() {
        let limiter = LoginRateLimiter::new();
        for _ in 0..3 {
            limiter.record_failure(ip(), "owner@example.com");
        }
        limiter.record_success(" Owner@Example.com ");
        assert_eq!(limiter.count_account("owner@example.com"), 0);
        assert_eq!(
            limiter.count_ip(ip()),
            3,
            "a success must never clear the IP bucket"
        );
    }

    #[test]
    fn account_key_is_trimmed_and_lowercased() {
        let limiter = LoginRateLimiter::new();
        for _ in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip(), " Owner@Example.com ");
        }
        assert_eq!(limiter.count_account("owner@example.com"), MAX_ACCOUNT_FAILURES);
        assert!(
            limiter.account_retry("OWNER@example.com").is_some(),
            "CITEXT-style normalization must key the same bucket"
        );
        limiter.record_success("owner@EXAMPLE.com");
        assert!(limiter.account_retry(" Owner@example.com ").is_none());
    }

    // -- A2: bound discipline survives per map --

    #[test]
    fn key_count_stays_bounded_per_map() {
        // SEC-005: many distinct keys must not grow either map without bound.
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), 4);
        for i in 0..10u8 {
            limiter.record_failure(ip_n(i), &format!("acct-{i}@example.com"));
        }
        assert!(
            limiter.key_count_ip() <= 4,
            "IP map retained {} keys with cap 4",
            limiter.key_count_ip()
        );
        assert!(
            limiter.key_count_account() <= 4,
            "account map retained {} keys with cap 4",
            limiter.key_count_account()
        );
    }

    #[test]
    fn expired_keys_are_removed_from_both_maps() {
        let limiter = LoginRateLimiter::with_limits(Duration::from_millis(50), 4096);
        let stale_ip = ip_n(1);
        limiter.record_failure(stale_ip, "stale@example.com");
        std::thread::sleep(Duration::from_millis(60));
        // Each gate prunes its own map: the account budget is only consulted
        // on the post-verification path, so it is pruned there.
        assert!(limiter.check_login_ip(ip_n(2)).is_none());
        assert_eq!(limiter.count_ip(stale_ip), 0, "expired IP key must be removed");
        assert_eq!(limiter.key_count_ip(), 0);
        assert!(limiter.account_retry("stale@example.com").is_none());
        assert_eq!(
            limiter.count_account("stale@example.com"),
            0,
            "expired account key must be removed"
        );
        assert_eq!(limiter.key_count_account(), 0);
    }

    #[test]
    fn blocked_ip_survives_eviction_pressure() {
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), 2);
        let blocked = ip_n(1);
        for i in 0..MAX_REQUESTS {
            limiter.record_failure(blocked, &format!("blocked-{i}@example.com"));
        }
        // Two more distinct IPs force eviction under the cap; the blocked IP
        // must never be chosen as the victim.
        limiter.record_failure(ip_n(2), "second@example.com");
        limiter.record_failure(ip_n(3), "third@example.com");
        assert!(
            limiter.check_login_ip(blocked).is_some(),
            "a currently blocked IP key must never be evicted"
        );
        assert!(limiter.key_count_ip() <= 2);
    }

    #[test]
    fn blocked_account_survives_eviction_pressure() {
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), 2);
        for i in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip_n(i as u8), "blocked@example.com");
        }
        limiter.record_failure(ip_n(100), "second@example.com");
        limiter.record_failure(ip_n(101), "third@example.com");
        assert!(
            limiter.account_retry("blocked@example.com").is_some(),
            "a currently blocked account key must never be evicted"
        );
        assert!(limiter.key_count_account() <= 2);
    }

    #[test]
    fn saturated_maps_stay_at_the_cap_and_admit_a_legit_login() {
        // SEC-005 review fix: when every tracked key is already blocked and
        // new sources keep arriving, the eviction fallback must still retire
        // the least recently active key so neither map can grow past its cap.
        let cap = 4;
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), cap);
        // Saturate both maps: each (ip, account) pair burns its full failure
        // budget, so no tracked key is evictable as "unblocked".
        for k in 0..cap as u8 {
            for _ in 0..MAX_REQUESTS {
                limiter.record_failure(ip_n(k), &format!("blocked-{k}@example.com"));
            }
        }
        assert_eq!(limiter.key_count_ip(), cap);
        assert_eq!(limiter.key_count_account(), cap);
        // Thousands of distinct sources: before the fix every one of them
        // added a key while no victim could be found, growing both maps
        // without bound (and making every request prune the growing map).
        for i in 0..2000usize {
            let ip = IpAddr::V4(Ipv4Addr::new(10, ((i >> 8) & 0xff) as u8, (i & 0xff) as u8, 7));
            limiter.record_failure(ip, &format!("flood-{i}@example.com"));
            assert!(
                limiter.key_count_ip() <= cap,
                "IP map grew to {} keys with cap {cap} at source {i}",
                limiter.key_count_ip()
            );
            assert!(
                limiter.key_count_account() <= cap,
                "account map grew to {} keys with cap {cap} at source {i}",
                limiter.key_count_account()
            );
        }
        // The limiter is still usable for a legitimate login afterwards.
        assert!(
            limiter.check_login_ip(ip_n(200)).is_none(),
            "a legitimate login must still pass after the flood"
        );
    }

    // -- S2 (L4): atomic admission control --

    /// Pacing starts on the `MAX_ACCOUNT_FAILURES`-th failure and doubles per
    /// extra failure inside the window, never above the cap (or the window).
    #[test]
    fn account_pacing_grows_exponentially_and_stays_capped() {
        let limiter = LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(1),
            Duration::from_secs(30),
            Duration::from_secs(900),
        );
        assert_eq!(
            limiter.account_delay(MAX_ACCOUNT_FAILURES),
            Duration::from_secs(1)
        );
        assert_eq!(
            limiter.account_delay(MAX_ACCOUNT_FAILURES + 1),
            Duration::from_secs(2)
        );
        assert_eq!(
            limiter.account_delay(MAX_ACCOUNT_FAILURES + 2),
            Duration::from_secs(4)
        );
        assert_eq!(
            limiter.account_delay(MAX_ACCOUNT_FAILURES + 20),
            Duration::from_secs(30),
            "the owner wait must stay bounded by the cap"
        );
        let window_bound = LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(60),
            Duration::from_secs(120),
            Duration::from_secs(5),
        );
        assert_eq!(
            window_bound.account_delay(MAX_ACCOUNT_FAILURES),
            Duration::from_secs(5),
            "the delay can never outlive the window it is counted in"
        );
    }

    #[test]
    fn paced_account_is_refused_then_recovers_after_the_pace() {
        let limiter = LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_millis(40),
            Duration::from_millis(80),
            Duration::from_secs(60),
        );
        let account = "owner@example.com";
        for i in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip_n(i as u8 + 1), account);
        }
        let throttle = limiter
            .try_admit_login(ip_n(50), account)
            .err()
            .expect("an exhausted account must be refused before verification");
        assert_eq!(throttle.scope, ThrottleScope::Account);
        assert!(throttle.retry_after > Duration::ZERO);
        assert!(throttle.retry_after <= Duration::from_millis(40));

        std::thread::sleep(Duration::from_millis(60));
        let admission = limiter
            .try_admit_login(ip_n(50), account)
            .expect("the owner must be admitted once the pace elapses");
        admission.success();
        assert!(
            limiter.try_admit_login(ip_n(50), account).is_ok(),
            "a successful login must clear the pacing for the next attempt"
        );
    }

    #[test]
    fn admission_keeps_the_ip_gate_first() {
        let limiter = LoginRateLimiter::new();
        for i in 0..MAX_REQUESTS {
            limiter.record_failure(ip(), &format!("flood-{i}@example.com"));
        }
        let throttle = limiter
            .try_admit_login(ip(), "owner@example.com")
            .err()
            .expect("a blocked source must be refused");
        assert_eq!(throttle.scope, ThrottleScope::Ip);
        assert!(throttle.retry_after > Duration::ZERO);
        assert!(throttle.retry_after <= WINDOW);
        assert!(
            limiter.try_admit_login(ip_n(9), "owner@example.com").is_ok(),
            "another source must keep its own IP budget"
        );
    }

    /// L4: a parallel burst for one account must never multiply Argon2 work.
    /// The check and the in-flight reservation happen under one lock, so only
    /// one thread can win even when every thread crosses the barrier together.
    #[test]
    fn only_one_verification_per_account_can_be_in_flight() {
        use std::{
            sync::{
                atomic::{AtomicUsize, Ordering},
                Arc, Barrier,
            },
            thread,
        };

        let burst = 24usize;
        let limiter = Arc::new(LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(1),
            Duration::from_secs(30),
            Duration::from_secs(900),
        ));
        let start = Arc::new(Barrier::new(burst));
        let attempted = Arc::new(Barrier::new(burst));
        let admitted = Arc::new(AtomicUsize::new(0));
        let account_throttles = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(burst);
        for i in 0..burst {
            let limiter = Arc::clone(&limiter);
            let start = Arc::clone(&start);
            let attempted = Arc::clone(&attempted);
            let admitted = Arc::clone(&admitted);
            let account_throttles = Arc::clone(&account_throttles);
            handles.push(thread::spawn(move || {
                start.wait();
                let guard = limiter.try_admit_login(ip_n(i as u8), "owner@example.com");
                match &guard {
                    Ok(_) => {
                        admitted.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(throttle) if throttle.scope == ThrottleScope::Account => {
                        account_throttles.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(_) => {}
                }
                // Hold the admitted slot until every thread has attempted, so
                // the serialization is what the assertion observes.
                attempted.wait();
                drop(guard);
            }));
        }
        for handle in handles {
            handle.join().expect("burst thread must not panic");
        }
        assert_eq!(
            admitted.load(Ordering::SeqCst),
            1,
            "a parallel burst must not multiply verifications for one account"
        );
        assert_eq!(account_throttles.load(Ordering::SeqCst), burst - 1);
    }

    /// The per-account gate cannot help a burst that uses a distinct account
    /// per source, so a process-wide cap bounds concurrent Argon2 work (~19 MiB
    /// and two passes each at the production parameters).
    #[test]
    fn global_verification_cap_bounds_a_distributed_burst() {
        use std::{
            sync::{
                atomic::{AtomicUsize, Ordering},
                Arc, Barrier,
            },
            thread,
        };

        let burst = MAX_CONCURRENT_LOGINS + 8;
        let limiter = Arc::new(LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(1),
            Duration::from_secs(30),
            Duration::from_secs(900),
        ));
        let start = Arc::new(Barrier::new(burst));
        let attempted = Arc::new(Barrier::new(burst));
        let admitted = Arc::new(AtomicUsize::new(0));
        let load_throttles = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(burst);
        for i in 0..burst {
            let limiter = Arc::clone(&limiter);
            let start = Arc::clone(&start);
            let attempted = Arc::clone(&attempted);
            let admitted = Arc::clone(&admitted);
            let load_throttles = Arc::clone(&load_throttles);
            handles.push(thread::spawn(move || {
                let account = format!("burst-{i}@example.com");
                start.wait();
                let guard = limiter.try_admit_login(ip_n(i as u8), &account);
                match &guard {
                    Ok(_) => {
                        admitted.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(throttle) if throttle.scope == ThrottleScope::Load => {
                        load_throttles.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(_) => {}
                }
                attempted.wait();
                drop(guard);
            }));
        }
        for handle in handles {
            handle.join().expect("burst thread must not panic");
        }
        assert_eq!(
            admitted.load(Ordering::SeqCst),
            MAX_CONCURRENT_LOGINS,
            "the global cap must bound concurrent verifications"
        );
        assert_eq!(load_throttles.load(Ordering::SeqCst), burst - MAX_CONCURRENT_LOGINS);
    }

    /// A DB error, a cancellation or a panic after admission must release the
    /// slot without recording a guess: otherwise an attacker could burn the
    /// owner's bucket with requests that never verified a password.
    #[test]
    fn dropping_an_admission_never_records_a_failure_and_frees_the_slot() {
        let limiter = LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(1),
            Duration::from_secs(30),
            Duration::from_secs(900),
        );
        let admission = limiter
            .try_admit_login(ip_n(1), "owner@example.com")
            .expect("first admission");
        assert!(
            limiter.try_admit_login(ip_n(1), "owner@example.com").is_err(),
            "the account slot must stay held while the guard lives"
        );
        drop(admission);
        assert_eq!(
            limiter.count_account("owner@example.com"),
            0,
            "an unresolved admission must not count as a failed guess"
        );
        assert_eq!(limiter.count_ip(ip_n(1)), 0);
        assert!(limiter.try_admit_login(ip_n(1), "owner@example.com").is_ok());
    }

    /// Anti-enumeration: the refusal is a property of the submitted identity,
    /// so a real row and a non-existent one are paced exactly alike.
    #[test]
    fn known_and_unknown_accounts_are_paced_identically() {
        let limiter = LoginRateLimiter::with_login_policy(
            Vec::new(),
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(60),
        );
        for i in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip_n(i as u8 + 1), "owner@example.com");
            limiter.record_failure(ip_n(i as u8 + 100), "ghost@example.com");
        }
        let known = limiter
            .try_admit_login(ip_n(200), "owner@example.com")
            .err()
            .expect("a paced known account must be refused");
        let unknown = limiter
            .try_admit_login(ip_n(201), "ghost@example.com")
            .err()
            .expect("a paced unknown account must be refused");
        assert_eq!(known.scope, ThrottleScope::Account);
        assert_eq!(known.scope, unknown.scope);
        assert!(known.retry_after > Duration::ZERO && unknown.retry_after > Duration::ZERO);
        assert!(known.retry_after <= Duration::from_secs(5));
        assert!(unknown.retry_after <= Duration::from_secs(5));
    }

    /// Eviction must not silently reopen a paced or busy account (that would
    /// reset the guessing budget) and must still respect the key cap.
    #[test]
    fn in_flight_account_key_survives_eviction_pressure() {
        let cap = 2;
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), cap);
        let held = limiter
            .try_admit_login(ip_n(1), "busy@example.com")
            .expect("admission");
        limiter.record_failure(ip_n(2), "a@example.com");
        limiter.record_failure(ip_n(3), "b@example.com");
        assert!(limiter.key_count_account() <= cap);
        assert!(
            limiter.try_admit_login(ip_n(1), "busy@example.com").is_err(),
            "an account with a verification in flight must never be evicted"
        );
        drop(held);
    }

    /// Saturation must never evict protected state. Evicting an in-flight
    /// account would allow a second verification for the same account to run in
    /// parallel (multiplying guesses) and lose the single-slot guarantee, so a
    /// full protected table fails closed instead.
    #[test]
    fn saturated_protected_accounts_fail_closed_instead_of_evicting() {
        let cap = 2;
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), cap);
        let a = limiter
            .try_admit_login(ip_n(1), "a@example.com")
            .expect("a admitted");
        let b = limiter
            .try_admit_login(ip_n(2), "b@example.com")
            .expect("b admitted");
        assert_eq!(limiter.key_count_account(), cap);

        let throttle = limiter
            .try_admit_login(ip_n(3), "c@example.com")
            .err()
            .expect("a saturated protected table must fail closed");
        assert_eq!(throttle.scope, ThrottleScope::Load);
        assert!(limiter.key_count_account() <= cap);

        // The vulnerable behavior was evicting `a`, which reopened its slot.
        assert!(
            limiter.try_admit_login(ip_n(1), "a@example.com").is_err(),
            "the in-flight account must keep its single slot"
        );
        drop((a, b));
        assert!(
            limiter.try_admit_login(ip_n(3), "c@example.com").is_ok(),
            "once slots are released the new account must be admitted"
        );
    }

    /// A paced account must keep its gate at saturation: evicting it would
    /// silently reset the guessing budget the pacing is holding.
    #[test]
    fn saturated_protected_accounts_keep_their_budget_when_new_failures_arrive() {
        let cap = 2;
        let limiter = LoginRateLimiter::with_limits(Duration::from_secs(60), cap);
        for i in 0..MAX_ACCOUNT_FAILURES {
            limiter.record_failure(ip_n(i as u8 + 1), "paced-a@example.com");
            limiter.record_failure(ip_n(i as u8 + 10), "paced-b@example.com");
        }
        assert_eq!(limiter.key_count_account(), cap);
        assert!(limiter.account_retry("paced-a@example.com").is_some());
        assert!(limiter.account_retry("paced-b@example.com").is_some());

        limiter.record_failure(ip_n(99), "newcomer@example.com");
        assert!(
            limiter.key_count_account() <= cap,
            "the account map must stay at its cap"
        );
        assert!(
            limiter.account_retry("paced-a@example.com").is_some(),
            "a paced account must not lose its gate to eviction"
        );
        assert!(
            limiter.account_retry("paced-b@example.com").is_some(),
            "a paced account must not lose its gate to eviction"
        );
        assert_eq!(
            limiter.count_account("newcomer@example.com"),
            0,
            "an unrecorded failure must not fabricate an account entry"
        );
    }

    // -- T6: per-user token-mint budget (POST /api/tokens) --

    #[test]
    fn token_mint_allows_up_to_cap_then_blocks_with_retry() {
        let limiter = LoginRateLimiter::new();
        let user = uuid::Uuid::new_v4();
        for _ in 0..super::MAX_TOKEN_MINTS {
            limiter
                .reserve_token_mint(user)
                .expect("a mint within budget must reserve")
                .commit();
        }
        let retry = limiter
            .reserve_token_mint(user)
            .err()
            .expect("the mint past the cap must block");
        assert!(retry > Duration::from_secs(0));
        assert!(retry <= super::TOKEN_MINT_WINDOW);
    }

    #[test]
    fn token_mint_buckets_are_per_user() {
        let limiter = LoginRateLimiter::new();
        let full = uuid::Uuid::new_v4();
        for _ in 0..super::MAX_TOKEN_MINTS {
            limiter.reserve_token_mint(full).unwrap().commit();
        }
        assert!(
            limiter.reserve_token_mint(full).is_err(),
            "an exhausted user must block"
        );
        assert!(
            limiter.reserve_token_mint(uuid::Uuid::new_v4()).is_ok(),
            "another user must keep its own budget"
        );
    }

    #[test]
    fn token_mint_budget_drains_after_the_window() {
        let limiter = LoginRateLimiter::with_token_limits(Duration::from_millis(50), 1, 4096);
        let user = uuid::Uuid::new_v4();
        limiter.reserve_token_mint(user).unwrap().commit();
        assert!(limiter.reserve_token_mint(user).is_err());
        std::thread::sleep(Duration::from_millis(60));
        assert!(
            limiter.reserve_token_mint(user).is_ok(),
            "the mint budget must drain within the window"
        );
    }

    #[test]
    fn token_mint_keys_stay_bounded() {
        // One mint per distinct user: nobody blocks, so eviction must retire
        // the least recently active key instead of growing without bound.
        let limiter = LoginRateLimiter::with_token_limits(Duration::from_secs(60), 10, 2);
        for _ in 0..5 {
            limiter
                .reserve_token_mint(uuid::Uuid::new_v4())
                .unwrap()
                .commit();
        }
        assert!(
            limiter.key_count_token_minters() <= 2,
            "token-minter map retained {} keys with cap 2",
            limiter.key_count_token_minters()
        );
    }

    // -- J-01: reservation is atomic and rolls back only on failed mints --

    #[test]
    fn held_reservation_counts_against_the_budget_before_commit() {
        let limiter = LoginRateLimiter::with_token_limits(Duration::from_secs(60), 1, 64);
        let user = uuid::Uuid::new_v4();
        let reservation = limiter
            .reserve_token_mint(user)
            .expect("the first slot must reserve");
        assert!(
            limiter.reserve_token_mint(user).is_err(),
            "a held reservation must count before the insert/commit happens"
        );
        drop(reservation);
        assert!(
            limiter.reserve_token_mint(user).is_ok(),
            "a reservation released without commit must free its slot"
        );
    }

    #[test]
    fn committed_reservation_keeps_consuming_budget() {
        let limiter = LoginRateLimiter::with_token_limits(Duration::from_secs(60), 1, 64);
        let user = uuid::Uuid::new_v4();
        limiter.reserve_token_mint(user).unwrap().commit();
        assert!(
            limiter.reserve_token_mint(user).is_err(),
            "a committed reservation must keep consuming budget"
        );
        assert_eq!(limiter.count_token_mints(user), 1);
    }

    #[test]
    fn concurrent_reservations_never_exceed_the_cap() {
        // J-01: N threads cross a barrier and race the mint budget. The old
        // check-then-record pair (lock released between the two calls) let
        // every thread observe free budget; the atomic reservation must
        // admit exactly `cap` of them.
        use std::{
            sync::{
                atomic::{AtomicUsize, Ordering},
                Arc, Barrier,
            },
            thread,
        };
        let cap = 3usize;
        let burst = 24usize;
        let limiter = Arc::new(LoginRateLimiter::with_token_limits(
            Duration::from_secs(60),
            cap,
            64,
        ));
        let user = uuid::Uuid::new_v4();
        let barrier = Arc::new(Barrier::new(burst));
        let successes = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(burst);
        for _ in 0..burst {
            let limiter = Arc::clone(&limiter);
            let barrier = Arc::clone(&barrier);
            let successes = Arc::clone(&successes);
            handles.push(thread::spawn(move || {
                barrier.wait();
                if let Ok(reservation) = limiter.reserve_token_mint(user) {
                    // Model a completed mint: the slot stays consumed.
                    reservation.commit();
                    successes.fetch_add(1, Ordering::SeqCst);
                }
            }));
        }
        for handle in handles {
            handle.join().expect("burst thread must not panic");
        }
        assert_eq!(
            successes.load(Ordering::SeqCst),
            cap,
            "the burst must admit exactly the cap, never the full burst"
        );
    }

    #[test]
    fn poisoned_mutex_does_not_panic() {
        let limiter = LoginRateLimiter::new();
        let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = limiter.inner.lock().unwrap();
            panic!("poison the limiter lock on purpose");
        }));
        assert!(poisoned.is_err(), "the lock must have been poisoned");
        // The request paths recover the guard instead of panicking.
        assert!(limiter.check_login_ip(ip()).is_none());
        limiter.record_failure(ip(), "user@example.com");
        // One failure is below the budget: the limiter recovered from the
        // poisoned lock and still reports room on both paths.
        assert!(limiter.account_retry("user@example.com").is_none());
        limiter.record_success("user@example.com");
        assert_eq!(limiter.count_account("user@example.com"), 0);
    }
}
