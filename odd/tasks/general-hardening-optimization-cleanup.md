> Risk: S2 changes response headers every browser consumes and S3 changes static-file cache semantics on the shared serving layer. No stored data changes and no API payload contract changes.
# general-hardening-optimization-cleanup

Four-phase owner-requested pass: general hardening (scope chosen by the agent under the owner's explicit delegation), performance optimization, cleanup, and verification of the changes. Branch `feat/general-hardening-optimization` off `main` at `bd903ac`. Delivery: one work-unit commit per phase on the branch; no push, PR, or merge without explicit owner authorization. Test runners: `cd backend && cargo test --locked` (DB-gated tests self-skip without `DATABASE_URL`; run them against a throwaway Postgres), `cd frontend && pnpm test`, `pnpm run lint`, `pnpm run build`, `pnpm exec tsc --noEmit`.

## Specs

- **S1** (verbatim, owner request): "bien amigo vamos hacer una sesion de endurecimiento general tu elige que endurecer vale y otra session de optimizacion busca todas las oportunidades de optimizar el codigo y hacer que todo cargue mas rapido y luego una sesison de limpiesa y por ultimo una sesision de verificacion de los cambios dale"

- **S2** (assumption; the owner explicitly delegated the hardening scope: "tu elige que endurecer"). The app-owned security-header set gains `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `X-Permitted-Cross-Domain-Policies: none` and `X-XSS-Protection: 0` on every response the serving path produces (static assets, SPA fallback document, API JSON including its error responses). The four already-pinned headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, full CSP) keep their exact values. The app MUST NOT emit `Permissions-Policy` (edge-owned) and MUST NOT introduce any `Access-Control-Allow-*` header. `openspec/specs/backend-base/spec.md` and the pinning test are updated together.

- **S3** (assumption; optimization choice). Static responses carry a path-based cache policy: every GET/HEAD response under `/_next/static/` gets `Cache-Control: public, max-age=31536000, immutable` (Next.js emits content-hashed filenames there); every other non-API, non-`/health`, non-`/ready` GET/HEAD response, including the SPA fallback document, gets `Cache-Control: public, max-age=0, must-revalidate`. `/api` responses keep their existing `private, no-store` policy untouched, and `/health`/`/ready` stay unstamped. `ServeDir`'s ETag/Last-Modified conditional-request handling is preserved (304 responses keep working).

- **S4** (cleanup). Resolve the warnings produced by `cargo clippy --all-targets`, `pnpm run lint` and `pnpm exec tsc --noEmit` inside the repository, without behavior changes.

- **S5** (verification of the changes). Observed evidence from the full suites: `cargo test --locked` (unit plus DB-gated tests against a throwaway Postgres container), `pnpm test`, `pnpm run lint`, `pnpm run build`, `pnpm exec tsc --noEmit`. Disclose every unavailable check. This runtime denies subagent delegation, so no independent verifier and no Judgment Day run: that restriction is disclosed, never silently skipped.

**Out of scope** (explicitly excluded): `Permissions-Policy` and TLS/HSTS/WAF (edge-owned by Cloudflare), `TRUSTED_PROXIES` (owner decision, 2026-12-05: left empty), API pagination or payload contract changes, session-policy changes, dependency upgrades unless a demonstrated advisory requires one.

## Tasks

- **T1** (S2) — add the four hardening headers to the serving path, extend `assert_security_headers`, update `openspec/specs/backend-base/spec.md`. Route: inline. Status: pending.
- **T2** (S3) — static cache-control middleware by path, wired once in `assemble`, with focused tests and the spec requirement. Route: inline. Status: pending.
- **T3** (S4) — cleanup pass: clippy, eslint, tsc; fix real warnings, remove dead artifacts the checks reveal. Route: inline. Status: pending.
- **T4** (S5) — verification: backend suite with DB-gated tests on a throwaway Postgres, frontend test/lint/build, tsc. Route: inline. Status: pending.
- **T5** (S2) — dependency-audit evidence (`pnpm audit` frontend, `npm audit --omit=dev` mcp, `cargo audit` if installed). Route: inline. Status: pending.

Delivery forecast: ~250 authored changed lines total (additions + deletions, docs excluded); under the ~400-line work-unit heuristic, so one branch with one commit per phase and no publishing.

## Log

- **L1** (owner, verbatim): "bien amigo vamos hacer una sesion de endurecimiento general tu elige que endurecer vale y otra session de optimizacion busca todas las oportunidades de optimizar el codigo y hacer que todo cargue mas rapido y luego una sesison de limpiesa y por ultimo una sesision de verificacion de los cambios dale"
- **L2** (read-only map evidence, main at `bd903ac`). Already hardened in rounds 1–3 and not re-reported: CSRF middleware (`auth/csrf.rs`, fail-closed on `Origin`/`Sec-Fetch-Site`), `__Host-pd_session` Secure cookie, Argon2 on `spawn_blocking` with admission caps and a dummy-hash timing path, `private, no-store` on credentialed `/api` reads, logout cookie clearing, sessions list/revoke with security events, per-IP API rate limit plus login admission, 2 MiB body cap, 15 s API timeout, CSP with SHA-256 inline-script hashes, nostore/… header pinning, gzip/br compression, non-root Docker. CI already runs `cargo test` with Postgres, frontend lint/test/build, `cargo audit`, `pnpm audit --audit-level=moderate` (dev included), `npm audit` for `mcp-dashboard`, and gitleaks. Gaps found: (a) the header layer pins only four headers and no cross-origin isolation headers exist; (b) `ServeDir` sets `Last-Modified`/ETag and answers conditional requests, but no `Cache-Control` is emitted anywhere, so hashed `/_next/static/*` assets are revalidated on every visit; (c) no `LIMIT` exists in most list queries by design (`movements` explicitly forbids it, S3a), so pagination is out of scope; (d) `db.rs` pool is max 5 / acquire 5 s, adequate for the single-user app; (e) `frontend` already dynamic-imports both dashboard charts and uses `next/font`, so no bundle work is justified; (f) RDD switch: `receipt-driven development: off (decided by clone_local)`.
