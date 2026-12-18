# Hardening round 9 — Judgment Day on the MCP server and a general hardening pass

Branch: `feat/hardening-round-9` from `main` at `6135b84`. Owner delegated both the Judgment Day target and the hardening scope, with commit/push to `main` at the end as in previous rounds. No migrations. The owner's uncommitted `backend/Cargo.toml` (`[profile.dev] debug = 0`) is never staged.

## Specs

- **S1** (verbatim, owner request): "has un dia del jucio a alguno componete a tu consideracion que sea fragil en seguridad dale y has una sesion de endurecimiento general dale"
  - **S1a** (assumption; Judgment Day target chosen by the agent from the read-only security map): the target is the whole MCP HTTP server (`mcp-dashboard/src/{index,auth,admission,sessions,client,tools}.ts`, 2,466 lines) at snapshot commit `6135b84f525c0bf3db2a8eefbcb9c713f216bad6`. It is the largest credential-bearing surface without a prior blind Judgment Day. Exactly two blind judges run initial discovery against that frozen tree, with at most two fix/re-judgment rounds. Judgment Day is independent and creates no delivery authority; repo policy governs delivery.
- **S2** (verbatim, owner request; hardening scope delegated as in rounds 3–5). The general hardening session delivers concrete, low-risk, verifiable improvements:
  - **S2a** (CI): every push/PR runs the MCP suite (`npm ci`, `npm test` — typecheck + node tests) as its own CI job; superseded runs on the same ref are cancelled; every CI job declares a bounded `timeout-minutes`.
  - **S2b** (backend login body cap): `POST /api/login` refuses bodies larger than 8 KiB with 413, before the handler or JSON parsing of the oversized payload; every other `/api` route keeps the existing 2 MiB cap and every existing body-limit assertion stays green.
  - **S2c** (MCP runtime bounds): `MCP_MAX_SESSIONS` is clamped to [1, 512] (default 64), `MCP_SESSION_TTL_MS` to [1000, 86_400_000] (default 1,800,000), and `MCP_ADMISSION_PER_MINUTE` to [1, 10_000] (default 120); malformed values fall back to the default. No env value can turn session retention or admission budgets effectively unbounded.
  - **S2d** (MCP admission behind a reverse proxy): an opt-in `MCP_TRUSTED_PROXIES` (validated comma list of IPs/CIDRs) lets Express derive the client IP from the forwarded chain only when the socket peer is in the trusted list, so two clients behind a shared proxy keep separate admission budgets. Default empty preserves today's socket-address behavior and never trusts forwarded headers. Invalid entries are ignored and documented in `mcp-dashboard/README.md` and the `Dockerfile` env comments.

**Out of scope** (residuals left deliberately, with reason): changing the backend `TRUSTED_PROXIES` empty default (owner decision, round 4); revoking API tokens on logout (owner decision); enforcing or deleting decorative `api_tokens.scopes` (product decision); lowering the MCP verdict-cache TTL (accepted trade-off, round 5); pinning Docker base images by digest (needs an image build to verify); any schema migration.

## Tasks

- **T1** (S1) — Judgment Day on the MCP server at `6135b84`: two blind judges, canonicalize/freeze rows, fix only severe rows within at most two rounds, final verification and terminal judgment. Route: subagents `jd-judge-a`/`jd-judge-b` (+ `jd-fix-agent` if a severe row survives). Status: pending.
- **T2** (S2a) — CI: MCP job + concurrency + per-job timeouts. Route: inline. Status: pending.
- **T3** (S2b) — backend login 8 KiB body cap with RED/GREEN tests. Route: inline. Status: pending.
- **T4** (S2c) — MCP bounded runtime config with tests. Route: inline. Status: pending.
- **T5** (S2d) — MCP opt-in trusted-proxy admission key with tests and docs. Route: inline. Status: pending.
- **T6** (S2) — full check matrix (backend, MCP, frontend, build) and delivery to `main` with CI green. Route: inline. Status: pending.

## Log

- **L1** (owner, verbatim): "has un dia del jucio a alguno componete a tu consideracion que sea fragil en seguridad dale y has una sesion de endurecimiento general dale"
- **L2** (read-only map, explorer `mxs9cemf-e-7v3j`). Recommended Judgment Day target: `mcp-dashboard/src/*` (~2,495 lines), no prior blind JD; concrete concerns: `index.ts:325` admission keys on `req.ip` with no proxy trust behind Traefik collapse all clients into one 120/min budget; `auth.ts:75-78` cache TTL window is an accepted round-5 tradeoff. Hardening candidates ranked: MCP env clamps (`index.ts:472-486`), login parses up to 2 MiB before validation (`login.rs:220-232`), CI omits `mcp-dashboard` tests and per-job timeouts/concurrency (`ci.yml`), Dockerfile `npm ci` runs install scripts as root, base images unpinned (out of scope). Earlier JD at `5e90792` covered `backend/src/auth/**` + `me.rs` per session record; not found in repo docs.
