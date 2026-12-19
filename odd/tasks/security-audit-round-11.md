# Round 11 — Cloudflare security-audit skill + local Rust/Axum kit + repairs

## Specs

S1 Owner request (verbatim, 2026-12-19): "bien amigo vas a instalar esta skill a nivel proyecto no lo subas a mi repositorio ya que solo es para desarrollo local pero si quiero que una ves instalada la uses y me des un resumen de tus resultados es de segurida asi que impelemtala y repara : npx skills add https://github.com/cloudflare/security-audit-skill --skill security-audit y al final has comit y push despues de hacer un verifi y un dia del jucicio a uno de los cambios mas importante dale"

S2 Owner follow-up (verbatim, 2026-12-19): "instala esta tambien en local y usala para complementar vale : npx skills add https://rust-axum-kit.surge.sh/"

S3 — Install both skills project-locally ONLY (gitignored `.pi/skills/`, plus `security-audit` pinned copy under `.pi/security-audit/run-1/skill`). Never commit or push `.pi/skills/**`, `.pi/security-audit/**`, `.pi/judgment-day/**`, or modify the stale tracked `.agents/skills/security-audit`. Audit artifacts live under ignored `.pi/security-audit/run-1/`.

S4 — Run the installed Cloudflare security-audit workflow scoped to auth/token/session/MFA/MCP/frontend-auth/deploy surfaces (13 units): reviewers, independent second check, cross-unit pass; disclose skipped passes (no dependency/OSV fetch, lifecycle/history/variant passes not run) in the report.

S5 — Repair the confirmed findings, with focused tests, without weakening existing tests:
- HIGH MFA second-factor brute force across unlimited new challenges: per-account cross-challenge failure budget + bounded active challenge issuance, not reset by password success, generic 429, redacted `mfa.failure` events, reset on success.
- MFA disable lacks admission/concurrency/attempt limits: route password verification through login admission/Argon2 cap and count failed MFA attempts.
- 2 MiB pre-auth JSON buffering on protected `/api` routes: 64 KiB global `/api` body cap, pre-extractor auth gate on body-bearing protected routes, 8 KiB login/MFA caps preserved, 1 MiB notes route cap preserved for legitimate note bodies.
- Throttled login attempts persist unbounded `security_events` rows: source-IP+scope 15-minute dedupe, bounded 4096-key table with oldest-key eviction, claim release on failed/timed-out persistence.
- CITEXT vs Rust lowercase account-key mismatch: synchronous local single-scalar canonical key before admission (no pre-admission DB query), CITEXT lookup unchanged.
- MCP validation flood exhausting shared backend `/api` bucket → 401: `MCP_VALIDATION_PER_MINUTE` default 240 clamp 1..480, 503 + Retry-After for indeterminate/over-budget, positive-preserving cache with 60 s stale-if-error.
- MCP per-owner session quota (half global cap), per-principal audit buffer (100/principal within 200 global), 60s→15s comment/doc accuracy.
- LAN logout dual accepted cookies: revoke every presented accepted cookie session and clear both names with correct attributes.

S6 — Complement the audit with `rust-axum-kit` skills (fail-closed boundaries, bounded async/body limits, strict validation) without executing their generated scripts; do not commit the kit.

S7 — Verify all repaired behavior with targeted tests plus full suites: backend `cargo test --locked` with real test Postgres (`pd-test-pg-r11`), MCP `npm test` + typecheck; independent verifier on the final diff.

S8 — Run a Judgment Day (blind dual review, at most two scoped fix/re-judgment rounds) on the MFA/rate-limit change.

S9 — Commit in reviewable slices and push the current branch to `origin` after S7/S8. Never commit owner's `backend/Cargo.toml` `[profile.dev] debug = 0`, never commit/push `.pi/**` or audit artifacts.

## Tasks

- T1 (S3) Install security-audit and rust-axum-kit locally in ignored `.pi/skills/` — done — no commit (local-only)
- T2 (S4) Unit review (13/13 units), second check, merge, cross-unit pass; local artifacts — done — no commit (ignored)
- T3 (S5) Backend auth fixes: MFA budget/challenge cap, disable limiter, throttled persistence, canonical account key, logout cookies — done — commit `2d47a5d`
- T4 (S5) Backend body cap/pre-auth gate/notes cap — done — commit `2808ab4`
- T5 (S5/S6) MCP quotas/audit/validation flood + docs — done — commit `b7c1ef1`
- T6 (S5) Security runbook alignment — done — commit `6e4e101`
- T7 (S7) Final tests + independent verifier — done — evidence in this document
- T8 (S8) Judgment Day round 1 + fix batch + re-judgment — done — evidence in this document
- T9 (S9) Push current branch `feat/hardening-round-10` to `origin` after this doc commit — done in delivery step

## Log

L1 — Owner request as quoted in S1.
L2 — Owner follow-up as quoted in S2.
L3 — Repo state: branch `feat/hardening-round-10` (15 round-10 commits ahead of `main` d9f364f before round 11); tracked stale `.agents/skills/security-audit` from 2026-09-20; `.pi/` is gitignored; only working-tree change is owner's `backend/Cargo.toml` profile block. Fresh upstream security-audit is commit ff8913c (2026-12-17), installed hash aaa50f47; rust-axum-kit registry (25 skills) installed only in ignored `.pi/skills/`, no network/exec APIs in its scripts, scripts not executed.
L4 — Unit review artifacts under `.pi/security-audit/run-1/`: 13/13 units reviewed, 18 candidates, second check 8 confirmed / 10 refuted, cross-unit added 3 confirmed (3/3 after second check) → 11 confirmed findings (0 critical, 3 high, 4 medium, 4 low before pending verifier notes; two high/medium MFA descriptions were duplicate root causes). Final audit report: `.pi/security-audit/run-1/FINAL-REPORT.md` (status INCOMPLETE only for skipped optional passes: dependency/OSV network check, lifecycle, history, variant search; 13/13 units reviewed, second check + cross-unit done).
L5 — Backend tests after initial repair: `cargo test --locked` 734 passed / 0 failed (691 unit + 43 integration). MCP tests: 81/81 + typecheck. Postgres test DB `pd-test-pg-r11` at 127.0.0.1:55438/pdtest, migrations 0001..0024 applied; removed after verification.
L6 — Judgment Day round 1 (frozen target `.pi/judgment-day/round-1`, base HEAD 3d93ad0, scope: `backend/src/routes/login.rs`, `backend/src/routes/mfa.rs`, `backend/src/auth/rate_limit.rs`, `backend/src/auth/security_events.rs`, `backend/migrations/0024_mfa_abuse_limits.sql`):
  - Judge A (`jd-judge-a`): 5 rows: JD-A-001 WARNING (canonical DB query before admission), JD-A-002 WARNING (lock-order inversion MFA login/disable), JD-A-003 WARNING (reserve_mfa_attempt RowNotFound race), JD-A-004 WARNING (dedupe cap suppresses audit events), JD-A-005 SUGGESTION (challenge cap counts consumed rows).
  - Judge B (`jd-judge-b`): 5 rows: JD-B-001 CRITICAL (same canonical DB query before admission), JD-B-002 WARNING (dedupe cap suppression), JD-B-003 WARNING (claim before persist suppresses retry), JD-B-004 WARNING (same lock-order inversion), JD-B-005 SUGGESTION (CREATE INDEX non-concurrent on 0024).
  - Contradiction on severity for the canonical pre-admission DB query (B CRITICAL, A WARNING); both confirm the same defect. Under owner's standing repair authorization and Super YOLO, treated conservatively as blocking, applied a bounded fix batch for the defect and the confirmed regressions, and ran scoped re-judgment.
L7 — Judgment Day round-1 fix batch (worker) updated only the 4 allowed files: local synchronous `canonical_account` (no pre-admission DB query; U+0130 folds to i; CITEXT lookup unchanged), uniform `user_mfa` → `mfa_failure_budgets` lock order, atomic upsert budget reservation (race-safe), challenge cap counts only unconsumed/unexpired rows, source-IP+scope throttle dedupe with oldest-key eviction and failed-persist claim release. Backend tests after fix: **743 passed / 0 failed** (700 unit + 43 integration, 0 skipped).
L8 — Judgment Day scoped re-judgment (frozen fix diff `.pi/judgment-day/round-2`, IDs JD-A-001..005 + JD-B-001..004): judge A `verified` 9/9; judge B `verified` 9/9. No severe rows survive; B-005 (non-concurrent index build on a small table) remains informational. **JUDGMENT: APPROVED** (round 1, no further fix round).
L9 — Final verification: backend `cargo test --locked` **743 passed / 0 failed** (700 unit + 43 integration); MCP `npm run typecheck` exit 0 and `npm test` **81 passed / 0 failed**; independent verifier (`gentle-ai-verify`) report **PASS** on all 11 areas with no BLOCKER/HIGH/MEDIUM findings (3 LOW informational: `trim_end_matches('/')` public-path shape unreachable in router; bounded dedupe eviction tradeoff; GET/HEAD/OPTIONS gate skip assuming no future GET body extractor). Owner `backend/Cargo.toml` diff untouched; `.pi/**` ignored/untracked and never staged. Frontend untouched this round.
L10 — Delivery slice decision: 5 reviewable commits on `feat/hardening-round-10`: `2d47a5d` backend auth/MFA (7 files, +2172/−79), `2808ab4` backend pre-auth body gate/caps (2 files, +354/−19), `b7c1ef1` MCP validation/quotas/audit (12 files, +770/−70), `6e4e101` security runbook (1 file), and this ODD record. Slices exceed ~400 lines because the backend auth/MFA fixes share the same transactions/call paths; boundary recorded here. Push targets `origin feat/hardening-round-10` (not merged to `main`); owner keeps push/PR/merge decisions per ODD, with explicit push authorization from S1.
