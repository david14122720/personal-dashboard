# session-auth Specification

## Purpose

Opaque session-token auth grounded in migration 0001: `users(email CITEXT UNIQUE, password_hash, is_active)` and `sessions(token_hash TEXT UNIQUE, user_id FK CASCADE, expires_at, revoked_at, user_agent, ip_address)` with partial index on active sessions.

## Requirements

### Requirement: Login — Opaque Token Issuance

The system MUST authenticate via `POST /login` with `{ email, password }`, verify `password_hash` with Argon2id, check `is_active`, enforce rate limit 10 requests / 15 min per resolved client address (see *Client IP Resolution*), generate a 256-bit random token (≥ 32 bytes, base64url), store only `SHA-256(token)` in `sessions.token_hash`, and return the raw token once. It MUST NOT log passwords or raw tokens.
(Previously: the rate limit was keyed by a client-supplied `X-Forwarded-For` / `X-Real-Ip` header with a `127.0.0.1` fallback, so a spoofed header bought unlimited attempts.)
(The raw token no longer travels in the response body: since the httpOnly-cookie delivery it is set only in the session cookie described in *Session Cookie*, and the body carries `expires_at` alone.)

Every attempt MUST also pass the atomic admission control described in *Distributed Login Attempt Mitigation* before any database read or Argon2 work, and a successful login MUST persist the sanitized device metadata described in *Session Device Metadata*.

#### Scenario: Successful login

- GIVEN a `users` row with `email` (CITEXT) and Argon2id `password_hash`, `is_active=true`
- WHEN `POST /login` with correct `email`+`password`
- THEN status 200, `Set-Cookie` carries the session cookie (see *Session Cookie*), body `{ expires_at }`, DB row has `token_hash=hex(SHA256(token))`, `user_id` matches, `revoked_at IS NULL`, `expires_at = now() + SESSION_TTL_HOURS`

#### Scenario: Wrong password returns generic 401

- GIVEN valid email but wrong password
- WHEN `POST /login`
- THEN status 401, `code` `UNAUTHORIZED`, message `"Invalid credentials"`; timing does not reveal user existence; no password in logs

#### Scenario: Inactive user denied

- GIVEN `users.is_active=false`
- WHEN `POST /login` with correct password
- THEN status 401 with same generic message as bad password

#### Scenario: Rate limit exceeded

- GIVEN 10 `POST /login` from the same resolved client address within 15 min
- WHEN the 11th request arrives
- THEN status 429 with `Retry-After` header; the counter is keyed by the resolved client address and survives only in-process (no Redis)

#### Scenario: CITEXT email case-insensitive

- GIVEN `users.email='Test@Example.com'`
- WHEN `POST /login` with `email='test@example.com'`
- THEN lookup succeeds (uses `WHERE email = $1` on CITEXT)

### Requirement: Session Cookie

The browser session credential MUST be delivered as the `__Host-pd_session` cookie: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age` equal to the session TTL, `Secure`, and **no `Domain`**. The `__Host-` prefix (RFC 6265bis 4.1.3.2) is only valid with `Secure`, `Path=/` and no `Domain`, and browsers silently discard a prefixed cookie that breaks those rules, so the name and the `Secure` attribute MUST be decided by the same flag and can never drift apart.

`Secure` MUST default to on: an absent `COOKIE_SECURE` means `true` (fail closed). The only way to disable it is the explicit `COOKIE_SECURE=false` opt-out for LAN development over plain HTTP. Because browsers reject a `__Host-` cookie without `Secure`, that mode MUST drop the prefix and use the unprefixed `pd_session` name (same `HttpOnly; SameSite=Strict; Path=/; Max-Age`, no `Secure`, no `Domain`) instead of setting a cookie the browser would discard. `COOKIE_SECURE` MUST keep strict validation: only the exact literals `true` and `false` are accepted, and any other value aborts startup with an error naming the variable.

The rename from `pd_session` to `__Host-pd_session` invalidates every existing browser session once in the Secure default, because the pre-rename cookie is ignored; a one-time re-login on deploy is expected. Login, logout and the credential extractors MUST agree on the name in every mode, so logout always clears the cookie the browser actually stores.

#### Scenario: Default login sets the host-prefixed cookie

- GIVEN `COOKIE_SECURE` unset
- WHEN `POST /login` succeeds
- THEN `Set-Cookie` is `__Host-pd_session=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=<ttl>; Secure`, with no `Domain` attribute
- AND the pre-rename `pd_session` cookie is not accepted as a credential

#### Scenario: LAN opt-out keeps a storable cookie

- GIVEN `COOKIE_SECURE=false`
- WHEN `POST /login` succeeds
- THEN `Set-Cookie` is `pd_session=<token>` with `HttpOnly; SameSite=Strict; Path=/; Max-Age=<ttl>`, no `Secure` and no `Domain`
- AND `POST /logout` clears that same unprefixed cookie

#### Scenario: Invalid cookie flag aborts startup

- GIVEN `COOKIE_SECURE=1`
- WHEN the process starts
- THEN startup fails with an error naming `COOKIE_SECURE`

### Requirement: Client IP Resolution with Empty-by-Default Trusted Proxies

The client IP MUST come from exactly one derivation path, shared by the login rate limiter, the `/api` rate limiter and the `sessions.ip_address` written on login. No caller may re-derive it independently, so the three consumers cannot drift. Resolution MUST follow this order, failing closed at every step:

1. When `ConnectInfo<SocketAddr>` is absent (for example in the `oneshot` harness), the key MUST be the fixed non-spoofable local default (`127.0.0.1`) and never a header-derived value.
2. When the peer is **not** in a configured trusted-proxy set, the key MUST be the peer socket address. `X-Forwarded-For`, `X-Real-Ip` and the client-IP header MUST be ignored entirely, so a forged header can never rotate a rate-limit bucket.
3. When the peer **is** trusted and exactly one value of the configured client-IP header parses as an IP, that address MUST be the key. Two conflicting values for the same header are ambiguous and MUST be treated as unusable.
4. Otherwise (header absent, blank, unparseable or ambiguous) the key MUST be the right-most `X-Forwarded-For` element that parses as an IP and is not itself in the trusted set, walking right to left. The right-most element MUST parse: an unparseable right-most element fails closed to the peer instead of falling through to an older, client-controlled element. `X-Real-Ip` MUST never be consulted.
5. Otherwise the peer address MUST be the key.

The client-IP header name MUST be configurable through `CLIENT_IP_HEADER`, defaulting to `cf-connecting-ip` (the Cloudflare header). It MUST be validated like the other startup settings: non-empty and built only from RFC 9110 field-name characters, normalized to lowercase, so a typo aborts startup instead of silently disabling the header path. Absent or blank means the default.

The trusted-proxy set MUST be configured through `TRUSTED_PROXIES` (exact IPs or CIDRs) and MUST be empty by default. The opt-in and its consequence (all clients behind an unlisted proxy share one bucket keyed by the proxy's socket address) MUST be documented.

#### Scenario: Spoofed headers buy nothing from an untrusted peer

- GIVEN a peer outside `TRUSTED_PROXIES` sending different `X-Forwarded-For` and `cf-connecting-ip` values
- WHEN each attempt exhausts the login limit
- THEN each request is keyed by the peer's own socket address, so rotating either header never creates a new bucket

#### Scenario: Trusted proxy resolves the Cloudflare visitor

- GIVEN an operator-configured trusted-proxy set containing the peer (the Cloudflare edge)
- WHEN a login request carries `cf-connecting-ip: 203.0.113.7`
- THEN the key is `203.0.113.7`, not the edge address

#### Scenario: Configured header wins over XFF

- GIVEN a trusted peer carrying both a parseable client-IP header value and a spoofed `X-Forwarded-For`
- WHEN the key is derived
- THEN the client-IP header address is the key

#### Scenario: Missing or unusable header falls back to the XFF walk

- GIVEN a trusted peer with no client-IP header, or with a blank, unparseable or duplicated one
- WHEN the request carries an `X-Forwarded-For` chain
- THEN the right-most untrusted XFF element is the key
- AND when no XFF element is usable either, the peer address is the key

#### Scenario: Malformed XFF falls back to the peer

- GIVEN a malformed `X-Forwarded-For` value
- WHEN the request is processed
- THEN the peer address is used and requests never share a constant bucket

#### Scenario: Both limiters and the session row share the resolved IP

- GIVEN a trusted peer and a `cf-connecting-ip` visitor address
- WHEN a login is rate-limited, a `/api` request is counted, and a login succeeds
- THEN the login limiter and the `/api` limiter key their buckets by that visitor address
- AND `sessions.ip_address` stores the same visitor address, never the edge address

#### Scenario: ConnectInfo absent in tests

- GIVEN the `oneshot` harness without a connect-info extension
- WHEN the login handler runs
- THEN it uses the fixed local default and neither panics nor returns 500

### Requirement: Bounded Rate-Limiter State

The limiter maps MUST remove keys whose window is empty, MUST cap the number of distinct keys, and MUST tolerate a poisoned mutex by recovering the guard instead of panicking inside the request path. The IP and token-mint maps MAY evict the least-recently-active unprotected key when full. The account map MUST NEVER evict a protected entry (a verification in flight, a pending pacing gate, or a failure budget at its threshold): eviction of in-flight state would allow two verifications for one account at once, and eviction of paced state would silently reset an actively attacked budget. When the account map is at its cap and every entry is protected, admission MUST fail closed with `429` (scope `load`) without inserting the newcomer; when no new account entry can be stored, a failed attempt MUST still count against the source but MUST NOT grow the map. Release MUST free capacity again.

#### Scenario: Key count stays bounded

- GIVEN repeated requests using many distinct keys
- WHEN the limiter is inspected
- THEN the number of retained keys never exceeds the cap

#### Scenario: Expired key is removed

- GIVEN a key whose window is empty
- WHEN the limiter is inspected
- THEN the key is gone

#### Scenario: Block survives eviction pressure

- GIVEN a key currently blocked by the 10-per-15-min rule
- WHEN other keys are inserted up to the cap
- THEN the blocked key still returns 429

#### Scenario: Protected account entries are never evicted

- GIVEN the account map is at its key cap with in-flight or paced entries
- WHEN another account attempts to log in, or a new failure arrives
- THEN no protected entry is removed, the map stays at its cap, and the attempt is refused (`429`, scope `load`) or its account failure is dropped while the source failure still counts
- AND once a slot is released a new account is admitted again

#### Scenario: Poisoned mutex does not panic

- GIVEN a panic occurred while the limiter lock was held
- WHEN a login request acquires the lock
- THEN the guard is recovered and the request is processed

### Requirement: Session Device Metadata

`POST /login` MUST persist the request's `User-Agent` in `sessions.user_agent` alongside `ip_address`, so `GET /api/sessions` can show the device/browser of each session (S1). The value MUST be sanitized before storage: control characters (CR, LF, ESC) stripped, length bounded to 256 characters, blank or non-visible-ASCII values stored as `NULL`. `GET /api/sessions` MUST return exactly the stored value; `token_hash` remains excluded.

#### Scenario: Login stores the device string

- GIVEN a login request with `User-Agent: Mozilla/5.0 ...`
- WHEN the credentials are correct
- THEN the created `sessions` row carries that `user_agent` and the resolved client `ip_address` (see *Client IP Resolution*)
- AND `GET /api/sessions` returns the same string for that session

#### Scenario: Hostile User-Agent is bounded

- GIVEN a 4 KB `User-Agent` containing CR/LF
- WHEN the login succeeds
- THEN at most 256 characters are stored, with no control characters

#### Scenario: Missing User-Agent stays unknown

- GIVEN a login request without `User-Agent`
- WHEN the login succeeds
- THEN `sessions.user_agent` is `NULL`

### Requirement: Distributed Login Attempt Mitigation

`POST /login` MUST take one atomic admission decision before any database read or Argon2 verification (`LoginRateLimiter::try_admit_login`). Under a single lock acquisition, admission MUST enforce: the per-peer failure budget (10 failures / 15 min), a process-wide cap of 4 concurrent verifications, a per-account cap of 1 concurrent verification, and per-account pacing once 5 failures accumulated inside the 15-minute window. Pacing MUST start at 1 second, double per extra failure and never exceed 30 seconds or the failure window.

An admission MUST reserve its slot immediately, and the outcome MUST be recorded and the slot released in the same critical section (`LoginAdmission::failure` / `success`), so no check-then-record race can admit two verifications for one account. When verification has already started on the blocking thread, its admission slot MUST stay held until that work resolves and the attempt MUST record its outcome exactly once there even if the request future is cancelled or times out (a rejected credential still charges exactly one failure). Slots MAY be released without recording a failure only when verification never started, for example a database error before dispatch or a blocking closure dropped before it runs. Pacing MUST be keyed on the normalized submitted e-mail, MUST apply identically to real, inactive and non-existent accounts (no existence disclosure), MUST be cleared as soon as the submitted password verifies for an active account — inside the blocking verification step, before the session row is created — and MUST expire on its own (no persistent lockout state). The account's failures MUST be cleared at that same point, so a verified attempt whose session insert then fails, or whose request is cancelled after verification, still clears them; clearing there is safe because a correct password already defeats the budget, and the anti-lockout rule that a verified password never leaves the owner charged against the gate depends on it. An admission that cannot be recorded without evicting protected state MUST fail closed with `429` (scope `load`) instead. A throttled attempt MUST answer `429` with `Retry-After` before touching the database or running Argon2. All of this is enforced inside one process only: it is not distributed protection (see the limitations).

Known limitations and availability tradeoffs (MUST remain documented while true):

- Enforcement is **per process only** (`std::sync::Mutex` plus in-memory timers). This is NOT distributed protection: N replicas each enforce their own budget and pacing (up to N× the effective attempt rate), and a restart forgets every failure and pacing gate. Cross-process enforcement would need a shared store (Redis or a database), which is out of scope.
- Each refusal carries a `Retry-After` of at most 30 seconds, but the owner's **total** wait is NOT bounded: a sustained attacker who keeps failing renews the account gate after every admitted attempt, so the owner can be deferred for as long as the attack continues. Nothing is permanently locked — there is no persistent lockout row, the gate expires by itself, and a verified password clears it.
- Process-wide saturation (`4` concurrent verifications, or an admission table full of protected accounts) answers `429` to **every** caller, including the legitimate owner, for as long as the capacity is occupied. The caps protect CPU/memory at that availability cost; requests are refused, never queued.
- Normalization trims and lowercases only: provider aliases (`user+tag@`) and homoglyphs are distinct keys.
- The caps bound concurrency and rate; they do not make a weak password safe, and they do not stop a single attempt with a leaked password.
- Cross-account credential stuffing (one guess per account from many sources) is bounded by the per-source budget and the process-wide concurrency cap, but not by the per-account pacing. A global failure budget was rejected because it would let an attacker turn legitimate logins into `429`s.

#### Scenario: Parallel burst cannot multiply guesses

- GIVEN N concurrent requests for one account from N different addresses
- WHEN they are admitted simultaneously
- THEN exactly one runs Argon2 at a time and the rest answer `429` with `Retry-After: 1`

#### Scenario: Distributed guessing is paced

- GIVEN 5 failures for one account from distinct addresses inside 15 minutes
- WHEN a fresh address tries that same account
- THEN the answer is `429` before any DB or Argon2 work, with `Retry-After` at most 30 seconds

#### Scenario: Owner recovers when guessing stops

- GIVEN an account under pacing and no new failed attempt arriving
- WHEN the owner submits the correct password after the current delay
- THEN the submitted password verifies, failures plus pacing are cleared before session creation, and the login succeeds

#### Scenario: Sustained attack can defer the owner

- GIVEN an attacker keeps producing failed attempts for the owner's account
- WHEN the owner retries during the attack
- THEN each refusal carries a bounded `Retry-After`, but no total-wait bound is promised: the sustained failures renew the gate (documented availability tradeoff; no persistent lockout is created)

#### Scenario: Global saturation also refuses the owner

- GIVEN the process-wide verification cap or the protected admission table is full
- WHEN the owner attempts to log in
- THEN the answer is the generic `429` until capacity is released; requests are never queued

#### Scenario: Unknown and inactive accounts are indistinguishable

- GIVEN a non-existent account and a real account with the same failure history
- WHEN each is attempted
- THEN both answer the same `429` status, `Retry-After` bound and body

#### Scenario: Database failure does not burn the budget

- GIVEN an admitted attempt whose user lookup fails
- WHEN the request ends with 500
- THEN no failure is recorded and the account slot is released

#### Scenario: Cancellation while verification runs keeps the slot reserved

- GIVEN an admitted attempt whose Argon2 verification has already started on the blocking thread
- WHEN the request future is cancelled or times out
- THEN the process-wide and per-account admission slots stay held until that verification finishes
- AND the attempt resolves through the normal `failure` / `success` accounting exactly once

#### Scenario: Cancellation before verification starts releases without a charge

- GIVEN an admitted attempt whose blocking verification has not started
- WHEN the request is cancelled before the closure runs
- THEN the admission slots are released and no failure is recorded

### Requirement: Security Event Log

The system MUST emit structured security events on the `security` tracing target for login success, login rejection, login throttling, logout, session revoke-all and API-token create / revoke / revoke-all (S3). The emitted payload per event is exactly:

- `login.success`: `user_id`, `session_id`, `account_ref`, `ip`, `user_agent`, `ttl_hours`
- `login.failure`: `account_ref`, `ip`, `user_agent` — deliberately no reason and no user id, so unknown, inactive and wrong-password attempts stay indistinguishable
- `login.throttled`: `account_ref`, `ip`, `scope` (`ip` / `account` / `load`), `retry_after_secs`
- `logout`: `user_id`, `revoked` (false for an idempotent repeat)
- `sessions.revoked`: `user_id`, `revoked` (sibling sessions closed)
- `token.created`: `user_id`, `token_id`, `prefix`, `expires_at`
- `token.revoked`: `user_id`, `token_id`
- `tokens.revoked_all`: `user_id`, `revoked` (tokens closed)

Only the login events carry a client IP address (the resolved client address, not the raw socket peer when a trusted proxy supplies it); logout, session and token events do not. `account_ref` is an unsalted truncated SHA-256 of the normalized e-mail: pseudonymization for correlation, NOT anonymization (a low-entropy address stays dictionary-attackable), and it never replaces the raw address in the same line. Events MUST NOT include passwords, raw session or API tokens, token hashes, `Authorization`/`Cookie` headers, request bodies, or unbounded client text. Rejections that identify no owner MUST NOT emit user-attributed events.

Log availability MUST be accurate: events are written to the process `tracing` log only and are NOT durable — there is no database write, no shipping and no retention here, so a restart/redeploy loses anything the sink has not already shipped. Without a non-blank `RUST_LOG`, the default filter MUST be `error,security=info`, so the `security` target is never silently dropped; any non-blank `RUST_LOG` MUST be honored exactly. `backend/migrations/0017_mcp_audit_log.sql` exists in the repository, but its own header marks it pending owner decision (not applied to production) and it is an MCP tool-audit table, not auth security events, so it is not a durable store for this log even if it were applied.

#### Scenario: Login success is traceable without secrets

- GIVEN a successful login
- WHEN the security log is inspected
- THEN one `login.success` event carries `user_id`, `session_id`, `account_ref`, `ip`, `user_agent` and `ttl_hours`
- AND it contains no password, token, token hash or `Authorization` header

#### Scenario: Rejections, throttles, logout and token events are logged

- GIVEN a rejected login, a throttled login, a logout, a session revoke-all and token create / revoke
- WHEN the security log is inspected
- THEN each is represented by its own event with exactly the payload listed above

#### Scenario: Sensitive material never reaches the log

- GIVEN any login request
- WHEN the emitted security events are formatted
- THEN the output contains no password, raw token, token hash, `Bearer` credential or raw e-mail

#### Scenario: Security events are visible without RUST_LOG

- GIVEN the process starts without `RUST_LOG` (or with a blank one)
- WHEN a login succeeds, fails or is throttled
- THEN the `security` target is filtered at INFO through the default `error,security=info` and the event reaches the process log
- AND a non-blank `RUST_LOG` is still applied exactly as the operator wrote it, including one that hides these events

### Requirement: Logout — Token Revocation

The system MUST revoke the calling session via `POST /logout` with `Authorization: Bearer <token>`.

#### Scenario: Successful logout

- GIVEN an active session (`revoked_at IS NULL`, `expires_at > now()`)
- WHEN `POST /logout` with its Bearer token
- THEN status 204, DB row updated `revoked_at = now()`; subsequent use of same token yields 401

#### Scenario: Logout without token

- GIVEN no `Authorization` header
- WHEN `POST /logout`
- THEN status 401 with envelope `UNAUTHORIZED`

### Requirement: Auth Middleware and GET /me

The system MUST protect `GET /me` (and future private routes) with middleware that: extracts `Bearer <token>`, computes `SHA-256(token)` hex, queries `sessions` where `token_hash=$1 AND revoked_at IS NULL AND expires_at > now()`, joins `users` and `user_preferences`, and injects user context. It MUST fail closed on any error.

#### Scenario: Valid token returns profile

- GIVEN an active session and `user_preferences` row (currency `COP`, locale `es-CO`, timezone `America/Bogota`)
- WHEN `GET /me` with `Authorization: Bearer <valid>`
- THEN status 200 with `{ id, email, display_name, preferences: { currency_code, locale, timezone, dashboard_layout } }`; no `password_hash` or `token_hash` in response

#### Scenario: Expired session rejected

- GIVEN `sessions.expires_at < now()`
- WHEN `GET /me` with its token
- THEN status 401, `code` `UNAUTHORIZED`

#### Scenario: Revoked session rejected

- GIVEN `sessions.revoked_at IS NOT NULL`
- WHEN `GET /me` with its token
- THEN status 401 even if `expires_at` is future

#### Scenario: Missing or malformed Bearer

- GIVEN header absent or not `Bearer <token>`
- WHEN `GET /me`
- THEN status 401 with envelope; handler is never reached

### Requirement: Auth Security Invariants

The system MUST never log `password`, `password_hash`, or raw `token`; MUST use constant-time comparison for hashes where applicable; MUST return identical 401 messages for bad email vs bad password.

#### Scenario: Password never appears in logs

- GIVEN `POST /login` with any password
- WHEN server logs the request
- THEN logs contain `email` (or its hash) and `x-request-id` but no `password` substring and no raw `token`

#### Scenario: Security events follow the same redaction contract

- GIVEN any audited authentication action (login, throttle, logout, session or token revocation)
- WHEN the `security` target is inspected
- THEN no password, raw token, token hash, `Authorization`/`Cookie` header or raw e-mail appears

#### Scenario: Token hash not reversible via API

- GIVEN a valid token
- WHEN any endpoint returns session data
- THEN `token_hash` is never exposed; only DB stores the hash

### Requirement: Preferences Persistence

The system MUST expose `PATCH /me/preferences` accepting a partial body of `{ currency_code, locale, timezone, dashboard_layout }`. Only supplied fields SHALL be updated; omitted fields MUST remain unchanged. The endpoint MUST return 200 with the merged preferences object. Invalid values (unknown currency code, malformed locale/timezone) MUST return 422.

#### Scenario: Partial update of dashboard layout

- GIVEN a user with `currency_code: "COP"`, `dashboard_layout: null`
- WHEN `PATCH /me/preferences` with `{ dashboard_layout: { widgets: [{ id: "monthly-flow", type: "chart", order: 0, size: "lg" }] } }`
- THEN the response is 200 with the new `dashboard_layout` and `currency_code` still `"COP"`

#### Scenario: Invalid timezone rejected

- GIVEN an authenticated user
- WHEN `PATCH /me/preferences` with `{ timezone: "Not/AZone" }`
- THEN the system returns 422 and no field is modified

#### Scenario: Unauthenticated request

- GIVEN no `Authorization` header
- WHEN `PATCH /me/preferences`
- THEN the system returns 401 with envelope `UNAUTHORIZED`

### Requirement: Client-Side 401 Handling Contract

Any authenticated endpoint that receives an expired, revoked, or malformed token MUST return 401 with the JSON envelope `{ code: "UNAUTHORIZED", message: string }` and MUST NOT return 403 for authentication failures. Clients rely on this contract to perform a single-flight redirect to login and clear stored tokens.

#### Scenario: Expired token returns 401 envelope

- GIVEN a request with an expired bearer token to any protected endpoint
- WHEN the request is processed
- THEN the response is 401 with body `{ code: "UNAUTHORIZED", ... }`

#### Scenario: 403 is not used for auth failures

- GIVEN any request failing authentication (missing, malformed, expired, or revoked token)
- WHEN the request is processed
- THEN the response status is 401 (never 403)
