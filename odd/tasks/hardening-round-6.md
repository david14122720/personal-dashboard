# Hardening round 6 — close the round 5 leftovers

Branch `feat/hardening-round-6` from `main` `95cef4b`. Two code/doc tasks and one owner-action list; everything else the round 5 log named as a candidate stays a decision, not an assumption.

## Specs

- **S1** (owner request, verbatim). `teminal lo que falta y al final dame la lista de lo que me toca a mi y como hacerlo vale dale`
- **S2** (residual from round 5 S6, measured). A cold visit to `/dashboard/finance/compare/` MUST cost one `GET /api/me`, not two. Today the page calls its hooks (`usePreferences` among them) above the `SessionGate` it renders (`page.tsx:43-52` vs `:122`), so the gate probes `/api/me` and the preferences hook then fetches the same endpoint again. The gate must still hold the shell until the probe answers, and no dashboard route may paint its shell before the probe — the route test in `SessionGate.test.tsx` pins that.
- **S3** (housekeeping). The two local branches `feat/cierre-8-puntos` and `feat/habitos-form-simple` are removed from the local clone once their content is proven to be in `main` or superseded. Nothing on `origin` is deleted or rewritten.
- **S4** (owner action list). Everything the round 5 log listed as a candidate that needs an owner decision, or an operational step, is reported back as a concrete list with steps — not silently implemented and not silently dropped.

## Tasks

- **T1** (S2) — move the preferences consumer under the gate in `frontend/app/dashboard/finance/compare/page.tsx` and add the `/api/me` count assertion, test-first. Route: inline (one file plus its test). Status: done (`9244c24`).
- **T2** (S3) — delete the two superseded local branches. Route: inline. Status: done (local branches removed with `-D` after L2's supersession evidence).
- **T3** (S4) — write the owner action list into the closing report and the log. Route: inline.

## Log

- **L1** (owner request, verbatim). `teminal lo que falta y al final dame la lista de lo que me toca a mi y como hacerlo vale dale`
- **L2** (evidence, explorer `mxp6t9rk-1-60lz`). Compare: hooks at `page.tsx:43-52` run before `SessionGate` at `:122`; `SessionGate.test.tsx:163-185` pins the placeholder and the single probe, and stubs every hook the route calls, so a split under the gate stays renderable. Notes brief: no backend truncation exists (`notes.rs:56,58` select the full `body`), so the round 5 data-loss hazard was moot — nothing to fix there. Verdict cache already carries a bounded TTL (15 s default, 60 s hard max, `auth.ts:75-78,113-114`). `api_tokens.scopes` is decorative (`migrations/0009_api_tokens.sql:18`, never read in authorization). Local branches: `feat/cierre-8-puntos` holds two cherry-picks already in `main` plus a branch-only docs commit; `feat/habitos-form-simple` was superseded by the full-field modal now in `main`.
- **L3** (owner list input, observed). Dokploy application `fhhbVxFYT1qyQEeh90sOo` (`app-navigate-redundant-sensor-jgfww5`) reports `autoDeploy: false`, so a push to `main` does not deploy: the owner must trigger it.

- **L4** (T1 evidence, observed). A new test asserts one `GET /api/me` per cold visit; it failed with `expected 2 to be 1` before the split, so the RED was real. The split moved the read hooks into a `CompareScreen` child under the gate. Five existing tests then failed for a timing reason, not a semantic one: the category options now arrive after the probe answers, so picking `c1` before they exist left the select empty. Each was fixed by awaiting the option first — the same thing `pickCategories` now does — and no assertion was dropped (whitespace-only diff confirms only the split plus the waits). Full frontend matrix: 67 files / 866 tests, tsc clean, eslint clean; `git diff -w` against `95cef4b` is 31 insertions and 6 deletions across the two files. The independent verifier admission rejected the handoff because this tool call did not carry a supported `Risk: item N` line (the earlier message carried the item number in prose), so per its instruction the focused test and suite were run inline instead of relaunching.
- **L5** (T2 evidence, observed). `feat/cierre-8-puntos` deleted: its two code commits are already in `main` by cherry-pick (`0a190f7`, `d22a220`) and the third is a branch-only docs commit for a document that exists locally. `feat/habitos-form-simple` deleted: it simplified the habit form to name-only, which `main` superseded with the full-field modal. Neither existed on `origin`, so nothing was lost remotely.
