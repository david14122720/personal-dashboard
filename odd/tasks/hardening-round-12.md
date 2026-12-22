# Round 12 — Hardening and backend optimization

Branch `feat/hardening-round-12` from `main` `c436037`. The owner requested a hardening session that also looks for optimization opportunities. The owner's unstaged `backend/Cargo.toml` (`[profile.dev] debug = 0`) is never staged.

## Specs

S1 (owner, verbatim): "bien amigo has una sesion de endurecimiento y tambien de paso busca oportuniedades de optimizacion vale dale"

S2 (logout cookies): every `POST /api/logout` response MUST carry deletion of both accepted session-cookie names (`__Host-pd_session` and `pd_session`), including the generic 401 returned for a missing, expired, revoked, or deactivated session and the 500 for an unconfirmed revoke. The pre-extractor auth gate MUST NOT short-circuit `/logout` before the logout handler builds that response. Logout MUST still validate/revoke the presented session, persist the audit event, keep the generic 401 body/status for invalid credentials, and keep CSRF protection on the route. Tests pin handler and assembled-router behavior.

S3 (exercise image allowlist): `images[]` on custom catalog exercises MUST accept only `https://` URLs on the exact same host allowlist as exercise media (`youtube` media hosts remain invalid for plain images; no wildcards, userinfo, ports, or IP literals). `http://` and arbitrary hosts MUST return a validation error. Existing stored rows are not rewritten; dataset image URLs on `raw.githubusercontent.com` remain valid; trimming, dedupe and caps keep their current behavior. Tests pin accepted hosts, rejected forms and error semantics.

S4 (MFA enable budget): `POST /api/mfa/enable` failed TOTP attempts MUST participate in the existing durable per-user MFA failure budget used by second-factor login/disable: budget check/reservation happens before cryptographic verification, exhausted budget returns the same generic 429 + Retry-After, failed attempts emit redacted `mfa.failure`, and a successful enable clears the failures with the existing MFA-success semantics. Concurrent enable attempts must not exceed the budget; existing enable errors (`setup not started`, `already enabled`, invalid code, missing key) remain unchanged where not budget-limited. Tests pin budget exhaustion, retry_after, audit emission and success reset.

S5 (rate-limit and dedupe hot path): `/api` rate limiting and throttled-audit dedupe MUST NOT scan/prune their whole bounded map under a mutex on every call. The common path MUST be O(1); expired entries MUST still be reclaimed and caps/eviction/cooldown semantics preserved. Tests pin window reset, cap eviction, cooldown expiry and existing limiter behavior.

S6 (parallel exercise reads): independent database reads in `exercise::metrics::load_metrics_data` and `exercise::context::build_context` MUST run concurrently using bounded join(s), preserving exact returned rows, ordering, derived values and error mapping. Dependent reads (context body summary needs the profile) keep their dependency order. Existing metrics/context tests MUST pass unchanged; a focused test or query-observation check covers the parallel loaders without weakening assertions.

S7 (verification and delivery): update operator/module docs (`docs/security/README.md`, `docs/exercise-module.md`, and affected OpenSpec specs) for the new controls/optimizations and known limits. Run focused tests plus full backend `cargo test --locked` against an ephemeral Postgres 15 with all migrations, MCP tests, frontend tests/lint/build if touched, `git diff --check`, and an independent `gentle-ai-verify` because S2/S4 touch security-sensitive auth paths. Commit in reviewable slices, never stage the owner's `backend/Cargo.toml`, push to `main` after verification, and watch CI to green.

## Tasks

- **T1** (S1, S7) Create feature document, branch and task list. Route: inline. Commit: feature doc.
- **T2** (S2) Logout gate/handler repair: exempt logout from pre-extractor auth gate, guarantee cookie clearing on 401/500, tests. Route: worker (hardening bundle). Commit: pending.
- **T3** (S3) Exercise custom-image URL validation via shared https host allowlist, tests. Route: worker (hardening bundle). Commit: pending.
- **T4** (S4) MFA enable durable failure budget, reservation and success reset, tests. Route: worker (hardening bundle). Commit: pending.
- **T5** (S5) O(1) rate-limiter pruning and throttled-audit dedupe fast path, tests. Route: worker (optimization bundle). Commit: pending.
- **T6** (S6) Parallel independent reads in exercise metrics and context loaders, tests. Route: worker (optimization bundle). Commit: pending.
- **T7** (S7) Docs, OpenSpec and runbook updates. Route: worker. Commit: pending.
- **T8** (S7) Full verification, independent verifier, delivery commit/push, CI watch and final report. Route: inline + verifier. Commit: pending.

## Log

L1 (owner, verbatim): "bien amigo has una sesion de endurecimiento y tambien de paso busca oportuniedades de optimizacion vale dale"

L2 (audit evidence, 2026-12-20): read-only explorer audit of `main` `c436037` (after round 11 hardening) identified three concrete hardening gaps and optimization candidates with file:line evidence: (1) `POST /api/logout` is refused by `api_auth_gate_middleware` with a bare 401 before `logout_handler` can attach the documented cookie deletions (`backend/src/auth/middleware.rs:322-360`, `backend/src/routes/logout.rs:66-70,104-110`); (2) `exercise::validation::normalize_images` accepts `http://` and arbitrary hosts while media validation and CSP restrict them (`backend/src/exercise/validation.rs:209-229`, `backend/src/exercise/media.rs:36-52,187-227`); (3) MFA enable verifies pending TOTP without `mfa_failure_retry_after`/`reserve_mfa_attempt` used by disable and login (`backend/src/routes/mfa.rs:284-316`); (4) `/api` rate limiter runs `buckets.retain` under mutex on every request (`backend/src/api_rate_limit.rs:153-160`) and `ThrottlePersistDedupe::claim` runs `seen.retain` under a global mutex on every throttled login (`backend/src/auth/security_events.rs:222-225`); (5) exercise metrics loads 5 queries sequentially (`backend/src/exercise/metrics.rs:131-159`) and `build_context` chains independent loaders sequentially (`backend/src/exercise/context.rs:45-69`). Lower-value items deferred: frontend chart dynamic imports, CI cargo cache, missing-chunk SPA cache header, base image digests and multi-replica limiters (documented residual). Scope S2-S6 covers these concrete, low-risk/testable candidates.
