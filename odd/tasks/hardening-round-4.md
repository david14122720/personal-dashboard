# Hardening session round 4 — MCP admission budget and CI gate pinning

Branch: `feat/hardening-round-4` from `main` at `6ceabd8`. Owner-delegated scope: "haz una sesión de endurecimiento" with the tooling refreshed from Context7. No migrations. No public contract change to the backend API.

## Specs

- **S1** (verbatim, owner request): "gracias amigo, ahora has una sesion de endurecimiento por favor y actualiza todo con tu mcp de contex7 dale"

- **S2** (assumption; scope delegated by the owner as in the previous hardening sessions, "tu elige que endurecer"). `POST /mcp` gains a per-source admission budget evaluated **before** `authenticate`: requests beyond the budget answer `429` with `Retry-After` and MUST NOT reach the backend validator (no `GET /api/me`, no session lookup, no session creation). The budget is configurable through an environment variable with a validated default, is per process, and never changes the status codes of requests inside the budget. Existing controls stay exactly as they are: `hostGuard` before body parsing, the bearer-only credential rule (no environment fallback), the session cap, and the body limit.

- **S3** (assumption; supply chain of the gate itself). The `dependency-audit` job installs `cargo-audit` at a **fixed version** instead of floating to the newest release, so the gate cannot change behavior under a green run. The pinned version MUST be the one the current run was validated with.

- **S4** (assumption; documentation truth). Comments that contradict shipped behavior are corrected in place, and the two open security decisions this session found are recorded as **owner decisions**, not implemented unilaterally: (a) with `TRUSTED_PROXIES` empty behind a proxy every client shares one bucket, so the login and `/api` budgets become global; (b) logout does not cascade-revoke API tokens.

**Out of scope** (explicitly excluded): any change to the login admission policy (the exchange for a global budget was already decided and documented in `openspec/specs/session-auth/spec.md`), the `TRUSTED_PROXIES`/client-IP configuration itself, the baked `MCP_ALLOWED_HOSTS` default (removing it would fail the current deployment closed), dependency majors, and `backend/Cargo.toml` (owner-owned modification).

## Tasks

- **T1** (S2) — per-source admission budget for `POST /mcp` in `mcp-dashboard/src/index.ts`, evaluated before `authenticate`, with `node --test` coverage: over-budget answers 429 without touching the validator, inside-budget is unchanged, and a second caller is unaffected. Route: inline.
- **T2** (S3) — pin `cargo-audit` in `.github/workflows/ci.yml` to the version the last green run used. Route: inline.
- **T3** (S4) — correct the two stale comments in `backend/src/routes/tasks.rs` and `backend/src/routes/events.rs` that still describe the pre-F-19 422/404 split. Route: inline.
- **T4** (S2/S4) — update `openspec/specs/mcp-dashboard/spec.md` with the new requirement and record the two owner decisions in this document. Route: inline.

## Log

- **L1** (owner, verbatim): "gracias amigo, ahora has una sesion de endurecimiento por favor y actualiza todo con tu mcp de contex7 dale"
- **L2** (read-only map, explorer `mxgagz8m-2-ey7g`, at `6ceabd8`). Audit run 2 (`odd/security-audit/2026-11-14/REPORT.md`) findings F-09..F-20: twelve of thirteen closed at HEAD with code evidence; only **F-12 is partial** (the account gate paces instead of blocking, but the source bucket still refuses *before* verification with up to 15 minutes, and with `TRUSTED_PROXIES` unset behind a proxy every client shares that key). New gaps found: (a) **`POST /mcp` has no admission budget** — each request runs an uncached `GET /api/me` (verdict cache 128 entries / 15 s), so 129 random bearers per 15 s spend the backend's shared 600/min `/api` budget from the container IP and 429 the owner's own MCP traffic; (b) logout updates `sessions` only (`GET/DELETE /api/tokens` is the separate opt-in path); (c) `cargo install cargo-audit --locked` with no `--version`; (d) `Dockerfile` bakes `MCP_ALLOWED_HOSTS=192.168.50.120`; (e) two stale comments contradict the F-19 uniform-422 fix. Verified sound and left alone: CSRF, `__Host-` cookie flags, CSP with hashed inline scripts and no `unsafe-inline`, no CORS, static cache split, compose `no-new-privileges`/`cap_drop`, non-root container.
- **L3** (Context7 evidence, `/modelcontextprotocol/typescript-sdk` at 1.32.2). The SDK's documented shape for this layer is `requireBearerAuth({ verifier, expectedResource })`: the credential is verified and `req.auth` is set **before** `/mcp` dispatches, and unverifiable tokens get `401 invalid_token`. This repo already implements that contract by hand (`src/auth.ts` validator against `GET /api/me` with a bounded verdict cache, `src/index.ts:309-318`); the missing piece is the admission budget in front of it, which the SDK docs do not provide, so it is implemented app-side. `/websites/rs_tower-http` was consulted for the header layer API and confirmed the backend's existing `SetResponseHeaderLayer::overriding` usage is current for 0.7.
- **L4** (orchestrator decisions). D1: F-12 is **not** changed. Making the source bucket per-account would restore owner availability but re-open cross-account credential stuffing, which the spec currently bounds *only* with the source budget (`session-auth/spec.md:204`); the real fix is configuring the trusted proxy / client-IP header, which the owner declined on 2026-12-05. D2: logout cascade-revoking API tokens is a product decision (it kills MCP/CI credentials) and stays out of code. D3: `MCP_ALLOWED_HOSTS=192.168.50.120` stays, because removing the default would make the current deployment fail closed.
