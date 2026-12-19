# Round 10 — security audit readiness hardening

Branch: `feat/hardening-round-10` from `main` at `d9f364f`. The owner authorized a hardening session to close the gaps from the impartial security audit and implement a plan to pass a formal audit. The owner's uncommitted `backend/Cargo.toml` (`[profile.dev] debug = 0`) is never staged.

## Specs

- **S1** (owner, verbatim): "bien amigo ahora si consulta tu engram y has una sesion de enduresimiento para cerrar todas esas brechas o por lo menos la gran mayoria
 implementa un plan a seguir y  todo lo nesesario para pasar una auditoria formal dale"
- **S2** (HTTP transport headers): every response keeps the existing security headers and CSP. Add `Permissions-Policy` always. Add `Strict-Transport-Security: max-age=31536000; includeSubDomains` only when the request is HTTPS (`X-Forwarded-Proto: https`), never over plain HTTP. Tests pin both.
- **S3** (session idle timeout): additive migration adds `sessions.last_seen_at` (default `now()`). `SESSION_IDLE_MINUTES` (default 30, accepted 5..=720) rejects sessions idle longer than the window and refreshes activity on use. Absolute TTL and remember-me 72 h behavior stay unchanged. Tests pin idle expiry and activity refresh.
- **S4** (login CSRF): `POST /api/login` carrying cross-origin browser evidence (`Origin` or `Sec-Fetch-Site` that is not same-origin) is rejected with `403` and `error.code = "CSRF_FORBIDDEN"` before the handler. Same-origin browser requests and header-less non-browser requests keep working.
- **S5** (durable security audit log): additive migration creates `security_events`. Login success/failure/throttle, logout, session revoke, token create/revoke are persisted with the existing redaction rules (no password, raw token, hash, cookie, or body). A persistence failure is logged and never breaks auth flows. Tests pin rows and redaction.
- **S6** (durable login lockout): failed logins counted in `security_events` enforce the existing 15-minute thresholds (10 per IP, 10 per account) across process restarts, before password verification. Existing in-memory pacing/concurrency limits stay in place.
- **S7** (API token scopes): bearer API tokens enforce `scopes` globally: `read` for safe methods (GET/HEAD/OPTIONS), `write` for unsafe methods (POST/PUT/PATCH/DELETE); missing scope is `403` `INSUFFICIENT_SCOPE`. `POST /api/tokens` accepts optional `scopes` (non-empty subset of `read`/`write`, default both), rejects unknown/empty values. Additive migration backfills existing `[]` tokens to `["read","write"]`. List responses keep returning scopes. Tokens remain independent credentials revocable individually or all via `DELETE /api/tokens` (documented).
- **S8** (MFA TOTP): optional per-user TOTP (RFC 6238, SHA-1, 6 digits, 30 s step, ±1 step window, replay rejection, 10 single-use recovery codes stored hashed) with the secret encrypted at rest using `MFA_ENCRYPTION_KEY` (32-byte hex/base64 env; enrollment fails closed with `503` if unset). Cookie-session endpoints `GET /api/mfa/status`, `POST /api/mfa/setup`, `POST /api/mfa/enable`, `POST /api/mfa/disable` (password + current code). Password login for an MFA-enabled user returns `200 { mfa_required: true, challenge_token }` with no session cookie; `POST /api/login/mfa { challenge_token, code }` (TOTP or recovery code, 5 attempts, 5-minute single-use challenge) creates the session cookie. Frontend login adds the second step; Ajustes lets the owner enroll, view recovery codes once, and disable.
- **S9** (MCP prompt revocation): the credential-validation cache defaults to 5 s and is capped at 15 s, with tests updated. Admission refusals are logged at most once per 60 s (no per-request flood).
- **S10** (deployment and audit documentation): `docs/security/README.md` runbook (TLS/HSTS at the edge, env vars, key management, audit retention, backups/restore, encryption at rest, secret scanning/push protection owner action), `scripts/backup-db.sh`, and `docker-compose.yml` app service `read_only: true` + tmpfs `/tmp`. No secrets in the repo.
- **S11** (no regressions): backend `cargo test --locked` against an ephemeral Postgres 15 with all migrations; frontend `pnpm run lint`, `pnpm test`, `pnpm run build`; MCP `npm test`; independent verification of every spec.

## Tasks

- T1 (S2) Backend HTTP headers (HSTS conditional + Permissions-Policy) and tests — route: inline — commit: pending
- T2 (S3) Backend session idle timeout + migration + tests — route: inline — commit: pending
- T3 (S4) Backend login CSRF gate + tests — route: inline — commit: pending
- T4 (S5, S6) Backend durable security events + durable login lockout + migration + tests — route: subagent worker — commit: pending
- T5 (S7) Backend API token scope enforcement + backfill migration + tests — route: subagent worker — commit: pending
- T6 (S8) Backend MFA TOTP + migration + tests — route: subagent worker — commit: pending
- T7 (S8) Frontend MFA login step + settings enrollment + tests — route: subagent worker — commit: pending
- T8 (S7) Frontend API token scopes UI + tests — route: inline — commit: pending
- T9 (S9) MCP cache TTL reduction + bounded admission logging + tests — route: inline — commit: pending
- T10 (S10) Security runbook, backup script, compose read-only — route: subagent worker — commit: pending
- T11 (S11) Full verification, independent verifier, and delivery record — route: inline + verifier — commit: pending

## Log

**L1** (owner, verbatim):
"bien amigo ahora si consulta tu engram y has una sesion de enduresimiento para cerrar todas esas brechas o por lo menos la gran mayoria
 implementa un plan a seguir y  todo lo nesesario para pasar una auditoria formal dale"

**L2** (memory consulted, per owner request): `mem_context` showed the previous rounds (9 = MCP Judgment Day + hardening; 8 = savings accounts; 7 = subscriptions removal/archive; 6/5 = hardening rounds). `mem_search` returned no additional rows. Round 9 deliberately left out of scope: backend `TRUSTED_PROXIES` default, token revocation on logout, decorative `api_tokens.scopes`, lower MCP verdict-cache TTL, base image digests, schema migrations. Round 10 revisits the audit gaps with owner authorization.
