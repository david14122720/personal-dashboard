# health-checks Specification

## Purpose

Split probes for orchestration: cheap liveness vs DB-aware readiness. No auth required.

## Requirements

### Requirement: Liveness Probe GET /health

The system MUST expose `GET /health` that returns 200 without touching the database or requiring auth. It MUST include `x-request-id`.

#### Scenario: Liveness always 200

- GIVEN the Axum process is running (DB up or down)
- WHEN `GET /health`
- THEN status 200, body `{ status: "ok" }` (or `{ status: "healthy" }`), header `x-request-id` present; no DB query executed

#### Scenario: Liveness unauthenticated

- GIVEN no `Authorization` header
- WHEN `GET /health`
- THEN still 200; middleware skips auth for this path

### Requirement: Readiness Probe GET /ready

The system MUST expose `GET /ready` that executes `SELECT 1` with a bounded timeout (≤ 2 s) via `PgPool`. On success returns 200 `{ status: "ready" }`; on failure/timeout returns 503 `{ status: "not-ready" }`. It MUST include `x-request-id`.

#### Scenario: Ready when DB reachable

- GIVEN `PgPool` can `SELECT 1` within timeout
- WHEN `GET /ready`
- THEN status 200, body `{ status: "ready" }`

#### Scenario: Not-ready when DB down or timeout

- GIVEN PG is unreachable or `SELECT 1` exceeds 2 s
- WHEN `GET /ready`
- THEN status 503, body `{ status: "not-ready" }`, no panic, no stack trace, `x-request-id` present

#### Scenario: Readiness unauthenticated and not rate-limited as login

- GIVEN no `Authorization` header
- WHEN `GET /ready`
- THEN it runs without auth and is not counted toward login rate limit

### Requirement: Readiness Probe Cannot Starve the Pool

`GET /ready` is unauthenticated, so any client that can open a socket may call it, while the pool it borrows from has five connections shared with authenticated traffic. Concurrent probes MUST share a single in-flight `SELECT 1` instead of taking one pool waiter each, and a successful result MUST be reused for a short window configured by `READY_PROBE_CACHE_SECONDS` (default 5 s, clamped to 60 s, a non-numeric or negative value keeping the default). A failed or timed-out probe MUST NOT be cached, so recovery is immediate. The response contract MUST NOT change: 200 `{ status: "ready" }` on success, 503 `{ status: "not-ready" }` otherwise, both with `x-request-id`, both unauthenticated, both outside the `/api` timeout, and neither stamped with a cache policy. The pool's connection count and acquire timeout MUST NOT change.

#### Scenario: A burst shares one query

- GIVEN many concurrent requests to `GET /ready`
- WHEN they arrive while no successful answer is cached
- THEN exactly one `SELECT 1` runs and every caller receives that same result

#### Scenario: A stale in-flight probe cannot block the endpoint

- GIVEN a probe that was abandoned without finishing (panic or shutdown)
- WHEN a later request arrives after the bounded wait
- THEN it starts its own probe and answers normally

#### Scenario: Failure stays uncached

- GIVEN the database is unreachable
- WHEN `GET /ready` is called twice
- THEN each call attempts its own probe and both answer 503

### Requirement: Probes Exempt from the API Request Timeout

`GET /health` and `GET /ready` MUST remain outside the `/api` request timeout. Their existing contracts are unchanged: liveness returns 200 without touching the database, readiness returns 200/503 within its own ≤ 2 s `SELECT 1` budget, and neither probe MUST be answered with a timeout status introduced by the API layer.

#### Scenario: Liveness unaffected by the timeout layer

- GIVEN the timeout layer is installed on `/api`
- WHEN `GET /health` is requested, including while a slow `/api` handler runs
- THEN it returns 200 `{ status: "ok" }` with `x-request-id` present

#### Scenario: Readiness keeps its own budget

- GIVEN PG is unreachable
- WHEN `GET /ready` is requested
- THEN it returns 503 `{ status: "not-ready" }` within its ≤ 2 s probe budget, not a timeout status from the API layer

#### Scenario: Probes stay unauthenticated and out of the login limit

- GIVEN no `Authorization` header
- WHEN either probe is requested
- THEN neither requires auth nor counts toward the login rate limit
