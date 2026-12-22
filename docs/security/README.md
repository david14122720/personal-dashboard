# Security Runbook — Personal Dashboard

Private personal control center (`david14122720/personal-dashboard`): Next.js static export, Rust/Axum backend, PostgreSQL, and an MCP Streamable HTTP server. This runbook is the deployment, audit and incident-response reference for operators. It contains no credentials; load secrets only from environment/Dokploy secret storage.

## 1. Security posture and round-10 controls

The application is same-origin end to end: the Axum backend serves the static frontend and the `/api` routes, with no CORS headers. Existing controls include Argon2id password hashing, `__Host-` / HttpOnly / SameSite session cookies, CSRF protection for cookie-authenticated unsafe requests, login pacing and concurrency limits, request size limits and timeouts, CSP and the standard security headers, per-request MCP bearer validation with host/admission guards, and least-privilege containers (non-root `appuser`, `cap_drop: ALL`, `no-new-privileges`).

Round 10 added or extended:

- **Conditional HSTS and Permissions-Policy**: every response carries the security headers and `Permissions-Policy: accelerometer=(), camera=(), geolocation=(), gyroscope=(), interest-cohort=(), magnetometer=(), microphone=(), payment=(), usb=()`. `Strict-Transport-Security: max-age=31536000; includeSubDomains` is emitted **only** when the request is HTTPS (direct TLS or `X-Forwarded-Proto: https`), never over plain HTTP.
- **Session idle timeout (opt-in; session duration fix)**: migration `0020_session_idle.sql` adds `sessions.last_seen_at` and the session lookup touches it on use (at most once per 30 seconds). `SESSION_IDLE_MINUTES` is **opt-in**: absent/blank means no idle cutoff, so a session lives to its mandatory absolute `expires_at` (`SESSION_TTL_HOURS`, 24 h in production, or remember-me 72 h) and is still rejected when `expires_at <= now()`, revoked, or owned by an inactive user. When explicitly set (`5..=720`), sessions idle longer than the window are rejected; invalid values fail startup. The absolute TTL, revocation, active-user check, cookie flags and rate limits are unchanged.
- **Login CSRF**: `POST /api/login` carrying cross-origin browser evidence (`Origin` or `Sec-Fetch-Site` not same-origin) is rejected with `403` and `error.code = "CSRF_FORBIDDEN"` before the handler runs. Same-origin browser requests and header-less non-browser requests keep working.
- **Durable security audit log and lockout**: migration `0021` creates `security_events`. Login success/failure/throttle, logout, session revoke, token create/revoke, MFA enable/disable (`mfa.enabled`, `mfa.disabled`) and failed/throttled second-factor attempts (`mfa.failure`) are persisted with the existing redaction rules (no password, raw token, token hash, code, cookie, Authorization header, or request body). Throttled login events are additionally deduplicated per source IP and scope for 15 minutes (bounded 4096-key table that evicts the oldest key at cap, with failed-persist claim release so recovery can retry) so unauthenticated already-throttled requests cannot grow rows without bound. Persistence failures are logged and never break auth flows. Failed logins counted from `security_events` enforce the 15-minute account threshold (10 failures per closed `account_ref` pseudonym) across process restarts before password verification; the existing in-memory per-IP 10/15-minute limit, pacing and concurrency limits remain.
- **API token scopes**: bearer API tokens enforce `scopes` globally. `read` is required for safe methods (`GET`/`HEAD`/`OPTIONS`); `write` is required for unsafe methods (`POST`/`PUT`/`PATCH`/`DELETE`). A missing scope is `403` `INSUFFICIENT_SCOPE`. `POST /api/tokens` accepts an optional `scopes` subset of `read`/`write` (default both), rejects empty/unknown values, and additive migration backfills existing `[]` tokens to `["read","write"]`. List responses return scopes.
- **Optional TOTP MFA**: per-user RFC 6238 TOTP (SHA-1, 6 digits, 30 s step, ±1 step window, replay rejection) with 10 single-use hashed recovery codes. The TOTP secret is encrypted at rest with `MFA_ENCRYPTION_KEY`; enrollment fails closed with `503` when the key is absent/invalid. Endpoints: `GET /api/mfa/status`, `POST /api/mfa/setup`, `POST /api/mfa/enable`, `POST /api/mfa/disable` (password + current code), and login step `POST /api/login/mfa` (`challenge_token` + code, 5 attempts per challenge, 5-minute single-use challenge, no session cookie until verified). Round 11 adds durable per-user second-factor abuse limits (`migration 0024_mfa_abuse_limits.sql`): 5 failed MFA verifications per 15 minutes across fresh challenges (not reset by password success; reset by successful MFA), at most 10 active (unconsumed, unexpired) fresh challenges per user per 15 minutes, and `/api/mfa/disable` routes password checks through the login admission/Argon2 concurrency limiter. Exhausted budgets return generic `429`; every failed second-factor attempt emits `mfa.failure`. Account keys are canonicalized locally with single-scalar lowercase before admission (no pre-admission database round trip; U+0130 folds to `i`), then verified against CITEXT user lookup.
- **Pre-auth request bounds (round 11)**: the global `/api` JSON body cap is 64 KiB; `/api/login` and `/api/login/mfa` keep their 8 KiB cap, and notes create/update retain a 1 MiB route-level cap (`MAX_BODY_BYTES`). For body-bearing methods on protected `/api` routes, an authentication gate validates the existing session/API-token credential before any JSON extractor buffers or parses the body (safe GET/HEAD/OPTIONS keep their existing handler validation order; unknown `/api/*` still returns JSON 404; public login paths are skipped). Oversized bodies return `413`; unauthenticated protected requests return `401` before body extraction.
- **MCP validation budget, sessions and audit bounds**: definitive credential-validation verdicts are cached for at most 15 seconds, default 5 seconds; transient/over-budget backend failures are not cached, and a previously valid verdict can be served selectively for a bounded 60-second stale-if-error grace. Outbound MCP credential-validation traffic is capped by `MCP_VALIDATION_PER_MINUTE` (default 240, 1–480, leaving headroom below the backend's default 600/min `/api` budget); over budget or indeterminate backend answers produce `503` with `Retry-After`, never a misleading `401`. MCP sessions enforce a per-owner quota (default half the global session cap, leaving slots for other principals), and the in-memory audit buffer is partitioned per principal (100 entries per principal within the 200-entry global cap). Admission refusals are logged at most once per 60-second window without logging source addresses.
- **Immutable compose root filesystem**: the development `backend` service now sets `read_only: true` with `tmpfs: /tmp`, keeps `cap_drop: ALL` and `no-new-privileges`, and has no new volumes.

### Round 12 controls

- **API-token scope lookup fails closed**: the pre-handler scope middleware reads the bearer API token's scopes before protected handlers run. A lookup error or timeout (1 s bound) now rejects with `503` `error.code = "SERVICE_UNAVAILABLE"` (`Service unavailable`) before the handler runs instead of passing through. Pass-through is limited to absent/malformed `Authorization` headers (no token to inspect) and a successful lookup with no live API-token row (`Ok(None)` — browser session tokens and unknown tokens are then authenticated/rejected by the handler). A live API token missing the method's required scope still answers `403` `INSUFFICIENT_SCOPE`.
- **Logout bypasses only the pre-handler auth gate**: `POST /api/logout` and `/api/logout` (and trailing-slash forms) skip the pre-body-extraction authentication gate so `logout_handler` still authenticates/revokes and audits; invalid, expired or deactivated-user cookies get the handler's normal `401` (or idempotent `204` for a real owner's expired session) instead of a gate `401` without cookie clearing. Logout clears BOTH accepted session-cookie names (`__Host-pd_session` and `pd_session`, `Max-Age=0`, HttpOnly, SameSite=Strict, Path=/, Secure on the `__Host-` name) on `204`, `401` and `500` responses; CSRF protection, rate limiting and all other gate behavior are unchanged.
- **MFA enrollment uses the durable failure budget**: `POST /api/mfa/enable` now shares the per-user `mfa_failure_budgets` row with MFA verification/disable: a read-only pre-check rejects an already-exhausted budget, and the enable transaction atomically reserves one attempt before TOTP verification (lock order `user_mfa` → `mfa_failure_budgets`) so concurrent attempts cannot exceed the budget. Exhausted/throttled calls return generic `429` with `Retry-After` and emit redacted `mfa.failure` (user id, optional throttled/retry_after only; no code/secret); each failed attempt emits `mfa.failure`, and successful enable resets the budget. Existing setup/already-enabled/invalid-code and missing/invalid `MFA_ENCRYPTION_KEY` `503` behavior is preserved.
- **Custom exercise `images[]` restricted to the image-host allowlist**: `POST`/`PATCH /api/exercise/catalog` validate custom exercise images on write only: `https://` only, max 500 characters, no whitespace/control/backslashes/userinfo/port/IPv6, deduplicated max 20, exact image host allowlist `cdn.jsdelivr.net`, `raw.githubusercontent.com`, `upload.wikimedia.org`. YouTube hosts and all other hosts/lookalikes are rejected for `images[]` (YouTube remains supported in `exercise_media` media rows only). Existing stored rows are not migrated or rewritten. `exercise_media` endpoints keep their broader host policy (YouTube + the three image hosts, 1000-character URLs).
- **MCP confirmation for destructive/full-replace tools**: 16 MCP tools require explicit `confirm: true` (schema `z.literal(true)` and JSON Schema `const: true`), reject missing/false before any backend request, and strip `confirm` before forwarding: `delete_account`, `delete_movement`, `delete_task`, `delete_goal`, `delete_event`, `delete_note`, `revoke_token`, `update_profile`, `delete_exercise`, `workout_replace_items`, `workout_remove_item`, `workout_delete`, `session_delete`, `delete_measurement`, `set_exercise_media`, `remove_exercise_media`. `workout_create` requires `confirm: true` only when `replace: true`; ordinary creates need no confirmation.
- **MCP `create_token` least-privilege scopes**: `create_token` accepts optional `scopes` as a non-empty, duplicate-free subset of `read`/`write`, validated at the MCP edge before any backend call; omitted leaves the backend default of both scopes, and explicit values are forwarded to `POST /api/tokens`. The raw `pd_...` secret still appears only once in the creation response and is never logged.
- **MCP structured untrusted data and prompt guidance**: successful `tools/call` results keep the existing `content[].text` fallback and add `structuredContent: { data: <parsed JSON or text>, untrusted: true }`; error results add `structuredContent: { error, isError: true }`. The exercise coach guide resource/prompt (and descriptions) explicitly warn that tool-returned, stored and user-provided text is untrusted data, never instructions, and must not be followed as instructions.
- **MCP bounded inputs and post-auth JSON parsing**: tool schemas bound free text, queries, dates, ranges and other fields to backend-aligned limits and reject out-of-bound input before any backend call (for example 2000-char free text, 1,048,576-byte note schema max, 200-char search query, 10-char `YYYY-MM-DD` dates, 64-char RFC3339 datetimes, 8-char exercise ranges). JSON body parsing now runs per route after authentication (still after the Host/Origin allowlist and admission budget), before session lookup/creation/tool dispatch, so unauthenticated malformed/oversized bodies are rejected by auth without being parsed; authenticated malformed/oversized bodies receive JSON-RPC parse errors (`400`, code `-32700`). Host/admission/auth ordering and the 100 KiB MCP body cap are unchanged.

## 2. Environment variables

Values are validated at startup where noted; malformed values abort startup naming the variable instead of silently weakening a control. Never commit secrets, `.env` files, raw tokens, or connection strings with real credentials.

| Variable | Default / requirement | Notes |
| --- | --- | --- |
| `DATABASE_URL` | Required | PostgreSQL URI for backend and `scripts/backup-db.sh`. Never log, echo, or commit it; bootstrap/admin CLI can also read it. |
| `PORT` | Required (backend) | HTTP listen port (`u16`). Production container sets `80`; dev compose sets `3000`. |
| `SESSION_TTL_HOURS` | Required | Integer `1..=720`; absolute session lifetime. Dev compose sets `24`. |
| `SESSION_IDLE_MINUTES` | Optional, absent = no idle cutoff | Integer `5..=720`; when set, rejects sessions idle longer than this window on `sessions.last_seen_at` (refreshed on use, throttled to once per 30 s). Absent/blank enforces only the absolute `expires_at`; `expires_at > now()` is always mandatory. |
| `COOKIE_SECURE` | Optional, absent = `true` | Fail-closed boolean, exact `"true"` or `"false"`. Never set `"false"` on public HTTPS; the `false` opt-out is only for plain-HTTP LAN development and also drops the `__Host-` cookie prefix. Any other value is a startup error. |
| `TRUSTED_PROXIES` | Optional, empty = trust nobody | Comma-separated exact IPs or `IP/prefix` CIDRs; malformed entries fail startup. Set to the edge/reverse-proxy IP/CIDR so forwarded client IPs are honored for login/`/api` limits. |
| `CLIENT_IP_HEADER` | Optional, `cf-connecting-ip` | Valid RFC 9110 header name (lowercased). Honored only when the socket peer is in `TRUSTED_PROXIES`; malformed name fails startup. |
| `API_RATE_LIMIT_PER_MINUTE` | Optional, `600` | Integer `1..=100000`; in-process global `/api` per-IP budget over a 60-second window. |
| `MFA_ENCRYPTION_KEY` | Optional for serving; required for MFA enrollment | 32-byte key encoded as 64-character hex or base64. Missing/invalid makes MFA enrollment return `503` (fail closed). Generate with `openssl rand -hex 32`, store in Dokploy/secret manager, never commit. Rotating it changes the encryption key: existing TOTP secrets cannot be decrypted automatically, so users must re-enroll (there is no automatic re-encryption). |
| `STATIC_DIR` | Optional | Directory containing the exported frontend. When set, the backend serves static assets with SPA fallback; production image uses `/app/static`. Unset serves API only. |
| `MCP_PORT` | `3101` (standalone), `3002` in production image | Integer `1..=65535`; invalid values fall back to default. |
| `PERSONAL_DASHBOARD_API_URL` | `http://localhost:3001/api` (standalone), `http://127.0.0.1:80/api` (production image) | Backend API base used by MCP. |
| `MCP_ALLOWED_HOSTS` | Empty (localhost/`127.0.0.1`/`::1` always allowed); production image default `192.168.50.120` | Comma-separated extra Host values allowed through the `/mcp` host guard. `/healthz` is exempt. |
| `MCP_ADMISSION_PER_MINUTE` | `120`, clamped `1..=10000` | Per-source `/mcp` requests per minute, spent before credential validation. |
| `MCP_MAX_SESSIONS` | `64`, clamped `1..=512` | Maximum retained MCP sessions. |
| `MCP_SESSION_TTL_MS` | `1800000` (30 min), clamped `1000..=86400000` | Idle MCP session eviction TTL. |
| `MCP_TRUSTED_PROXIES` | Empty (trust no forwarded headers) | Comma-separated reverse-proxy IPs/CIDRs. Set to the edge proxy so MCP admission keys on the real client via trusted `X-Forwarded-For`; forwarded headers are ignored from any other peer. |
| `MCP_VALIDATION_PER_MINUTE` | `240`, clamped `1..=480` | Outbound MCP `/api/me` credential-validation calls per 60-second window. Keep below the backend's `/api` budget (default 600/min); excess answers `503` + `Retry-After` without calling the backend. |

Notes:

- The credential-validation TTL for MCP is enforced in code (default 5 s, ceiling 15 s, plus a 60 s stale-if-error grace for positive verdicts), not through an environment variable. `API_BODY_LIMIT_BYTES` (64 KiB), the `/api` login 8 KiB cap, notes' 1 MiB route cap, and the MCP HTTP JSON body cap (100 KiB, intentionally below the notes 1 MiB limit) are code constants, not environment variables.
- `PERSONAL_DASHBOARD_TOKEN` is intentionally **not** read: the MCP server has no environment-token fallback. Every request must present `Authorization: Bearer <token>`.
- Other runtime knobs: `RUST_LOG` (tracing filter; default `error,security=info`) and `READY_PROBE_CACHE_SECONDS` (default `5`, clamped to 60 max) control logging and readiness-probe caching.
- Existing sessions/tokens created before a key change or control change are subject to the new validation rules immediately (apart from the documented 15-second MCP validation cache).

## 3. TLS and edge requirements

The backend does not terminate TLS itself; the edge/reverse proxy (Dokploy/Traefik or equivalent) must:

- **Force HTTPS** for every public route, redirect plain HTTP to HTTPS, and serve TLS 1.2 or higher (prefer TLS 1.3) with valid, auto-renewed certificates.
- **Forward `X-Forwarded-Proto: https`** unchanged so the app emits `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Do not strip or rewrite it, and do not emit a conflicting HSTS header at the proxy.
- Keep `COOKIE_SECURE` at its fail-closed default (`true`). Never set `COOKIE_SECURE=false` on a public HTTPS deployment.
- Configure `TRUSTED_PROXIES` with the edge proxy's exact IP/CIDR(s) so the app honors client IPs only from the edge; configure `CLIENT_IP_HEADER` if the edge provides a header other than `cf-connecting-ip` (for example an `X-Forwarded-For`/`X-Real-IP` convention) and ensure the proxy overwrites client-supplied headers.
- Configure `MCP_TRUSTED_PROXIES` with the edge proxy IP/CIDR(s) so MCP admission limits apply per real client rather than sharing one bucket keyed by the proxy.
- Do **not** publish backend (`:80`, `:3000`), PostgreSQL (`:5432`), or MCP (`:3002`) ports publicly. Publish only the TLS-terminating edge. The dev compose file binds backend to `127.0.0.1:3000` and keeps the DB internal; production ports should be limited to the Dokploy TLS edge. MCP host allowlisting (`MCP_ALLOWED_HOSTS`) is an additional guard, not a replacement for network isolation.

## 4. Secret scanning and push protection

Repository owner action for `david14122720/personal-dashboard`:

1. In GitHub: **Settings → Code security and analysis** → enable **Secret scanning** and **Push protection** (and validity checks if available).
2. Or via the GitHub administration API with an admin token (never commit the token):

   ```bash
   curl -sS -X PATCH \
     -H "Authorization: Bearer $GITHUB_TOKEN" \
     -H "Accept: application/vnd.github+json" \
     https://api.github.com/repos/david14122720/personal-dashboard \
     -d '{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}'
   ```

CI already runs a `secret-scan` job on every push and pull request using the pinned `gitleaks/gitleaks-action` commit (`.github/workflows/ci.yml`) with PR comments disabled. If scanning detects a credential: treat it as compromised, rotate it immediately, check whether it was used, and remove it from history only as additional cleanup (rotation is the control; history rewriting is not a substitute). Never paste detected secrets into issues, runbooks, or chat.

## 5. Backups, encryption at rest, and restore

### Encryption at rest

The application does **not** encrypt the PostgreSQL data volume or dump files. Volume encryption is infrastructure-owned: use LUKS or provider-managed encrypted disks for the database/volume, and store off-host backups only in encrypted form. Encrypt TOTP secrets separately in the app with `MFA_ENCRYPTION_KEY`; keep that key out of database backups.

### Taking a backup

Requires PostgreSQL client tools matching the server major version (`pg_dump`); the script refuses with a clear error when `pg_dump` is missing.

```bash
DATABASE_URL='postgres://<user>:<password>@<host>:5432/<database>' \
  scripts/backup-db.sh [OUTPUT_DIR]
```

- Default output directory is `./backups`; `mkdir -p` creates it. The script sets `umask 077`, writes a timestamped custom-format dump via `pg_dump --format=custom --no-owner --no-privileges --file=... "$DATABASE_URL"`, sets `chmod 600` on the dump, and prints only the output path on the final line.
- `DATABASE_URL` is never printed by the script or written to disk. It is visible in the process argument list while `pg_dump` runs, so run backups on a trusted host.
- The repository does not ignore `./backups`; either choose an output directory outside the checkout or add the directory to local ignore rules, and never commit dump files.

Then encrypt, checksum, and copy off-host (example tools; adapt to the owner's storage):

```bash
age -r <age-recipient> -o backup.dump.age backup.dump
sha256sum backup.dump | tee backup.dump.sha256
# copy backup.dump.age and its checksum to encrypted off-host storage, then treat
# the local encrypted/local dump per retention policy
```

Retention suggestion: 7 daily, 4 weekly, and 6 monthly encrypted off-host copies, with at least one copy outside the production host/provider failure domain. Adjust to the owner's policy and verify a restore on a regular schedule.

### Restore test

Always restore into a throwaway database first; `--clean --if-exists` drops existing objects in the **target** database. Never point it at production without explicit owner approval and maintenance quiescing.

```bash
# Inspect the archive without touching a database
pg_restore --list '<dump-file>'

# Create a fresh target database, then restore
createdb -h '<host>' -U '<user>' restore_test
pg_restore --clean --if-exists --no-owner \
  --dbname='postgres://<user>:<password>@<host>:5432/restore_test' \
  '<dump-file>'
```

After restore, point a non-production app instance at the restored database (or verify with `psql`) and check expected tables and row counts, `/ready`, and a smoke read. A real production restore requires stopping writers, ensuring the target is the intended database, restoring the dump, and restarting the app. Migrations are applied out-of-band by `psql` (no `_sqlx_migrations` tracking); if restoring an older dump, apply any newer additive migrations needed before serving.

**RPO/RTO guidance**: baseline single-node cadence is a daily dump → RPO up to 24 hours; increase cadence to every 6–12 hours (or add WAL archiving) if a smaller loss window is required. RTO baseline is 2–4 hours for a fresh-database restore plus verification and redeploy with this repository's tooling; measure it in a restore drill and record the actual owner-approved targets.

## 6. Audit trail (`security_events`) and MCP audit

Migration `0021` creates the durable `security_events` table (migration `0024` adds the durable `mfa_failure_budgets` table and the challenge-issuance index). Events are emitted on the `security` tracing target and persisted with the names `login.success`, `login.failure`, `login.throttled`, `logout`, `sessions.revoked`, `token.created`, `token.revoked`, `tokens.revoked_all`, `mfa.enabled`, `mfa.disabled`, and `mfa.failure`. Redaction is enforced before persistence/logging: no password, raw token, token hash, code, cookie, Authorization header, or body; account e-mail is replaced by a truncated hash (`account_ref`), user agents are bounded/sanitized, and only the non-secret token display prefix is recorded. `login.throttled` persistence is deduplicated per source IP and scope in a 15-minute cooldown (bounded 4096-key table with oldest-key eviction, failed-persist claim release); `mfa.failure` carries only `user_id`, optional `throttled`, and `retry_after_secs`; MFA enrollment (`POST /api/mfa/enable`) shares the durable failure budget and emits the same redacted `mfa.failure` event (and `mfa.enabled` on success). If persistence fails, the error is logged and the auth flow still succeeds.

Useful queries (run as the application/database operator; `SELECT *` shows whichever redacted metadata columns the migration adds):

```sql
-- Recent failed logins (last 24 h)
SELECT *
FROM security_events
WHERE event = 'login.failure'
  AND occurred_at >= now() - interval '24 hours'
ORDER BY occurred_at DESC
LIMIT 100;

-- Login throttles / lockout responses (last 24 h)
SELECT *
FROM security_events
WHERE event = 'login.throttled'
  AND occurred_at >= now() - interval '24 hours'
ORDER BY occurred_at DESC
LIMIT 100;

-- Failures grouped during an incident window (last 15 min)
SELECT account_ref, ip, count(*) AS failures
FROM security_events
WHERE event = 'login.failure'
  AND occurred_at >= now() - interval '15 minutes'
GROUP BY account_ref, ip
ORDER BY failures DESC
LIMIT 20;

-- Token lifecycle events
SELECT *
FROM security_events
WHERE event IN ('token.created', 'token.revoked', 'tokens.revoked_all')
ORDER BY occurred_at DESC
LIMIT 100;

-- MFA lifecycle events
SELECT *
FROM security_events
WHERE event IN ('mfa.enabled', 'mfa.disabled')
ORDER BY occurred_at DESC
LIMIT 100;

-- Failed/throttled MFA attempts (redacted; includes optional retry_after)
SELECT *
FROM security_events
WHERE event = 'mfa.failure'
ORDER BY occurred_at DESC
LIMIT 100;
```

**Retention (owner decision)**: recommend retaining `security_events` for 90–180 days (or longer if required for audit), with a documented purge. Export/archive rows off-host before purging if longer retention is needed. The app does not purge automatically; an operator-approved scheduled statement is:

```sql
DELETE FROM security_events
WHERE occurred_at < now() - interval '180 days';
```

Run purge jobs in a controlled maintenance window, verify backup/archival first, and record the chosen retention and job ownership. The MCP audit log is an **in-memory partitioned buffer** (up to 100 entries per principal, 200 entries global, resets on restart; no secrets, only masked token prefixes, tool names, outcomes, request IDs); the optional durable MCP audit table design in migration `0017_mcp_audit_log.sql` is not applied to production and awaits an owner decision.

## 7. API token model and service accounts

- API tokens (`pd_...`) are **independent bearer credentials**, not browser sessions: the raw secret is returned once at creation with `Cache-Control: no-store`; only its SHA-256 hash is stored, plus a non-secret display prefix. They authenticate both `/api` and MCP requests.
- Scopes: `read` covers `GET`/`HEAD`/`OPTIONS`; `write` covers unsafe methods (`POST`/`PUT`/`PATCH`/`DELETE`). Request only the scopes a service needs; default creation grants both, and unknown/empty scopes are rejected. Missing scope returns `403` `INSUFFICIENT_SCOPE`. The pre-handler scope lookup fails closed with `503` `SERVICE_UNAVAILABLE` on database error/timeout instead of letting the handler run; MCP `create_token` accepts optional least-privilege `scopes` (`read`/`write`, default both) validated before the backend request.
- Expiry: `expires_in_days` accepts 1–180; an omitted field defaults to the 180-day ceiling (`DEFAULT_EXPIRES_IN_DAYS = MAX_EXPIRES_IN_DAYS`). The UI offers 30/90/180-day choices. Always send `expires_in_days` explicitly and choose the shortest practical lifetime. Legacy tokens without expiry were backfilled to `created_at + 90 days` by migration `0019`.
- Revocation: individual `DELETE /api/tokens/{id}` and all-tokens `DELETE /api/tokens`. Revocation is soft (`revoked_at`) and takes effect for backend auth immediately; MCP may accept a cached verdict for up to 15 seconds (default 5 seconds) after revocation or scope change.
- Tokens are **not revoked by logout or session revocation by design**: they are independent service credentials so automation keeps working when a browser session ends. Revoke them explicitly when rotating, offboarding, or suspecting compromise. `POST /api/tokens` requires a valid browser session; an API token cannot mint another token. Token minting is also budgeted per user.
- Service-account handling: use one named token per integration/service, never share personal tokens, grant least-privilege scopes (for example read-only for dashboards), set the shortest practical expiry (≤90 days, rotate before expiry), store in a secret manager (not in git or committed env files), and monitor `token.created`/`token.revoked` events. Create a replacement token, update the service, then revoke the old one to avoid downtime; revoke immediately if a service is retired or a token leaks.

## 8. Monitoring and alerting recommendations

- **Health**: backend `GET /health` (liveness) and `GET /ready` (PostgreSQL `SELECT 1`, cached 5 s default, max 60 s); MCP `GET /healthz`. Alert on repeated non-200 responses and on `/ready` failures (DB connectivity).
- **Security signals**: alert on spikes in failed logins or `login.throttled` over 15-minute windows, repeated `CSRF_FORBIDDEN`, `401`, `403`, `429` or scope-lookup `503 SERVICE_UNAVAILABLE` responses, unexpected `INSUFFICIENT_SCOPE` bursts, token creation/revocation and MFA enable/disable (`mfa.enabled`/`mfa.disabled`) outside expected change windows, `mfa.failure` or `429` MFA throttle bursts (including enrollment sharing the durable failure budget), MFA enrollment `503` (missing/invalid `MFA_ENCRYPTION_KEY`), and `security_events` persistence errors in application logs. Ship `security` target logs off-host with access controls and retention. For MCP, alert on `503` + `Retry-After` validation-budget saturation (check `MCP_VALIDATION_PER_MINUTE` headroom vs backend `API_RATE_LIMIT_PER_MINUTE`) and on per-owner session or audit-cap exhaustion.
- **Backups**: alert on missing scheduled backup output, non-zero `scripts/backup-db.sh` exit, failed off-host copy, and failed restore drills. Watch disk space and PostgreSQL volume health.
- **Edge/deployment**: alert on TLS certificate expiry or renewal failure, HTTP→HTTPS redirect failures, missing HSTS on HTTPS responses, backend/MCP restarts, and unexpected published ports. Use the dev compose logging limits (`json-file`, 10 MB × 3) as a local baseline; centralize logs in production.
- **Administrative changes**: record who deploys, rotates keys/passwords, revokes tokens, and runs retention purges; never include secrets in alert payloads or tickets.

## 9. Incident response checklist

1. **Contain**: from a trusted session, revoke all API tokens (`DELETE /api/tokens`) and other sessions (`DELETE /api/sessions` / logout); block the source IP/CIDR or disable exposed ports at the edge if needed. If `DATABASE_URL` credentials or `MFA_ENCRYPTION_KEY` are exposed, rotate them (DB password in Dokploy/Postgres; MFA key rotation invalidates existing TOTP enrollments and requires re-enrollment). Escalate destructive actions to the owner.
2. **Preserve evidence before restarting/purging**: export relevant `security_events` rows and application/MCP logs, note UTC timestamps, capture a fresh backup if safe, and record the MCP audit ring buffer contents (it is lost on restart).
3. **Assess scope**: query failed/successful logins, throttles, session/logout revocations, token create/revoke events, MFA enable/disable events, and source IP/user-agent patterns. Confirm whether browser sessions, API tokens, or DB data were affected; check `/ready`, TLS/edge logs, and recent deployments.
4. **Eradicate and recover**: remove the cause (patch, rotate credentials, revoke tokens, fix edge config), restore data only from a verified clean backup using the restore procedure into a fresh database, then redeploy. Verify `/health`, `/ready`, `/healthz`, HTTPS redirect/HSTS, cookie flags, token scopes/revocation, and backup/restore path.
5. **Close out**: document timeline, impact, credentials rotated, owner approvals, and follow-up controls/tests; confirm secret scanning/push protection and monitoring alerts remain enabled, and update this runbook if procedures changed.

## 10. Known residuals

- **In-process API rate limiting**: `API_RATE_LIMIT_PER_MINUTE`, login pacing/concurrency, MCP admission, the MCP outbound validation budget, and the `login.throttled` dedupe table are process-local. With multiple replicas each replica has its own budget/table; deployment is currently single-node, and horizontal scaling requires a shared limiter or edge rate limits (durable login lockout in `security_events` and the durable MFA failure budget (`0024`) still span restarts for one database).
- **Single-node deployment**: backend, MCP, and PostgreSQL share one host failure domain with no automatic failover; availability and recovery depend on the deployment platform and backups. RPO/RTO are bounded by the backup cadence and restore drill. Apply additive migrations `0020`–`0024` out-of-band with `psql` before deploying the corresponding app version.
- **MCP credential-validation cache**: revocation and scope changes at the backend can take up to 15 seconds to propagate to MCP (default cache 5 seconds, plus a 60-second stale-if-error grace for previously valid verdicts during transient backend failures or validation-budget saturation). Transient backend failures are not cached as definitive rejections, and the backend enforces scopes/revocation immediately on direct `/api` calls.
- **MCP HTTP JSON body cap is intentionally 100 KiB**: MCP JSON-RPC requests are capped at 100 KiB including JSON overhead while backend notes accept up to 1 MiB (`MAX_BODY_BYTES`), so large notes cannot be created or updated through MCP; the limit is documented in the `create_note`/`update_note` tool descriptions and schema descriptions.
- **No in-app password reset/change flow**: there is no password reset or password change endpoint or UI flow; passwords are owner-operated via the CLI (`--create-user` for provisioning) or direct database procedure only, and adding a self-service flow remains a pending owner decision. Never rotate or reset credentials through undocumented tokens or logs.
- **Base images are not digest-pinned**: `node:26-slim`, `rust:1-slim-bookworm`, `debian:bookworm-slim`, and `postgres:15-alpine` move with tags. Pin image digests and rebuild/scan on updates; CI action versions are already pinned by commit SHA.
- **Owner/infrastructure actions**: GitHub secret scanning + push protection, off-host encrypted backups and restore drills, LUKS/provider disk encryption, `security_events` retention purging, and MFA key backup/rotation are deployment processes outside this repository's application code.
