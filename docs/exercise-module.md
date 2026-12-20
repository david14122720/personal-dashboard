# Exercise Module

Personal, agent-first exercise module for Control Deck (`odd/tasks/exercise-module.md`,
S1–S13). The MCP agent has full control: it can configure the profile, search
the catalog, plan routines for today/tomorrow/the day after, edit and manage
them, run or correct sessions, and read the same metrics the UI reads. The UI
is Spanish-first, works in the browser for daily use, and every backend metric
is calculated in one shared server service.

Related documents:

- Coach rules and operating instructions: [`exercise-coach.md`](exercise-coach.md)
- Dataset attribution and license: [`exercise-credits.md`](exercise-credits.md)
- Full UI↔MCP parity matrix (all 34 tools and every UI action):
  [`exercise-ui-mcp-matrix.md`](exercise-ui-mcp-matrix.md)
- Normative capability spec:
  [`openspec/specs/exercise/spec.md`](../openspec/specs/exercise/spec.md)
- Vendored dataset provenance:
  [`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md)

## Implementation status in this checkout

Phase 1 (schema + catalog import, T1), phase 2 (backend services/REST/metrics
T2 + all 34 MCP tools/coach guide T3), phase 3 UI (Hoy/Semana/Perfil/Biblioteca
plus Session focus implementation, T8/T4), phase 4 UI (Historial, Progreso,
work/rest timer, optional session feedback, session correction/deletion and the
visible Biblioteca dataset credit, T5) and the T9 parity closure (`bee0933`:
custom exercise management and inactive filter in Biblioteca, routine detail /
metadata / item editing / status / duplicate / delete / templates / status
filter in Semana, and server-fetched session detail in Historial) are present in
this checkout. Phase 5 documentation is this document plus the three companion
docs listed above. See [Known limits and gaps](#known-limits-and-gaps).

## Architecture

```
Next.js UI (static export, SWR)  ──┐
                                   ├──► Rust/Axum /api/exercise/* routes
MCP server (Streamable HTTP, TS) ──┘         │
  34 tools + resource/prompt                 ▼
                                   exercise services (backend/src/exercise/)
                                   profile · catalog · workouts · sessions
                                   snapshots · context · stats
                                             │
                                             ▼
                                   shared metrics service (metrics.rs)
                                             │
                                             ▼
                                   PostgreSQL (migrations 0025 + 0026)
```

### Backend (Rust / Axum)

- **Routes**: thin HTTP handlers in
  [`backend/src/routes/exercise.rs`](../backend/src/routes/exercise.rs), mounted
  under `/api/exercise/*` in `backend/src/main.rs`. All routes require
  authentication (cookie session or bearer API token) and are user-scoped.
- **Services**: [`backend/src/exercise/`](../backend/src/exercise) contains
  `models`, `validation`, `dates` (America/Bogota calendar helpers), `profile`,
  `catalog`, `workouts`, `sessions`, `snapshots`, `context`, `stats`, and the
  single shared `metrics` service. DTOs use `deny_unknown_fields` and return
  actionable Spanish `VALIDATION_ERROR` / `CONFLICT` messages (422/409);
  ownership leaks return 404.
- **Shared metrics service**: `backend/src/exercise/metrics.rs` loads the raw
  rows once and computes every derived number as pure functions. `context`,
  `stats`, `history_by_exercise` and `history_by_muscle` all read this module,
  so the UI and MCP see identical figures.
- **Database**: PostgreSQL; additive migrations
  [`0025_exercise_module.sql`](../backend/migrations/0025_exercise_module.sql)
  and
  [`0026_exercise_set_log_unique.sql`](../backend/migrations/0026_exercise_set_log_unique.sql).
- **Date/timezone**: calendar dates and "today" are computed in
  `America/Bogota` (UTC−05:00); routines store a Bogota calendar `DATE`.

### Frontend (Next.js static export + SWR)

- **API layer**: [`frontend/lib/api/exercise.ts`](../frontend/lib/api/exercise.ts)
  defines typed wire contracts, SWR hooks/keys under `exercise/...`, and
  mutations; every mutation revalidates the `exercise/` namespace. It includes
  the T9 hooks/functions for catalog CRUD (`include_inactive`), workout detail /
  metadata / item / status / duplicate / delete / template flows, and session
  detail (`GET /sessions/{id}`). Bogota date helpers live in
  `frontend/lib/exercise/`.
- **Screens/components**: [`frontend/components/exercise/`](../frontend/components/exercise)
  implements the chosen **Session focus** design (`design/exercise-module/03-session-focus.html`)
  with Spanish i18n, 44 px touch targets, keyboard/focus support, reduced
  motion, optional remote images with an inert fallback placeholder, the
  work/rest timer (`WorkRestTimer`), optional feedback modal
  (`SessionFeedbackModal`), history edit/delete (`HistoryScreen`,
  `SessionEditModal`), Progreso charts (`ProgressScreen`, `ExerciseCharts`),
  Biblioteca credit footer and the T9 modals (`ExerciseCatalogFormModal`,
  `ExerciseDetailModal`, `RoutineDetailModal`, `RoutineEditModal`,
  `TemplatesModal`, `SessionDetailModal`).
- **Shell**: dashboard routes use `SessionGate → AppShell`; the sidebar/mobile
  nav includes «Ejercicio» (`/dashboard/ejercicio/`).

### MCP layer (TypeScript, Streamable HTTP)

- **Tools**: [`mcp-dashboard/src/exercise-tools.ts`](../mcp-dashboard/src/exercise-tools.ts)
  registers all 34 Exercise tools with LLM-oriented descriptions, strict Zod
  schemas, JSON Schema examples/ranges/defaults, backend error parsing, and
  warning pass-through. Every request forwards the request's validated Bearer
  token.
- **Defaulting at the MCP edge**: `workout_create` defaults `source="agent"`;
  `workout_complete` and `session_finish` always send
  `completed_by="agent_on_user_request"` and their descriptions warn to call
  them only on explicit user request.
- **Coach guide**: [`mcp-dashboard/src/exercise-guide.ts`](../mcp-dashboard/src/exercise-guide.ts)
  is the single source for the 12 verbatim Spanish S7 rules, published as MCP
  resource `exercise://coach-guide` and prompt `exercise_coach`;
  [`mcp-dashboard/src/index.ts`](../mcp-dashboard/src/index.ts) advertises
  `tools`, `resources` and `prompts` and handles `resources/list`,
  `resources/read`, `prompts/list`, `prompts/get` behind the same bearer/session
  gate as tool calls.
- **Smoke test**:
  [`mcp-dashboard/scripts/smoke-exercise-tools.mjs`](../mcp-dashboard/scripts/smoke-exercise-tools.mjs)
  runs offline and dispatches every one of the 34 tools against a deterministic
  fetch stub.

## UI routes and screens

All Exercise routes are Spanish and use `America/Bogota` for "today" and
calendar labels. The shared `ExerciseSubNav` lists Hoy, Semana, Historial,
Biblioteca, Progreso and Perfil.

| Route | Screen | Current state in this checkout |
| --- | --- | --- |
| `/dashboard/ejercicio/` | **Hoy** (includes Session focus stage) | **Implemented.** Loads `GET /api/exercise/context` (today + upcoming 3 days, `unconfirmed_past`, adherence, hints, profile summary). Shows the «¿La hiciste?» banner for past unconfirmed routines with **Terminada**/**Omitida**, today's routine card (title, focus, duration, equipment, Coach/Manual badge, `coach_notes`), **Empezar**, **Sesión terminada**, **Terminar con feedback**, **Omitir**, the Session focus stage (current exercise with optional remote image and instructions fetched from `GET /api/exercise/catalog/{id}`, set checklist/toggle, previous/next, planned-minutes timer ring, phase split, work/rest timer, set logging), the routine plan by phase, adherence/profile/rules side cards, tomorrow + day-after cards, and an empty state suggesting asking Hermes with a link to manual creation in Biblioteca. |
| `/dashboard/ejercicio/semana/` | **Semana** | **Implemented.** Upcoming days (today through `today+7`) and previous Monday–Sunday week, with date blocks, status badges, Coach/Manual badges, focus, planned/estimated minutes, equipment, loading/error/empty states, links to Hoy/Biblioteca, and a status filter (`planned`/`in_progress`/`done`/`skipped`). Each routine offers **Gestionar**: detail modal fetched via `GET /api/exercise/workouts/{id}` (`workout_get`) with items grouped by phase, `coach_notes`/`user_notes`, equipment and note summary, a status control (`PATCH /workouts/{id}/status`; planned/in_progress accepted, done/skipped surface backend guidance), **Guardar como plantilla** (`save_as_template`), duplicate-to-date input (`workout_duplicate`) and explicit delete confirmation (`workout_delete`). **Editar rutina** (`RoutineEditModal`) saves metadata via `PATCH /workouts/{id}` (date, title, focus, planned/estimated minutes, equipment, `coach_notes`, `user_notes`, surfacing warnings) and manages items: add via catalog exercise or `custom_name` (`workout_add_item`), update phase/prescription/notes (`workout_update_item`), remove (`workout_remove_item`) and reorder up/down (`workout_reorder_items`), reloading via `workout_get`. **Plantillas** opens `TemplatesModal` to list templates (`GET /templates`) and create a dated routine from one (`POST /templates/{id}/create`). |
| `/dashboard/ejercicio/historial/` | **Historial** | **Implemented.** Finished sessions newest-first from `session_list` with card detail (started/ended/duration, RPE, energy, discomfort, notes, `quick_complete` and `completed_by` badges, snapshot set logs grouped by exercise with muscles/reps/duration/weight/notes). **Ver detalle** fetches a fresh session via `GET /api/exercise/sessions/{id}` (`session_get`) into `SessionDetailModal`; opening the edit modal also fetches a fresh session via `session_get` before saving feedback/per-set corrections (`session_update`). Server-side filters by exercise (`history_by_exercise`) and muscle (`history_by_muscle`) with active chips/clear; explicit delete with confirmation (`session_delete`). There is no date-range filter in Historial. |
| `/dashboard/ejercicio/biblioteca/` | **Biblioteca** | **Implemented.** Search and filter catalog (text, muscle, equipment, level, category, `home_only`, `include_inactive`), active filter chips/clear, results count, cards with optional remote thumbnail fallback and custom/inactive badges, detail modal (Spanish/English names and instructions, primary/secondary muscles, force/mechanic, equipment, badges), and manual routine builder with items, reps-or-duration validation, and 409 date-replace confirmation (`source="manual"`). Catalog management: **Nuevo ejercicio** opens the custom-exercise form (`POST /api/exercise/catalog` with name, ES/EN names and instructions, force/level/mechanic, equipment, muscles, category, image URLs, active); **Editar** opens the same form (`PATCH /api/exercise/catalog/{id}` — full edit for custom rows, only `name_es`/`instructions_es`/`active` for dataset rows, restricted to the instance owner); the detail modal toggles active/inactive and deletes custom exercises with confirmation (`DELETE /api/exercise/catalog/{id}`, custom only). The footer renders the visible dataset credit (source, images remote-only note, link to upstream repository). |
| `/dashboard/ejercicio/progreso/` | **Progreso** | **Implemented.** Range selector (7/14/30/90 days) with KPIs (current/best streak, sessions and minutes this week, adherence 7/30 days, distinct exercises 30 days), charts for weekly minutes, muscle volume (7/30/range window), per-exercise progression (selector + `history_by_exercise` comparison with latest/previous sessions and best set), RPE/energy over time, discomforts and actual-vs-planned duration, balance by muscle group and movement pattern, hints, and variety (top repeated/stale). All figures come from the shared metrics service via `stats_get`. |
| `/dashboard/ejercicio/perfil/` | **Perfil** | **Implemented.** Equipment chips (11 tokens; no-equipment exercises need no chip), level, goals, limitations, days/week (1–7), default minutes (1–600), notes for the coach, completeness hint, full-replace save via `PUT /api/exercise/profile`. The optional S10 habit toggle is intentionally absent (out of scope). |

**Session mode** is not a separate route: it is the Session focus stage on Hoy.
It includes the current exercise (image and Spanish/English instructions fetched
when the item references a catalog exercise), set checklist/toggle,
previous/next exercise, next-up hint, phase timing, planned-minutes timer ring,
a work/rest timer (work counts down timed exercises or counts up rep-based
sets; rest counts down; it never marks a set or finishes the session), and
start/one-tap finish/optional-feedback finish/skip actions. The optional
feedback modal collects RPE, energy, discomfort and notes.

## MCP tools (all 34)

All 34 tools follow the S6 naming convention as exposed (`get_*`,
`workout_*`, `session_*`, `history_by_*`, `stats_get`, etc.). `get_context` is
always the first tool to call. The parity matrix has the full endpoint/surface
mapping; this is the complete list.

### Context and profile (3)

- `get_context` — `GET /api/exercise/context` (`days_back` default 14, `days_ahead` default 3). Returns profile/`profile_complete`, recent sessions with snapshot set logs, `last_done_by_exercise`, `muscle_status`, adherence, `unconfirmed_past`, planned routines, `user_notes`, `hints`, and today's Bogota date.
- `get_profile` — `GET /api/exercise/profile` (`null` when unset).
- `update_profile` — `PUT /api/exercise/profile` (full-replace upsert; merge with `get_profile` first; `limitations="Ninguna"` when none).

### Catalog (4)

- `search_catalog` — `GET /api/exercise/catalog` (text/`q`/`text` alias mutually exclusive, `muscle`, `equipment`, `level`, `category`, `home_only`, `include_inactive`, `limit` 1–200 default 50).
- `get_exercise` — `GET /api/exercise/catalog/{id}`.
- `upsert_exercise` — `POST /api/exercise/catalog` (create custom when `id` omitted) or `PATCH /api/exercise/catalog/{id}` (custom fields, or dataset-only `name_es`/`instructions_es`/`active` restricted to the instance owner; other users get 403).
- `delete_exercise` — `DELETE /api/exercise/catalog/{id}` (custom rows only; dataset DELETE is always refused with 422).

### Routines and templates (17)

- `workout_create` — `POST /api/exercise/workouts` (complete `items[]`, optional `replace=true`; source defaults `agent` from MCP; returns `warnings[]`).
- `workout_list` — `GET /api/exercise/workouts` (`from`, `to`, `status`).
- `workout_get` — `GET /api/exercise/workouts/{id}`.
- `workout_update` — `PATCH /api/exercise/workouts/{id}` (metadata; returns `warnings[]`).
- `workout_replace_items` — `PUT /api/exercise/workouts/{id}/items`.
- `workout_add_item` — `POST /api/exercise/workouts/{id}/items`.
- `workout_update_item` — `PATCH /api/exercise/workouts/{id}/items/{item_id}`.
- `workout_remove_item` — `DELETE /api/exercise/workouts/{id}/items/{item_id}`.
- `workout_reorder_items` — `POST /api/exercise/workouts/{id}/items/reorder` (`ordered_item_ids`, alias `item_ids`, must contain every item once).
- `workout_set_status` — `PATCH /api/exercise/workouts/{id}/status` (only `planned`/`in_progress`; `done`/`skipped` rejected with guidance).
- `workout_complete` — `POST /api/exercise/workouts/{id}/complete` (only on explicit user request; sends `completed_by="agent_on_user_request"`; optional feedback; quick-complete session if no sets logged).
- `workout_skip` — `POST /api/exercise/workouts/{id}/skip` (no session created; counts in adherence, never in muscle history).
- `workout_delete` — `DELETE /api/exercise/workouts/{id}` (finished history preserved; refused while an open session exists).
- `workout_duplicate` — `POST /api/exercise/workouts/{id}/duplicate` (`new_date`).
- `save_as_template` — `POST /api/exercise/workouts/{id}/save-as-template`.
- `list_templates` — `GET /api/exercise/templates`.
- `create_from_template` — `POST /api/exercise/templates/{id}/create` (`date`; new routine `source="template"`).

### Sessions, history and stats (10)

- `session_start` — `POST /api/exercise/sessions` (required `workout_id`; S13/L2 no ad-hoc sessions; moves routine to `in_progress`).
- `session_log_set` — `PUT /api/exercise/sessions/{session_id}/sets` (`workout_item_id`, `set_number`, `reps` or `duration_seconds`, optional `weight`; idempotent per item/set).
- `session_finish` — `POST /api/exercise/sessions/{id}/finish` (only on explicit user request; sends `completed_by="agent_on_user_request"`; optional feedback; quick-complete if no logged sets).
- `session_list` — `GET /api/exercise/sessions` (`from`, `to`).
- `session_get` — `GET /api/exercise/sessions/{id}`.
- `session_update` — `PATCH /api/exercise/sessions/{id}` (feedback + mutable set-log corrections; snapshots immutable).
- `session_delete` — `DELETE /api/exercise/sessions/{id}` (explicit delete parity; never auto-deleted).
- `history_by_exercise` — `GET /api/exercise/history/by-exercise/{exercise_id}`.
- `history_by_muscle` — `GET /api/exercise/history/by-muscle/{muscle}`.
- `stats_get` — `GET /api/exercise/stats?range=Nd` (`1 <= N <= 365`, default `30d`; all S5 metrics from the shared service).

### Coach resource and prompt

- **Resource**: `exercise://coach-guide` — name `exercise-coach-guide`, title
  «Guía del coach de ejercicio», MIME `text/markdown`.
- **Prompt**: `exercise_coach` — no arguments; returns the same guide as a
  single `user` text message.
- **Content**: the 12 S7 rules verbatim in Spanish. See
  [`exercise-coach.md`](exercise-coach.md) and
  [`mcp-dashboard/src/exercise-guide.ts`](../mcp-dashboard/src/exercise-guide.ts).

## Metrics definitions

All definitions live in
[`backend/src/exercise/metrics.rs`](../backend/src/exercise/metrics.rs) and are
shared by `get_context`, `stats_get`, `history_by_exercise`,
`history_by_muscle`, and the UI.

### Common rules

- **Timezone and windows**: all calendar logic is `America/Bogota` (UTC−05:00).
  A session belongs to the Bogota date of its `started_at`. Rolling windows are
  inclusive `N`-day windows ending today: `7d = [today−6, today]`,
  `30d = [today−29, today]`. "This week" is the current ISO week (Monday–Sunday).
- **Finished sessions only**: volume, effort, muscle history, variety and
  progression use sessions with `ended_at IS NOT NULL`. Skipped routines never
  create a session or set log, so they never appear in muscle/history data.
- **Quick complete**: a quick-complete session snapshots the planned sets as
  set logs and is flagged `quick_complete=true`. It counts in
  volume/muscle/variety/progression like a detailed session; the flag tells the
  agent there is no real per-set detail. Its minutes use the real duration when
  present, otherwise the routine's planned/estimated minutes fallback.

### Definitions

- **Adherence**: planned = non-template routines dated in the due window
  (done + skipped + still planned/in_progress). Completed = `done`; skipped =
  `skipped`; percent = `round(completed / planned * 100)` (0 when nothing was
  planned). Skipped routines count in adherence (denominator) but never in
  muscle history. Returned for 7-day and 30-day windows plus the current week.
- **Streaks**: current and best streak of consecutive scheduled routines marked
  `done`. Days with no routine are neutral rest days; a skipped routine or a
  past routine still planned/in_progress breaks the streak; today's pending
  planned/in_progress routine does not break it yet and is not counted until
  completed.
- **Volume**: sessions and minutes per week/range, total sets, and muscle volume
  for 7/30/range days. One set log contributes 1 set to each primary muscle and
  1 set to each secondary muscle not already primary; `primary_sets` /
  `secondary_sets` break that down, and `reps`, `duration_seconds`, and
  `weight_volume` (`weight × reps`) sum the same logs. `muscle_status` reports
  days since last finished-session work (`days_since_last`, `last_worked_on`) and
  7/30-day volume for all known catalog muscles plus logged muscles.
  `last_done_by_exercise` reports last date, `days_since`, 30-day session/set
  counts, and total session/set counts per exercise key.
- **Variety**: distinct exercises used in 14 and 30 days (key is snapshot
  `exercise_id` when present, otherwise lowercased snapshot name),
  `top_repeated` in the requested range (sessions/sets), and `stale` exercises
  whose last use is at least 14 days ago.
- **Progression per exercise**: last done date, best set ranked by
  `(weight DESC, reps DESC, duration_seconds DESC)`, trend comparing the best
  sets of the latest two sessions (weight if either has weight, else reps if
  either has reps, else duration → `up` / `down` / `flat` /
  `insufficient_data`), and deltas against the previous session.
- **Effort and recovery**: average RPE (1–10) and energy (1–5) for 7/30/range
  days (rounded to 1 decimal) and trend comparing the last up to 3 values with
  the preceding up to 3 values (absolute delta under 0.25 is `flat`); last-3
  averages feed hints; reported discomforts in range; actual vs planned
  duration over finished sessions with a real duration and linked workout
  planned/estimated minutes (quick-complete sessions without a real duration are
  excluded from that comparison).
- **Balance**: distribution by primary muscle group (counts primary-muscle hits
  per set; sets with no primary muscles go to `unknown`) and by force pattern
  (`push` / `pull` / `static` / `unknown`, from catalog `force`, percentages of
  sets).
- **Hints**: short rule-based Spanish signals only (up to 6); they never take
  action. Rules: incomplete profile; muscles not worked ≥ 5 days (top 2, e.g.
  «pecho sin trabajar hace 5 días»); average RPE ≥ 8 in the last 3 sessions;
  average energy ≤ 2 in the last 3 sessions; discomfort reported in the last 7
  days; two consecutive 7-day windows at 100% adherence («2 semanas completas:
  se puede subir la progresión»). The agent decides what to do.

## Data model summary

Migrations:
[`0025_exercise_module.sql`](../backend/migrations/0025_exercise_module.sql) and
[`0026_exercise_set_log_unique.sql`](../backend/migrations/0026_exercise_set_log_unique.sql)
(additive only; no existing table is altered or dropped).

- **`exercise_catalog`**: `id TEXT PRIMARY KEY`, `name`, `force` (`push`/`pull`/`static`), `level` (`beginner`/`intermediate`/`expert`), `mechanic` (`compound`/`isolation`), normalized `equipment[]`, `primary_muscles[]`, `secondary_muscles[]`, `instructions[]`, `category`, `images[]` (remote URLs only), `source` (`free-exercise-db` with `user_id NULL`, or `custom` with owner `user_id`), optional `name_es`/`instructions_es`, `active`, timestamps. A CHECK enforces source ownership; GIN indexes back muscle/equipment filters. Upstream `body only` normalizes to `equipment = {}`; "home only" is computed at query time as `catalog.equipment <@ COALESCE(profile.equipment, '{}')` (no-equipment exercises always qualify).
- **`exercise_profile`**: one row per user (`user_id` PK/FK cascade); `equipment[]`, `level`, `goals`, `limitations`, `days_per_week` 1–7, `default_minutes` 1–600, `notes`. Complete (`profile_complete`) only when both `level` and non-blank `limitations` are set (`"Ninguna"` when no limitations).
- **`workouts`**: routine for a day; `user_id`, `date` (Bogota `DATE`; `NULL` only for templates), `title`, `focus`, `planned_minutes`, `estimated_minutes`, `equipment[]`, `status` (`planned`/`in_progress`/`done`/`skipped`), `source` (`agent`/`manual`/`template`), `coach_notes`, `user_notes`, `is_template`, `completed_at`, `completed_by` (`ui`/`agent_on_user_request`), timestamps. Partial unique index enforces one non-template routine per `(user_id, date)`; creating on an occupied date needs `replace=true`; done requires `completed_at` + `completed_by`; templates are dateless `planned`.
- **`workout_items`**: `workout_id` (cascade), `position` (unique per workout), `phase` (`warmup`/`main`/`cooldown`), `exercise_id` (catalog FK `ON DELETE SET NULL`) or `custom_name` (validated at least one), `sets` 1–50, `reps` or `duration_seconds` (at least one required), `rest_seconds`, optional `target_weight` (`NUMERIC(8,2)`), `notes`.
- **`workout_sessions`**: actual table name because `sessions` is the auth table since migration 0001. One session per linked routine (`UNIQUE(workout_id)`; `workout_id` nullable only so deleting a routine preserves history via `ON DELETE SET NULL`). Holds `user_id`, `started_at`, `ended_at`, `duration_seconds`, `rpe` 1–10, `energy` 1–5, `discomfort`, `notes`, `quick_complete` (requires `ended_at`). S13: every session created requires a `workout_id` (no ad-hoc sessions).
- **`set_logs`**: immutable history snapshot; one row per performed set with `session_id` (cascade only on explicit session delete), optional `workout_item_id` (`ON DELETE SET NULL`), optional `exercise_id` (`ON DELETE SET NULL`), snapshot `exercise_name`, `primary_muscles[]`, `secondary_muscles[]`, `phase`, `set_number`, `reps`, `duration_seconds`, `weight`, `notes`. Migration 0026 adds a partial unique index on `(session_id, workout_item_id, set_number)` for idempotent set logging; snapshot exercise/muscle columns never change on update. `session_update` corrects feedback and mutable values; finished sessions are never auto-deleted.

Completion/history rules enforced by services and constraints: a routine is
never marked `done` automatically; only `POST /workouts/{id}/complete` and
`POST /sessions/{id}/finish` can complete it, recording `completed_by` and
`completed_at`. `PATCH /workouts/{id}/status` rejects `done`/`skipped`.
Quick-complete snapshots all planned sets. `DELETE /workouts/{id}` keeps
finished sessions; `DELETE /sessions/{id}` is the only explicit session
deletion. Past `planned` routines appear in `unconfirmed_past` until the user
confirms done or skip.

## Catalog provenance, credits and import

- **Source**: [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db),
  pinned commit **`d050df22ecb2f202e73363c6d0059d8a478de055`** (never `main`).
- **Vendored data**:
  [`backend/data/free-exercise-db/exercises.json`](../backend/data/free-exercise-db/exercises.json)
  (byte-identical upstream JSON, **887 exercises**, SHA-256
  `b805568ce29825b92e7e4c4561e9d17da0c17233b7fa6774caae9d89fcfd036d`).
- **License**: **The Unlicense** (public domain), vendored at
  [`backend/data/free-exercise-db/LICENSE`](../backend/data/free-exercise-db/LICENSE);
  data adapted from [wrkout/exercises.json](https://github.com/wrkout/exercises.json).
- **Real upstream values** (inspected at the pinned commit): 12 equipment
  tokens (`bands`, `barbell`, `body only`, `cable`, `dumbbell`, `e-z curl bar`,
  `exercise ball`, `foam roll`, `kettlebells`, `machine`, `medicine ball`,
  `other`), 3 levels, 7 categories, 3 forces, 2 mechanics, 17 muscles; 873
  exercises have 2 images and 14 have none.
- **Images**: remote-only URLs pinned to the commit under
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/...`.
  They come from an upstream third-party project, are **not relicensed** here,
  are never copied into the repository, and the UI renders a stable fallback
  placeholder when an image is missing or fails to load (the app works without
  images).
- **Provenance/credits**: full source/checksum/attribution notes in
  [`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md)
  and [`exercise-credits.md`](exercise-credits.md). The Biblioteca screen
  renders a visible credit footer (source attribution, images remote-only
  note, and upstream repository link).

### Import command

Requires `DATABASE_URL` and an applied schema (migrations 0001..0026). Run from
the repository root:

```sh
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
```

The script runs `backend/src/bin/import_exercise_catalog.rs` with the vendored
JSON (override with `--data <path>`). It is **idempotent**: it upserts by `id`
with `source='free-exercise-db'` and `user_id=NULL`; re-running updates dataset
fields without duplicating rows and preserves existing `name_es`,
`instructions_es`, `active`, and all `custom` rows. An id collision with a
non-dataset row fails the transaction instead of overwriting it. Running it
repeatedly yields 887 dataset rows, not duplicates.

### Migration apply note

`0025_exercise_module.sql` and `0026_exercise_set_log_unique.sql` are additive
and must be applied in lexical order with `psql -v ON_ERROR_STOP=1` (CI and the
compose empty-volume bootstrap do this). There is no `_sqlx_migrations` table:
**applying migrations to production is a manual, owner-authorized step**, and
destructive schema changes still require explicit approval. Do not modify or
delete data from other modules; the exercise tables cascade only from
`users(id)`.

## Verification commands

Use a throwaway user/database for database-backed checks, never destructive data.

```sh
# Backend unit/integration tests (from backend/)
cd backend && cargo test --locked
# API integration tests SKIP when DATABASE_URL is unset; when set, point at a
# database with migrations 0001..0026 applied (each test seeds/deletes a unique
# throwaway user), e.g.:
DATABASE_URL=postgres://... cargo test --locked

# MCP (from mcp-dashboard/)
cd mcp-dashboard && npm test          # tsc + node --test (includes exercise MCP tests)
npm run typecheck                     # tsc --noEmit
npm run smoke:exercise                # builds + offline smoke: all 34 tools, 35 backend calls, 234 assertions

# Frontend (from frontend/)
cd frontend
pnpm test                             # vitest run (or: npx vitest run)
npx tsc --noEmit
pnpm lint
pnpm build

# Catalog import idempotency (requires applied migrations + DATABASE_URL)
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
```

## Out of scope and exclusions

- **Optional habit toggle (S10/S13/L2) — deferred.** Linking session completion
  to a habit would be a cross-module write into the habits module and is not
  trivial; there is no profile toggle and no habit write in this delivery. It is
  reported to the owner as deferred.
- **Ad-hoc sessions — excluded (S13/L2).** `session_start` requires a
  `workout_id`; sessions only exist linked to the day's routine. `workout_id`
  becomes nullable solely to preserve history when a routine is deleted.
- **No automatic completion.** Nothing marks a routine done by time, agent
  initiative, or inferred past status; only the UI button or an explicit user
  request via MCP completes it.
- **No medical advice.** Pain/injury reports lead to suggesting rest or a
  professional, as described in the coach guide.
- **No paid APIs or scraping.** The catalog is the pinned vendored dataset;
  images are remote URLs only and never copied/relicensed.
- **No cross-module mutations.** The module does not modify or delete data from
  finance, habits, productivity, or other modules.
- **No automatic production migration.** Migrations are additive and applied
  out-of-band by an owner-authorized operator.
- **No session deletion except explicit action.** Finished sessions are never
  auto-deleted; only explicit `DELETE /api/exercise/sessions/{id}`
  (`session_delete`) removes one.

## Known limits and gaps

- **Shared catalog translations are owner-only** (`JD-B-001`): only the instance owner (earliest-created account) may edit `name_es`/`instructions_es`/`active` on `free-exercise-db` rows; other authenticated users receive 403. English dataset fields remain read-only and dataset rows can never be deleted via the API. Custom exercises remain fully user-scoped.
- **Judgment Day informational findings (not fixed in the security fix batch):** the backend CSP currently allows `img-src 'self' data: blob:`, so remote `raw.githubusercontent.com` catalog thumbnails are blocked in the deployed browser and fall back to the placeholder (`JD-A-001`/`JD-B-002`); history/stats/metrics loads have no pagination/window for unbounded history (`JD-A-002`); a caller-chosen custom catalog `id` could collide with a future dataset id and abort the dataset import until removed (`JD-B-003`).

These are honest current-tree findings (see the parity matrix for the
action-by-action view). Closed T9 gaps are no longer listed as missing UI:
custom exercise management, translations/activation, routine detail/metadata/
item editing/status/duplicate/delete/templates and server-fetched session detail
are implemented.

- **Catalog search limit is fixed in the UI:** Biblioteca exposes
  `include_inactive` but always requests `limit=100`; MCP `search_catalog`
  accepts `limit` 1..200 (default 50). MCP's `text` is an alias for the UI's `q`
  filter. The custom-exercise create form also does not expose the optional
  explicit custom `id` (the backend generates a UUID), and dataset English
  fields remain read-only in the UI by design (only translations and `active`
  are editable).
- **Biblioteca manual builder is a creation subset:** it creates
  `source="manual"` routines from catalog exercise items and supports the 409
  replace confirmation. It cannot set initial `custom_name` items,
  `coach_notes`, `user_notes`, or `source="agent"`; custom-name items and notes
  can be added afterwards in the Semana routine editor, and `source="template"`
  routines come from the templates modal.
- **Routine metadata edit omits `source`:** the Semana editor sends date, title,
  focus, planned/estimated minutes, equipment, `coach_notes` and `user_notes`
  through `workout_update` and surfaces duration warnings, but does not expose
  the `source` field. Item editing covers phase, sets, reps/duration, rest,
  target weight and notes; changing an item's exercise or custom name uses
  remove + add, and ordering uses up/down buttons (which call
  `workout_reorder_items` with the full ordered id list). `workout_replace_items`
  has no single bulk-replace UI control, but the item-level editor reaches the
  same final item list (the `replaceExerciseWorkoutItems` API function exists
  and is tested, but no component calls it).
- **Active-session set logging uses planned values and local unmark:** Hoy's set
  toggle logs the planned reps/duration/target weight through
  `session_log_set`; it has no per-set actual-value inputs during the session
  (corrections are available afterward in Historial via `session_update`, or
  over MCP). Clicking an already-logged set in Hoy only unmarks it in local
  view state; the immutable set-log row remains in the backend until corrected
  through `session_update`/Historial or an explicit session delete (there is no
  delete-set verb).
- **Historial has no date-range filter:** Historial loads all finished sessions
  (`session_list` without `from`/`to`) and filters by exercise/muscle through
  the history endpoints; Progreso uses `session_list(from,to)` for its selected
  range. The endpoint and MCP accept date bounds, but the Historial UI does not
  expose them.
- **`get_context` extra fields are not rendered verbatim on Hoy:** Hoy shows
  planned/unconfirmed routines, profile summary, adherence and first hint.
  Recent-session detail is rendered in Historial (`session_list`/
  `session_get`) and all hints, muscle volume and progression are rendered in
  Progreso (`stats_get`); the context response's raw `last_done_by_exercise`,
  `muscle_status.days_since_last`/`last_worked_on` and `user_notes` list are
  not displayed directly. Per-routine `user_notes` are shown/editable in Semana
  and session notes in Historial.
- **No template deletion in either layer:** templates can be saved, listed and
  used to create dated routines, but there is no template-delete UI control,
  MCP tool or backend endpoint.
- **Images depend on the upstream host/network:** no local image copy is
  stored; missing/failed images fall back to an inert placeholder.
- **`agent_name` on routines is reserved and currently always `null`:** there is
  no agent-identity attribution beyond `source`/`completed_by` today.
