# Frontend hardening round 2

Objective: second frontend-focused hardening round plus upgrades to the latest dependency versions. · Branch: `feat/frontend-hardening-round-2` off `main`.
Delivery: commit per work unit, then merge/push to `main` at the end (user explicitly requested). · Test runner: `pnpm test`, `pnpm run build`, `pnpm exec playwright test --list` in `frontend/`.

## Specs

- **S1** (user-requested, verbatim): "no no toques deploy amigo has una segunda ronda de endurecimiento enfocado en el frontent por favor y usa tu mcp de contex7 para actualizar todo a la ultmia version tambien vale con buenas practicas y sube todo al final a github a main dale"
- **S2** (assumption): Update all frontend dependencies to the latest versions with pnpm (`pnpm outdated` shows: next 16.4.6->16.5.0, vite 8.3.8->8.4.1, vitest 5.1.0->5.1.2, recharts 3.11.1->3.11.3, msw 3.0.7->3.0.8, postcss 8.5.32->8.5.34, @playwright/test 1.65.1->1.65.2, @types/node 26.6.6->26.6.11, @types/react 19.3.0->19.3.3, @vitejs/plugin-react 6.3.0->6.3.1), keeping tests and build green.
- **S3** (assumption): Frontend security hardening round 2, with these confirmed items:
  - (a) `app/login/page.tsx:105` shows raw server error text; use the existing `serverMessage()` gate from `lib/api/client.ts` with a test asserting a 500 with internal text shows only generic copy.
  - (b) `lib/api/client.ts:76-79` uses `startsWith("/login")` to suppress the 401 redirect; change to an exact match on `/login` or `/login/` with a unit test.
  - (c) `lib/api/client.ts:41` accepts any absolute `NEXT_PUBLIC_API_URL`, but CSP `connect-src` is `'self'` and CSRF requires same origin; reject non-relative values with a fallback to `/api` and a unit test.
  - (d) `app/layout.tsx:47-56` inline FOUC script is the only `dangerouslySetInnerHTML`; assert its exact body in `app/layout.test.tsx` so changes cannot silently break the CSP hash.
  - (e) `components/settings/ApiTokensPanel.tsx` keeps the raw API token in state and DOM; auto-clear after 60 seconds and on unmount, with a fake-timer test.
  - (f) Dashboard route pages (`app/dashboard/page.tsx`, `app/dashboard/ajustes/page.tsx`, `app/dashboard/ajustes/tokens/page.tsx`, `app/dashboard/ajustes/sesiones/page.tsx`, `app/page.tsx`) render dashboard chrome before `checkSession` resolves; render a neutral placeholder until the session resolves and extend `e2e/guards.spec.ts`.
  - (g) `tsconfig.json` `allowJs` is true with no JS sources: set it to false.
- **S4** (assumption): No eslint gate exists; `package.json` `"lint": "next lint"` cannot work on Next 16; add eslint with flat config (`eslint.config.mjs`, `eslint-config-next`), rules including `react/no-danger`, `no-script-url`, `no-console` for shipped code, a lint script, and a CI step before `pnpm test` in `.github/workflows/ci.yml`. Verify the current `eslint-config-next` flat config API through Context7 before writing it.
- **S5** (assumption): Supply chain: `pnpm-workspace.yaml` already uses `allowBuilds` (correct for pnpm 11; do NOT change it) and `minimumReleaseAge: 1440` may be added AFTER the dependency upgrade lands; pin the pnpm global install in `Dockerfile` (line 9, `npm install -g pnpm@11.23.0`) by integrity or the official mechanism; the CI `dependency-audit` job should audit dev dependencies too at moderate level only if the audit result is clean, otherwise record the exact findings.
- **S6** (assumption): `playwright.config.ts` `trace: "retain-on-failure"` and `e2e/productivity-layout.spec.ts` evidence PNG/metrics writes must not keep session cookies on disk; write evidence outside the repository and redact `pd_session`.
- **S7** (assumption): Lower-priority advisories to fix only if cheap and tested: CSP extras are backend (out of scope, record only); `lib/api/dashboard.ts` widgets shape validation is unverified, record only.

## Tasks

- **T1** — S2 — route: dependency upgrade across `frontend/` — status: pending.
- **T2** — S3 a-g — route: frontend security code fixes — status: pending.
- **T3** — S4 — route: eslint gate — status: pending.
- **T4** — S5 — route: supply chain and CI, after T3 — status: pending.
- **T5** — S6 — route: e2e artifacts, after T2 — status: pending.
- **T6** — S1-S7 — route: independent verification (high risk item 5 delivery/environment and item 2 authorization) — status: pending.
- **T7** — S1 — route: commit per work unit, merge to `main` and push at the end — status: pending.

## Log

- L1 (user, verbatim): "no no toques deploy amigo has una segunda ronda de endurecimiento enfocado en el frontent por favor y usa tu mcp de contex7 para actualizar todo a la ultmia version tambien vale con buenas practicas y sube todo al final a github a main dale"
- L2 (plan): Deploy is excluded from this round. The explorer claim about the pnpm item was refuted: `pnpm config list` verified that `allowBuilds` in `pnpm-workspace.yaml` is correct for pnpm 11, so it stays unchanged.
