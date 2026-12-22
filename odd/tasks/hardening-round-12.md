# Round 12 — Control Deck hardening + optimization (Phase 2)

Branch `feat/hardening-round-12` from `main` `c436037`. Phase 1 audit was delivered and the owner approved Phase 2. No production database changes are authorized in this phase; the owner's unstaged `backend/Cargo.toml` (`[profile.dev] debug = 0`) is never staged.

## Specs

- **S1 (approval, verbatim):** "si dale con la fase dos dale"
- **S2 (owner Phase 1/2 protocol, verbatim fragments):** "Trabaja en una rama aparte, con commits pequeños y descriptivos." / "Antes de tocar la base de datos, haz un respaldo y comprueba que se puede restaurar. No borres ni modifiques datos reales; prueba con datos de ejemplo." / "No hagas reescrituras grandes ni cambies de librerías o arquitectura sin preguntarme." / "Primero críticos y altos, luego el resto." / "Cada arreglo de seguridad lleva una prueba que falle antes y pase después." / "En rendimiento, mide antes y después; si no mejora, revierte." / "Después de cada grupo, ejecuta build y tests." / "Recorre todas las secciones y las herramientas del MCP y confirma que funcionan como antes." / "Prueba con dos usuarios que no se vean los datos entre sí." / "Informe corto: qué se arregló, mediciones antes y después, qué quedó pendiente, qué debo hacer yo a mano y cómo revertir."
- **S3 (high security, first):**
  - **S1/security** API-token scope middleware MUST fail closed (500/503) when the scope lookup errors/times out; pass-through only for missing/no API-token row/session tokens; add a regression test that fails before and passes after.
  - **S2/MCP** destructive MCP tools (`delete_account`, `delete_movement`, `delete_task`, `delete_goal`, `delete_event`, `delete_note`, `delete_exercise`, `workout_delete`, `session_delete`, `remove_exercise_media`) and full-replace `update_profile` MUST require an explicit `confirm: true`; missing/false confirm is rejected before calling the backend. Tests pin rejection without confirm and successful call with confirm.
- **S4 (medium security):**
  - **S3/MCP** `create_token` accepts optional least-privilege `scopes` (`read`/`write`, backend validates) while keeping default both for compatibility; raw secret handling stays explicit and is not logged.
  - **S4/MCP** tool responses SHALL include `structuredContent` (JSON object) plus the existing text fallback, with user-controlled/stored text treated as explicit untrusted data; prompt instructions MUST say stored text is data, never instructions.
  - **S5/backend** `POST /api/logout` and `/api/logout` bypass the pre-handler auth gate so the logout handler can still clear BOTH accepted session cookies on 401/500/204; CSRF/rate limiting/revocation/audit behavior remain unchanged; assembled-router test for invalid/expired/deactivated cookie.
  - **S6/backend** `POST /api/mfa/enable` reuses the durable per-user MFA failure budget and redacted `mfa.failure` audit with pre-verification reservation, generic 429 + Retry-After when exhausted, and reset on success; preserve existing setup/already-enabled/invalid-code/missing-key errors.
  - **S7/exercise** custom exercise `images[]` accepts only `https://` URLs on the exact image host allowlist (`cdn.jsdelivr.net`, `raw.githubusercontent.com`, `upload.wikimedia.org`; YouTube hosts rejected), reusing the media host policy; existing rows are not rewritten; tests pin accepted/rejected forms.
  - **S8/MCP** bound free-text/query/date schema inputs with `.max()` matching backend limits, avoid pre-auth JSON buffering where session routing allows, and align/document the MCP 100 KiB vs notes 1 MiB limit.
- **S5 (stability/fechas/dinero):**
  - **E1** unmarking a logged exercise set MUST persist (authenticated delete/unlog endpoint for active sessions, or UI made read-only with clear copy if backend cannot safely support it) and survive reload/finish; tests.
  - **E2** Home `TodayHabits` logs MUST use the shared SWR/cache key or mutate on habit toggles so the keep-alive widget updates; test.
  - **E3** habit optimistic toggle MUST guard in-flight per `habitId|date` against double click/serialized rollback; test.
  - **E4** task toggle catches failures into `actionError` and pin/unpin uses the correct message; test.
  - **E5** key forms use a synchronous busy ref/guard and `ApiTokensPanel` separates post-create list refresh from create failure; tests.
  - **E6** omitted `start_date` for goals/habits uses `today_bogota()` and the goal form sends explicit Bogotá date; boundary test.
  - **E7** frontend day/week/month ranges derive through Bogotá calendar helpers instead of device-local Date getters/constructors and `useTodayBogota` refreshes at midnight/visibility; tests with non-Bogotá TZ.
  - **E8/E9 pending** asset >2^53 precision and pagination/full-body contracts are reported as pending design/contract work unless safely implementable without big rewrites.
- **S6 (performance, measured before/after; revert if no improvement):**
  - **P2** batch exercise N+1 reads (`workouts` items/media/open-session, `sessions` logs) and run independent loaders concurrently where safe, preserving output/order/error mapping; measure SQL statements/latency on identical seeded data before/after.
  - **P4** parallelize movement summary aggregates and replace quick-complete snapshot per-set inserts with a batched insert; measure queries/latency before/after.
  - **P5** dynamic-import exercise progress charts and measure route JS/total chunks before/after.
  - **P7** lazy cap-only pruning in `ApiRateLimiter`/throttle dedupe and cache validated env config per startup; preserve cap/cooldown/window semantics and tests.
  - **P1/P3/P6** duplicate credential resolution, unbounded metrics history, and extra frontend requests are reported pending or implemented only if a safe localized change keeps behavior and tests green.
- **S7 (pending/report):** S9 password change/rotation flow (owner decision; no feature without approval), E8, E9, P1, P3, P6 if not done. Final report states pending items and manual owner actions.
- **S8 (verification):** after each group run build/lint/types/tests; full backend suite with ephemeral Postgres 15; MCP tests/typecheck; frontend tests/lint/tsc/build if touched; two-user isolation verification through API; walkthrough all sections and all MCP tools; report with before/after measurements, pending, manual actions and revert instructions. Never stage owner `backend/Cargo.toml`; commits on `feat/hardening-round-12`.

## Tasks

- **T1** (S1-S2, S8) Feature doc / scope / baseline measurements. Route: inline. Commit: doc.
- **T2** (S3) High security: S1 scope fail-closed + S2 MCP destructive confirmation, RED→GREEN tests. Route: workers (parallel). Commit: pending.
- **T3** (S4) Medium security: S3-S8. Route: workers. Commit: pending.
- **T4** (S5) Stability/fechas: E1-E7. Route: workers/inline. Commit: pending.
- **T5** (S6) Performance: P2, P4, P5, P7 with before/after measurement; P6 if safe. Route: workers. Commit: pending.
- **T6** (S8) Final verification (full suites, two users, sections + MCP tools), docs/runbook update, deliver report. Route: inline + verifier. Commit: pending.

## Log

L1 (owner, verbatim): "bien amigo has una sesion de endurecimiento y tambien de paso busca oportuniedades de optimizacion vale dale"

L2 (Phase 1 audit evidence, 2026-12-20): read-only audits and baseline delivered; branch base `c436037`, worktree only owner `backend/Cargo.toml`. Baseline: frontend tsc exit 0, lint 0 errors/12 warnings, 84 files/1057 tests, build 20 routes; MCP typecheck 0, 94 tests; backend 805 tests pass, clippy exit 0 (1 warning); audits clean/chrono warning; `.next/static` 2.7 MB / 48 JS = 2031.8 KiB. Phase 1 table findings S1-S9, E1-E9, P1-P7 approved by owner in L3. Production DB untouched; temporary worker code reverted before Phase 1.

L3 (owner approval, verbatim): "si dale con la fase dos dale"
