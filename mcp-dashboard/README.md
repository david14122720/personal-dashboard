# personal-dashboard MCP (Streamable HTTP, TypeScript)

MCP HTTP server for the personal-dashboard Axum backend, using the
Streamable HTTP transport from `@modelcontextprotocol/sdk`. Exposes
CRUD for accounts, tasks, habits, notes, events and goals, plus
list/read access to categories, subscriptions, assets and
net-worth, token management (`list/create/revoke`) with preferences
read/update, a client-side dashboard summary, and the Exercise module
(context, profile, catalog, routines, sessions, history, stats) plus the coach
guide resource/prompt.

> Removed by change 2026-09-23-simplify-finance-productivity (S2):
> `list_budgets` is unregistered (`GET /api/budgets` no longer exists).
> Removed by the same change (S3a): `list_transactions`,
> `create_transaction`, `update_transaction`, `delete_transaction`,
> `stats_transactions_by_category`, `stats_transactions_monthly_flow`
> (ledger eradicated end to end, migration 0011; see `objetivo.md`).
> `update_account` accepts the manual `balance` decimal string.

## Prereqs

- Node >= 18
- Backend running, e.g. `http://localhost:3001/api`

## Setup

```bash
cd mcp-dashboard
npm ci
npm run build
```

Copy the env template (create `mcp-dashboard/.env` locally, never commit it):

```bash
MCP_PORT=3101
PERSONAL_DASHBOARD_API_URL=http://localhost:3001/api
```

`.env.example` mirrors these keys. `PERSONAL_DASHBOARD_TOKEN` is ignored: the
server never reads a token from the environment (audit F-10, 2026-11-14), so a
request without a valid `Authorization: Bearer` header is always `401`.

## Run

```bash
npm start
# node dist/index.js — Streamable HTTP on :3101
```

Endpoints:

- `POST /mcp` — JSON-RPC over Streamable HTTP (`initialize`, `tools/list`,
  `tools/call`, ...). New `initialize` creates a session and returns
  `mcp-session-id`; subsequent calls send that header back.
- `GET /mcp` — SSE stream for a bound session (`mcp-session-id` required).
- `DELETE /mcp` — close a session (`mcp-session-id` required).
- `GET /healthz` — liveness probe outside MCP, returns `200 { "ok": true }`.

## Auth

Auth is **per-request**, never cached globally:

1. Get a token from the dashboard token screen (**Ajustes → tokens**) and send
   it as `Authorization: Bearer <token>` on **every** MCP HTTP request. There
   is no `login` tool and no way to bootstrap a credential over MCP.
2. The token is validated against the backend (`GET /api/me`) before any
   session is created or any tool is dispatched, and then forwarded for that
   request's tool calls. An invented or revoked token gets `401`, and there is
   **no environment fallback**: a missing or non-Bearer header is always `401`
   (audit F-09/F-10).
3. Definitive validation verdicts are cached per token for at most 15 s (default 5 s), so a
   revocation can take that long to take effect. A transient backend failure
   (network error, timeout, 5xx/429) is **not** cached as a rejection: the client
   gets `503` with `Retry-After` instead of `401`, and a previously valid token
   is served stale for a bounded 60 s grace window. Outbound validation calls
   are also capped by `MCP_VALIDATION_PER_MINUTE` (default 240/min, below the
   backend's default 600/min `/api` budget), so a distributed random-token
   flood cannot exhaust the bucket shared with valid tokens and tool calls;
   requests past the local budget fail fast with `503` + `Retry-After` without
   calling the backend.

## Runtime config

All limits are validated at startup; malformed or out-of-range values fall back
or clamp to the bounds below (hardening round 9, S2c).

| Variable | Default | Accepted range | Meaning |
| --- | --- | --- | --- |
| `MCP_PORT` | `3101` | integer 1–65535 | Port for `/mcp` and `/healthz`. |
| `PERSONAL_DASHBOARD_API_URL` | `http://localhost:3001/api` | URL | Backend API base. |
| `MCP_ALLOWED_HOSTS` | localhost only | comma list of hosts | Extra Host/Origin values allowed by the `/mcp` guard. |
| `MCP_ADMISSION_PER_MINUTE` | `120` | clamped 1–10000 | Per-source `/mcp` requests per minute before authentication. |
| `MCP_VALIDATION_PER_MINUTE` | `240` | clamped 1–480 | Outbound `/api/me` credential-validation calls per minute (leaves headroom below the backend's 600/min `/api` default; over budget answers `503` + `Retry-After`). |
| `MCP_MAX_SESSIONS` | `64` | clamped 1–512 | Maximum simultaneously retained MCP sessions (each owner is limited to half the cap by default, leaving slots for other principals). |
| `MCP_SESSION_TTL_MS` | `1800000` (30 min) | clamped 1000–86400000 | Idle session eviction TTL. |
| `MCP_TRUSTED_PROXIES` | empty | comma list of IPs/CIDRs | Reverse proxies whose `X-Forwarded-For` is trusted to derive the admission source. |

**Behind a reverse proxy** (Dokploy/Traefik, nginx, Caddy): the socket peer is
the proxy, so with the default empty `MCP_TRUSTED_PROXIES` every client shares
one admission budget. Set `MCP_TRUSTED_PROXIES` to the proxy's IP/CIDR(s) so the
admission budget keys on the real client. Forwarded headers are ignored unless
the socket peer itself is in that list, and Express resolves the chain
right-to-left, so a spoofed leftmost `X-Forwarded-For` entry neither mints a new
budget nor impersonates another client.

## Smoke test

```bash
# health
curl -s http://localhost:3101/healthz
# -> {"ok":true}

# initialize a session (captures mcp-session-id)
curl -s -i -X POST http://localhost:3101/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# list tools on the session
curl -s -X POST http://localhost:3101/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "mcp-session-id: <session-id>" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# call a tool with auth
curl -s -X POST http://localhost:3101/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "mcp-session-id: <session-id>" \
  -H "Authorization: Bearer <token>" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_accounts","arguments":{}}}'

# exercise tools smoke test (offline, deterministic fetch stub, after build)
npm run smoke:exercise
```

## Remote MCP client config

Any MCP client that supports remote (Streamable HTTP) servers:

```json
{
  "mcpServers": {
    "personal-dashboard": {
      "url": "http://host:3101/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

Replace `host` with the machine running `npm start` and `<token>` with a token
issued by the dashboard token screen (Ajustes → tokens). The `Authorization`
header is mandatory: there is no env fallback and no `login` tool.

## Tools

Auth: every request carries `Authorization: Bearer <token>` (from the dashboard
token screen, Ajustes → tokens); there is no `login` tool.

Accounts: `list_accounts`, `get_account`, `create_account` (name plus
optional currency/notes/color/icon; the strict schema rejects unknown
keys — no account type and no card field), `update_account`
(balance/notes/color/icon/is_archived; balance is user-owned manual data,
the "edit balance" path),
`delete_account` (blocked with 409 while the account has movements).

Movements (T2 Finanzas FULL): `add_expense` (POST /api/movements with
direction=expense), `add_income` (direction=income), `list_movements`,
`get_movement`, `update_movement` (expense/income only; transfers are
create/delete only — delete and re-create instead), `delete_movement`,
`transfer_money` (POST /api/movements/transfer: same-currency, distinct
owned accounts, no category). Money is always a decimal string
(e.g. `"25000.00"`), dates are `YYYY-MM-DD`. Charts/summaries: no backend
aggregate endpoint exists — build them client-side from `list_movements`
(see gap G2 in `odd/tasks/mcp-review-tokens.md`).

Tasks: `list_tasks`, `get_task`, `create_task`, `update_task`, `delete_task`.

Habits (read-only): `list_habits`, `get_habit`, `habits_today`,
`get_habit_streak`.

Goals: `list_goals`, `get_goal`, `create_goal`, `update_goal`, `delete_goal`.

Events: `list_events`, `get_event`, `create_event`, `update_event`,
`delete_event`.

Notes: `list_notes`, `get_note`, `create_note`, `update_note`,
`delete_note`, `search_notes`.

> Narrowed 2026-10-13 (owner decision, after auditing every productivity
> field against its real readers): these tools no longer accept fields the
> dashboard neither writes nor renders. `create_note`/`update_note`
> dropped `category_id` and `is_markdown`; `create_goal`/`update_goal`
> dropped `category_id`; `create_task`/`update_task` dropped `category_id`;
> `create_event`/`update_event` dropped `habit_id`, `goal_id`, `task_id`,
> `subscription_id` and `category_id`. With `debt_id` (below) that is 10
> fields. Kept on purpose: `tasks.goal_id` (the task card renders the goal
> name and the goal KPIs count it), `tasks.sort_order` (the list's own
> `ORDER BY sort_order ASC, created_at ASC`), and `goals.start_date`.
> `start_date` renders nowhere, but it is not inert: the backend validates
> `due_date >= start_date` and defaults `start_date` to today, so dropping
> it would have made a goal dated in the past impossible to create — the
> independent review caught that, and it was restored. The backend
> endpoints still accept the dropped keys — only this server stops
> advertising and forwarding them, and a client that still sends one is
> ignored rather than failed (these schemas strip unknown keys).
>
> `debt_id` (events) is the exception to "the backend still accepts it":
> migration 0013 drops the column, so the backend rejects the key with
> 422 on every call. Advertising it was a guaranteed failure.

Catalogs: `list_categories` (read-only here: the backend does expose
`POST /api/categories` and `DELETE /api/categories/{id}`, but no MCP tool
wires them yet — the gap moved to the MCP side; see gap G1 in
`odd/tasks/mcp-review-tokens.md`),
`list_subscriptions`, `get_subscription`, `list_assets`, `get_net_worth`.

Config (tokens & preferences, T3): `list_tokens` (GET /api/tokens:
metadata only — id, name, prefix, scopes, timestamps; never the raw
secret or its hash), `create_token` (POST /api/tokens, session auth
only: returns the raw `pd_...` secret exactly once with
`Cache-Control: no-store` — copy it now, it is never stored nor shown
again; never log, commit, or share it), `revoke_token`
(DELETE /api/tokens/{id}: immediate soft revoke, idempotent),
`get_preferences` (reads `GET /api/me` and returns its `preferences`
object — no dedicated backend GET exists, see gap G3 in
`odd/tasks/mcp-review-tokens.md`), `update_preferences`
(PATCH /api/me/preferences: partial update, every value validated
before any write, invalid input is 422 and writes nothing).

Dashboard (read-only, T3): `get_dashboard_summary` — client-side
composition of `GET /api/accounts` + `GET /api/movements` +
`GET /api/tasks?view=today` + `GET /api/habits/today` into one JSON
snapshot. No backend aggregate endpoint exists (no `/stats` or
`/dashboard` route in `backend/src/main.rs`; the layout is
frontend-only) — aggregate `list_movements` locally for charts/totals
(see gap G4 in `odd/tasks/mcp-review-tokens.md`).

Audit log (T7, optional demo): `list_audit_log` — read-only view of the
in-memory, per-caller partitioned buffer (up to 100 `tools/call` outcomes
per caller, 200 total, newest-first, optional `limit` 1–200 default 50). A
flooding caller can only evict its own rows, never another principal's.
Every entry stores only
`occurred_at`, `tool`, `success`, `error_code` (`UNKNOWN_TOOL` |
`TOOL_ERROR` | null), `token_prefix` (masked: 8-char display prefix for
`pd_...` tokens, `session` for opaque session tokens, `none` when
absent), and `request_id` (UUID per call). NEVER stored: raw tokens,
hashes, tool arguments, bodies, headers. The buffer resets on restart —
durable Postgres design (additive `CREATE TABLE IF NOT EXISTS`, NOT
applied to prod) lives in `backend/migrations/0017_mcp_audit_log.sql`;
owner decision pending (see `odd/tasks/mcp-review-tokens.md` T7).

> Removed by change 2026-09-23-simplify-finance-productivity (S2):
> `list_budgets` (budgets eradicated end to end; see `objetivo.md`).
> Removed by the same change (S3a): `list_transactions`,
> `create_transaction`, `update_transaction`, `delete_transaction`,
> `stats_transactions_by_category`, `stats_transactions_monthly_flow`
> (ledger eradicated end to end, migration 0011; cached clients receive an
> unknown-tool error, accepted for this single-user deployment).
> Removed by change finance-simplify-movements (S-G): `list_debts`
> (debts eradicated end to end — routes `/debts*` gone, tables dropped by
> gated migration 0013; cached clients receive an unknown-tool error,
> accepted for this single-user deployment).
> Removed by change 2026-10-04-accounts-transfers-login-calendar (W1): the
> account type and the whole credit-card field layer (`type`,
> `credit_limit`, `statement_day`, `payment_due_day`). `create_account` now
> accepts `name` plus the optional `currency`/`notes`/`color`/`icon` and its
> strict Zod schema rejects unknown keys (a legacy `type` argument is a
> validation error, never silently stripped); `list_accounts`/`get_account`
> return the type-free backend response unchanged. Owner decision
> 2026-10-04: production held 0 credit-card accounts, so the layer was
> retired end to end (destructive migration 0016).

## Exercise module (T3 / phase 2b)

All 41 Exercise tools map 1:1 to the `/api/exercise/*` backend routes and
forward the request's validated Bearer token like every other tool. Their Zod
schemas are strict, with field descriptions, examples, ranges and defaults;
backend validation/conflict messages are surfaced actionably (the parsed
`error.message` + code, not only the raw HTTP body).

Context & profile:

- `get_context` — GET /api/exercise/context (`days_back` default 14,
  `days_ahead` default 3): profile + `profile_complete`, additive `body` block
  (same body summary as `get_body`), recent sessions with snapshot set logs,
  `last_done_by_exercise`, `muscle_status`, adherence, `unconfirmed_past`,
  planned routines and `unconfirmed_past` with per-item `has_media`,
  `user_notes`, hints and today's Bogota date. Call this first. `profile_complete`
  now requires `height_cm`, a current weight measurement, `birth_date` and
  (`sex_for_formula` OR `bmr_override_kcal`).
- `get_profile` — GET /api/exercise/profile (null when unset); includes the
  body-profile fields `height_cm`, `birth_date`, `sex_for_formula`,
  `activity_level`, `target_weight_kg` and `bmr_override_kcal`.
- `update_profile` — PUT /api/exercise/profile (full replace: call
  `get_profile` first and send the merged profile, including the new body
  fields; `limitations` stays stored/validated, use `"Ninguna"` when none).

Body data:

- `get_body` — GET /api/exercise/body?range=Nd (`range` default `90d`, `1 <= N
  <= 365`, e.g. `7d`, `30d`, `90d`, `180d`, `365d`): height, age, current
  weight, BMI + category/null, BMR/TDEE with labels, trend, measurement
  history within the range, `missing_fields` and `hints`.
- `log_weight` — PUT /api/exercise/measurements with `source: "agent"`
  (`date` defaults to today in Bogota; `weight_kg` 20–500 kg; optional
  `body_fat_pct`, `waist_cm`, `notes`).
- `list_measurements` — GET /api/exercise/measurements (`from`, `to`
  inclusive, optional, `YYYY-MM-DD`, `from <= to`).
- `update_measurement` — PATCH /api/exercise/measurements/{date} (partial;
  explicit `null` clears `body_fat_pct`/`waist_cm`/`notes`; `weight_kg` cannot
  be null; optional `source`).
- `delete_measurement` — DELETE /api/exercise/measurements/{date}.

Catalog:

- `search_catalog` — GET /api/exercise/catalog (`search` or alias `text`,
  `muscle`, `equipment`, `level`, `category`, `home_only`, `include_inactive`,
  `limit` 1–200 default 50). Rows include `media[]`.
- `get_exercise` — GET /api/exercise/catalog/{id}; includes `media[]`.
- `set_exercise_media` — PUT /api/exercise/catalog/{exercise_id}/media
  (replaces caller-owned manual media, preserves curated global rows; `media[]`
  items `type?`, `url`, `source?`, `license?`, `attribution_text?`; only https
  allowed hosts, server never downloads URLs, empty array clears caller manual
  media).
- `remove_exercise_media` — DELETE /api/exercise/catalog/{exercise_id}/media/{media_id}.
- `upsert_exercise` — POST /api/exercise/catalog when `id` is omitted (custom
  create; `name` required), PATCH /api/exercise/catalog/{id} when `id` is
  present. Dataset (`free-exercise-db`) rows accept only `name_es`,
  `instructions_es` and `active`; custom rows accept every editable field.
- `delete_exercise` — DELETE /api/exercise/catalog/{id} (custom rows only;
  dataset rows are deactivated with `active:false`).

Routines:

- `workout_create` — POST /api/exercise/workouts with complete `items[]`
  (`phase` warmup/main/cooldown; `exercise_id` or `custom_name`; `reps` or
  `duration_seconds`), `replace` for an occupied date, `source` defaulting to
  `"agent"` from MCP; backend `warnings[]` (e.g. `estimated_minutes` more than
  15% off `planned_minutes`) are returned in the response.
- `workout_list` — GET /api/exercise/workouts (`from`, `to`, `status`).
- `workout_get` — GET /api/exercise/workouts/{id}.
- `workout_update` — PATCH /api/exercise/workouts/{id}.
- `workout_replace_items` — PUT /api/exercise/workouts/{id}/items.
- `workout_add_item` — POST /api/exercise/workouts/{id}/items.
- `workout_update_item` — PATCH /api/exercise/workouts/{id}/items/{item_id}.
- `workout_remove_item` — DELETE /api/exercise/workouts/{id}/items/{item_id}.
- `workout_reorder_items` — POST /api/exercise/workouts/{id}/items/reorder
  (`ordered_item_ids`, alias `item_ids`).
- `workout_set_status` — PATCH /api/exercise/workouts/{id}/status (only
  `planned`/`in_progress`; `done`/`skipped` are rejected with guidance to the
  explicit tools below).
- `workout_complete` — POST /api/exercise/workouts/{id}/complete, always
  sending `completed_by: "agent_on_user_request"`. Call ONLY when the user
  explicitly asks to mark a routine done. Optional `rpe` 1–10, `energy` 1–5,
  `discomfort`, `notes`.
- `workout_skip` — POST /api/exercise/workouts/{id}/skip.
- `workout_delete` — DELETE /api/exercise/workouts/{id} (finished session
  history is preserved).
- `workout_duplicate` — POST /api/exercise/workouts/{id}/duplicate (`new_date`).
- `save_as_template` — POST /api/exercise/workouts/{id}/save-as-template.
- `list_templates` — GET /api/exercise/templates.
- `create_from_template` — POST /api/exercise/templates/{id}/create (`date`).

Sessions, history & stats:

- `session_start` — POST /api/exercise/sessions with required `workout_id`
  (S13: sessions only belong to a routine; no ad-hoc sessions).
- `session_log_set` — PUT /api/exercise/sessions/{id}/sets (`workout_item_id`,
  `set_number` 1–100, `reps` or `duration_seconds` at least one, optional
  `weight`).
- `session_finish` — POST /api/exercise/sessions/{id}/finish, always sending
  `completed_by: "agent_on_user_request"` (only on explicit user request);
  optional `rpe`, `energy`, `discomfort`, `notes`.
- `session_list` — GET /api/exercise/sessions (`from`, `to`).
- `session_get` — GET /api/exercise/sessions/{id}.
- `session_update` — PATCH /api/exercise/sessions/{id} (feedback + `set_logs`
  corrections; snapshot columns never change).
- `session_delete` — DELETE /api/exercise/sessions/{id} (explicit delete parity
  with the UI/backend; sessions are never auto-deleted).
- `history_by_exercise` — GET /api/exercise/history/by-exercise/{exercise_id}.
- `history_by_muscle` — GET /api/exercise/history/by-muscle/{muscle}.
- `stats_get` — GET /api/exercise/stats?range=Nd (`range` default `30d`,
  `1 <= N <= 365`): adherence, volume, variety, progression, effort, balance,
  hints and `last_done_by_exercise` from the single shared metrics service.

### Exercise coach guide (MCP resource + prompt)

The 19 coach rules (the original 12 from S7 first, followed verbatim by the
6 body rules and 1 media rule from S1/S2) are published both as:

- **Resource**: URI `exercise://coach-guide` (name `exercise-coach-guide`,
  MIME type `text/markdown`), listed by `resources/list` and read with
  `resources/read`.
- **Prompt**: name `exercise_coach`, listed by `prompts/list` and returned by
  `prompts/get` as a single user text message containing the same guide.

Server capabilities advertise `tools`, `resources` and `prompts`; all `/mcp`
requests (including resource/prompt requests) stay behind the same bearer auth
gate and session binding as tool calls.

### Exercise smoke script

`npm run smoke:exercise` builds (`tsc`) and runs
`scripts/smoke-exercise-tools.mjs`. It works offline with Node only: it imports
the compiled registry, replaces `fetch` with a deterministic recorder and
dispatches every one of the 41 Exercise tools, asserting tool-definition
coverage, URLs, methods, query params, request bodies, forwarded auth,
`completed_by="agent_on_user_request"` on `workout_complete`/`session_finish`,
`source="agent"` default and backend warning surfacing, plus `source="agent"`
on `log_weight`, explicit-null `update_measurement`, profile body fields and
media endpoints. It exits non-zero on any failure. Run it via
`npm run smoke:exercise` (builds first) or, after `npm run build`, with
`node scripts/smoke-exercise-tools.mjs`.

## Typecheck

```bash
npm run typecheck
# tsc --noEmit, must be clean
```

## Env vars

| Var | Default | Purpose |
| --- | ------- | ------- |
| `MCP_PORT` | `3101` | HTTP listen port |
| `PERSONAL_DASHBOARD_API_URL` | `http://localhost:3001/api` | Axum backend base URL |
| `MCP_ALLOWED_HOSTS` | (empty) | Extra Host values allowed on /mcp (comma-separated; localhost always allowed) |

There is no `PERSONAL_DASHBOARD_TOKEN`: every request must carry its own
`Authorization: Bearer` header, and that token is validated before dispatch.

## Production container

The Dokploy image (root `Dockerfile`) runs this MCP server next to the Axum
backend in the same container, supervised by `docker/entrypoint.sh`: the MCP
listens on `MCP_PORT=3002` while the backend serves `:80`. If either process
exits, the entrypoint stops the sibling and exits with the same (non-zero)
status so a restart policy set to restart on failure brings both back — a
crashed MCP never goes silent. Pass an explicit command to
`docker run <image> <cmd>` to override the services, as with any entrypoint.

Image env defaults (each overridable in the Dokploy env field):

| Var | Default | Purpose |
| --- | ------- | ------- |
| `MCP_PORT` | `3002` | HTTP listen port inside the container |
| `PERSONAL_DASHBOARD_API_URL` | `http://127.0.0.1:80/api` | Sibling backend in the same container |
| `MCP_ALLOWED_HOSTS` | `192.168.50.120` | LAN host allowed through the host guard |

The `/mcp` host guard strips the `:port` suffix before matching, so
`MCP_ALLOWED_HOSTS=192.168.50.120` accepts `Host: 192.168.50.120:8056` from
the LAN while `localhost`/`127.0.0.1`/`::1` stay allowed for probes; any
other `Host` gets `403`. `/healthz` is exempt from the guard so the image
`HEALTHCHECK` can probe both `:80/health` and `:3002/healthz`.

The owner publishes the host ports in the Dokploy UI; the application record
holds `8055 → 80` (site) and `8056 → 3002` (this MCP), so the LAN endpoint is
`http://192.168.50.120:8056/mcp`. `3002` is the container port only: it is not
published on the host, and probing it from the LAN is refused. Nothing in this
repo touches the deploy.

Post-deploy check (no credentials needed): `:8055/health` and `:8056/healthz`
are liveness only — the backend pool is `connect_lazy`, so both answer 200 even
with a broken database URL. The cheapest real proof is `:8055/ready`, which runs
`SELECT 1` and returns 200 only when the query succeeds.

## Notes

- Money amounts travel as decimal strings (e.g. `"50.00"`), never JSON numbers.
- Dates are `YYYY-MM-DD`; event datetimes are RFC3339.
- Backend rejects unknown JSON fields with 422; this server only sends known keys.
