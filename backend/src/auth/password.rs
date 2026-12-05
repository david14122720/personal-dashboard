use argon2::{
    password_hash::{phc::PasswordHash, PasswordHasher, PasswordVerifier},
    Argon2, Params, Algorithm, Version,
};

/// Fixed dummy PHC hash used when the login row is missing or inactive (A3).
/// It carries the exact production parameters (`m=19456, t=2, p=1`) so an
/// unknown or deactivated account pays the same Argon2 cost as a real
/// password check before the identical generic 401. The salt/value are
/// constant on purpose: the hash is never stored and never matches a real
/// password, it only needs to parse and verify.
pub const DUMMY_PASSWORD_HASH: &str =
    "$argon2id$v=19$m=19456,t=2,p=1$dzMtZHVtbXktc2FsdC0wMQ$WlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlo";

#[cfg(test)]
thread_local! {
    /// Per-thread count of Argon2 verifications. A synchronous
    /// [`verify_password`] call is credited to the thread that executed it; a
    /// [`verify_password_blocking`] call is credited to the thread that
    /// dispatched it once the blocking task completed, so login tests can
    /// prove exactly one verification per syntactically valid attempt while
    /// parallel tests never observe each other's counts.
    static VERIFY_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn reset_verify_count() {
    VERIFY_CALLS.with(|calls| calls.set(0));
}

#[cfg(test)]
pub(crate) fn verify_count() -> usize {
    VERIFY_CALLS.with(|calls| calls.get())
}

/// Test-only gate that parks one verification on its blocking thread, so a
/// cancellation test can drop the awaiting future while the Argon2 work is
/// still running. It is armed for a unique password, so the rest of the suite
/// (which runs in parallel) never observes it.
#[cfg(test)]
pub(crate) mod verification_gate {
    use std::sync::{Condvar, Mutex, MutexGuard, OnceLock};

    struct State {
        password: Option<String>,
        entered: bool,
        released: bool,
    }

    struct Gate {
        state: Mutex<State>,
        entered: Condvar,
        released: Condvar,
    }

    fn gate() -> &'static Gate {
        static GATE: OnceLock<Gate> = OnceLock::new();
        GATE.get_or_init(|| Gate {
            state: Mutex::new(State {
                password: None,
                entered: false,
                released: false,
            }),
            entered: Condvar::new(),
            released: Condvar::new(),
        })
    }

    fn state() -> MutexGuard<'static, State> {
        gate()
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Arm the gate for `password` and reset its handshake.
    pub(crate) fn arm(password: &str) {
        let mut state = state();
        state.password = Some(password.to_string());
        state.entered = false;
        state.released = false;
    }

    /// Block until the armed verification reaches the gate.
    pub(crate) fn wait_until_entered() {
        let mut state = state();
        while !state.entered {
            state = gate()
                .entered
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    /// Let the parked verification finish.
    pub(crate) fn release() {
        let mut state = state();
        state.released = true;
        gate().released.notify_all();
    }

    /// Release and forget the gate, so a panicking test cannot leave a
    /// blocking thread parked forever.
    pub(crate) fn disarm() {
        let mut state = state();
        state.password = None;
        state.released = true;
        gate().released.notify_all();
    }

    /// Park this verification when it is the armed one. Runs on the blocking
    /// thread, inside `verify_password`, before any Argon2 work.
    pub(crate) fn hold_if_armed(password: &str) {
        let mut state = state();
        if state.password.as_deref() != Some(password) {
            return;
        }
        state.entered = true;
        gate().entered.notify_all();
        while !state.released {
            state = gate()
                .released
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        // One-shot: a later verification of the same password must not park.
        state.password = None;
    }
}

/// Credit one completed verification to the calling thread (test builds only).
#[cfg(test)]
fn credit_completed_verification() {
    VERIFY_CALLS.with(|calls| calls.set(calls.get() + 1));
}

/// Argon2id parameters per design decision 4: m=19456, t=2, p=1
fn argon2_instance() -> Argon2<'static> {
    let params = Params::new(19456, 2, 1, None).expect("valid argon2 params");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

/// Hash a plaintext password with Argon2id.
/// Returns PHC-encoded string suitable for storage in `users.password_hash`.
pub fn hash_password(password: &str) -> Result<String, argon2::password_hash::Error> {
    let argon2 = argon2_instance();
    let hash = argon2.hash_password(password.as_bytes())?;
    Ok(hash.to_string())
}

/// Verify a plaintext password against a stored PHC hash.
/// Returns `true` if valid, `false` otherwise (including parse errors).
/// Uses constant-time verification internally via `argon2` crate.
///
/// An unparseable stored hash falls back to [`DUMMY_PASSWORD_HASH`] instead
/// of returning early, so this path still pays exactly one Argon2
/// verification and cannot be told apart from the unknown-user path (A3
/// timing equivalence).
pub fn verify_password(password: &str, hash: &str) -> bool {
    #[cfg(test)]
    verification_gate::hold_if_armed(password);
    let parsed = match PasswordHash::new(hash) {
        Ok(p) => p,
        Err(_) => match PasswordHash::new(DUMMY_PASSWORD_HASH) {
            Ok(dummy) => dummy,
            Err(_) => return false,
        },
    };
    #[cfg(test)]
    VERIFY_CALLS.with(|calls| calls.set(calls.get() + 1));
    argon2_instance()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

/// Verify a plaintext password against a stored PHC hash on a blocking thread
/// (round 3, S4).
///
/// Argon2id at the production parameters is a deliberate CPU/memory cost, so
/// executing it on an async worker parks the runtime behind every login. The
/// hash moves to the blocking pool here while every surrounding guarantee
/// stays: the closure calls [`verify_password`] exactly once (one verification
/// per syntactically valid attempt, against the stored or the dummy hash).
/// This plain wrapper keeps the work off the async worker; a caller that must
/// also keep an admission slot reserved for exactly as long as the hash runs
/// uses [`verify_password_blocking_then`] instead.
///
/// A panicking or cancelled blocking task verified nothing and can never
/// authenticate anyone: the answer is `false`, never an accidental success.
#[allow(dead_code)]
pub async fn verify_password_blocking(password: String, hash: String) -> bool {
    let verified = match tokio::task::spawn_blocking(move || verify_password(&password, &hash)).await
    {
        Ok(verified) => verified,
        // Fail-closed: no verification happened, so no credential decision.
        Err(_) => return false,
    };
    // Test-only accounting: the verification executed on a blocking thread, so
    // credit it to the thread that dispatched it and keep the A3 invariant
    // observable from the login handler's caller.
    #[cfg(test)]
    credit_completed_verification();
    verified
}

/// Verify once on a blocking thread and hand the verdict to `on_complete` on
/// that same thread before the task ends (round 3, S4 corrective).
///
/// This is the cancellation-safe verification seam: ownership of work that
/// must outlive the awaiting future (the login admission guard) moves into
/// `on_complete`'s captured state, so dropping the handler future cannot
/// release capacity while Argon2 is still running. `on_complete` runs exactly
/// once, after the single [`verify_password`] call. If `spawn_blocking` never
/// starts the closure (runtime shutdown, abort before dispatch), neither the
/// verification nor the callback runs and the captured guard is dropped with
/// the closure, which is the "verification never started" release path.
pub async fn verify_password_blocking_then<F>(
    password: String,
    hash: String,
    on_complete: F,
) -> bool
where
    F: FnOnce(bool) + Send + 'static,
{
    let verified = match tokio::task::spawn_blocking(move || {
        let verified = verify_password(&password, &hash);
        on_complete(verified);
        verified
    })
    .await
    {
        Ok(verified) => verified,
        // Fail-closed: a task that panicked before the callback produced no
        // credential decision, and its captured guard was dropped with it.
        Err(_) => return false,
    };
    // Test-only accounting: same attribution as `verify_password_blocking`.
    #[cfg(test)]
    credit_completed_verification();
    verified
}

/// Hash a plaintext password on a blocking thread (round 3, S4).
///
/// The `--create-user` provisioning path runs inside `#[tokio::main]`, so the
/// same reasoning applies to hashing: it must not hold an async worker for the
/// whole Argon2 cost. The error is rendered for the CLI, which exits non-zero.
pub async fn hash_password_blocking(password: String) -> Result<String, String> {
    match tokio::task::spawn_blocking(move || hash_password(&password)).await {
        Ok(hash) => hash.map_err(|err| err.to_string()),
        Err(err) => Err(err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_and_verify_round_trip() {
        let pw = "correct-horse-battery-staple";
        let hash = hash_password(pw).expect("hash ok");
        assert!(verify_password(pw, &hash));
    }

    #[test]
    fn wrong_password_fails() {
        let hash = hash_password("secret123").unwrap();
        assert!(!verify_password("wrong", &hash));
    }

    #[test]
    fn invalid_hash_returns_false() {
        assert!(!verify_password("anything", "not-a-valid-hash"));
    }

    #[test]
    fn empty_password_round_trips() {
        let hash = hash_password("").unwrap();
        assert!(verify_password("", &hash));
        assert!(!verify_password(" ", &hash));
    }

    #[test]
    fn hash_contains_argon2id_identifier() {
        let hash = hash_password("test").unwrap();
        assert!(hash.starts_with("$argon2id$"), "hash should be argon2id: {hash}");
    }

    #[test]
    fn dummy_hash_parses_with_production_parameters_and_never_matches() {
        assert!(
            PasswordHash::new(DUMMY_PASSWORD_HASH).is_ok(),
            "the dummy PHC hash must parse"
        );
        assert!(DUMMY_PASSWORD_HASH.contains("m=19456,t=2,p=1"));
        assert!(!verify_password("anything", DUMMY_PASSWORD_HASH));
        assert!(!verify_password("", DUMMY_PASSWORD_HASH));
    }

    #[test]
    fn verify_counter_counts_exactly_one_verification_on_every_path() {
        reset_verify_count();
        assert!(!verify_password("x", "not-a-valid-hash"));
        assert_eq!(
            verify_count(),
            1,
            "an unparseable stored hash must still pay one dummy Argon2 verification"
        );
        let hash = hash_password("secret").unwrap();
        assert!(verify_password("secret", &hash));
        assert_eq!(verify_count(), 2, "a correct password verifies exactly once");
        assert!(!verify_password("wrong", &hash));
        assert_eq!(verify_count(), 3, "a wrong password verifies exactly once");
        assert!(!verify_password("anything", DUMMY_PASSWORD_HASH));
        assert_eq!(verify_count(), 4, "the dummy hash verifies exactly once");
    }

    // -- S4 (round 3): the blocking seam the login handler verifies through --

    /// The wrapper is the only verification seam the login path uses, so it
    /// must preserve the A3 invariant: exactly one Argon2 verification per
    /// attempt, on every branch (stored hash, dummy hash, unparseable hash),
    /// and the count must be visible to the thread that dispatched it.
    #[tokio::test]
    async fn blocking_wrapper_verifies_exactly_once_per_attempt() {
        let hash = hash_password("secret").expect("hash");

        reset_verify_count();
        assert!(verify_password_blocking("secret".into(), hash.clone()).await);
        assert_eq!(verify_count(), 1, "a correct password verifies exactly once");

        assert!(!verify_password_blocking("wrong".into(), hash).await);
        assert_eq!(verify_count(), 2, "a wrong password verifies exactly once");

        assert!(!verify_password_blocking("anything".into(), DUMMY_PASSWORD_HASH.into()).await);
        assert_eq!(verify_count(), 3, "the dummy hash verifies exactly once");

        assert!(!verify_password_blocking("anything".into(), "not-a-valid-hash".into()).await);
        assert_eq!(
            verify_count(),
            4,
            "an unparseable stored hash still pays exactly one dummy verification"
        );
    }

    /// S4: Argon2 must not run on the async worker. Polling the wrapper once, by
    /// hand, must leave the verification *pending* — proof that the first poll
    /// did not execute the hash on this thread — and completing it must still
    /// verify exactly once.
    ///
    /// This is deterministic (no timing): an inline implementation returns
    /// `Ready` from that first poll because the hash already ran, which is
    /// exactly what used to happen inside the request handler.
    #[tokio::test(flavor = "current_thread")]
    async fn verification_does_not_run_on_the_async_worker() {
        let password = "correct horse battery staple".to_string();
        let hash = hash_password(&password).expect("hash");

        reset_verify_count();
        let mut verification = Box::pin(verify_password_blocking(password, hash));
        let waker = std::task::Waker::noop();
        let mut context = std::task::Context::from_waker(waker);
        let first_poll = std::future::Future::poll(verification.as_mut(), &mut context);
        assert!(
            matches!(first_poll, std::task::Poll::Pending),
            "the first poll already finished: Argon2 ran on the async worker instead of a \
             blocking thread"
        );
        assert_eq!(
            verify_count(),
            0,
            "no verification may complete inside the first poll of the wrapper"
        );

        assert!(verification.await, "the blocking verification must still succeed");
        assert_eq!(
            verify_count(),
            1,
            "the detached verification must complete exactly once"
        );
    }

    /// `--create-user` hashing runs inside the async `main`, so it must use
    /// the same blocking seam; the helper still returns a usable PHC hash.
    #[tokio::test]
    async fn hash_password_blocking_round_trips() {
        let hash = hash_password_blocking("provisioned-password".into())
            .await
            .expect("hashing a password must succeed");
        assert!(hash.starts_with("$argon2id$"), "got {hash}");
        assert!(verify_password("provisioned-password", &hash));
    }
}
