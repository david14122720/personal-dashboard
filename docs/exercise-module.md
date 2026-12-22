# Exercise Module

Personal, agent-first exercise module for Control Deck (`odd/tasks/exercise-module.md`,
S1–S13), extended with body data, measurements, visual media and Spanish
instructions (`odd/tasks/exercise-body-media.md`, S1–S5). The MCP agent has
full control: it can configure the profile and body data, record/weight
measurements, search the catalog, attach/remove media, plan routines, run or
correct sessions, and read the same metrics the UI reads. The UI is
Spanish-first, works in the browser for daily use, and every backend metric is
calculated in one shared server service (training metrics in `metrics.rs`, body
calculations in `body.rs`).

Related documents:

- Coach rules and operating instructions: [`exercise-coach.md`](exercise-coach.md)
- Dataset attribution and license: [`exercise-credits.md`](exercise-credits.md)
- Full UI↔MCP parity matrix (all 41 tools and every UI action):
  [`exercise-ui-mcp-matrix.md`](exercise-ui-mcp-matrix.md)
- Normative capability spec:
  [`openspec/specs/exercise/spec.md`](../openspec/specs/exercise/spec.md)
- Vendored dataset provenance:
  [`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md)

## Implementation status in this checkout

Phase 1 (schema + catalog import, T1), phase 2 (backend services/REST/metrics
T2 + MCP tools/coach guide T3), phase 3 UI (Hoy/Semana/Perfil/Biblioteca plus
Session focus implementation, T8/T4), phase 4 UI (Historial, Progreso, work/rest
timer, optional session feedback, session correction/deletion and the visible
Biblioteca dataset credit, T5), the T9 parity closure (`bee0933`) and the
body/media extension (T10 backend `2239338`, T11 enrichment `d400669`, T12 MCP
`9f95762`, T13 body UI `f73ff26`, T14 media UI `f620f87`) are present in this
checkout: migration `0027`, body calculations/measurements/media/CSP, the
pinned RepDB + exercemus enrichment pipeline, the committed 887-entry Spanish
catalog seed, 7 new
MCP tools (41 total) and 7 new verbatim coach rules (19 total), Perfil Cuerpo +
weight modal, Progreso body KPIs/chart/history, the responsive
`<ExerciseMedia>` cascade and the Créditos section. The committed Spanish seed
has 887 names and 3,788 steps, with 4 authored supplemental steps each for
`Iron_Cross` and `Side_Jackknife` (the only explicit parity exceptions). Phase 5 documentation is this document plus the three
companion docs listed above. See [Known limits and gaps](#known-limits-and-gaps).

## Architecture

```
Next.js UI (static export, SWR)  ──┐
                                   ├──► Rust/Axum /api/exercise/* routes
MCP server (Streamable HTTP, TS) ──┘         │
  41 tools + resource/prompt                 ▼
                                   exercise services (backend/src/exercise/)
                                   body · measurements · media · profile · catalog
                                   workouts · sessions · snapshots · context · stats
                                             │
                                             ▼
                                   shared services: metrics.rs (training) +
                                   body.rs (body calculations)
                                             │
                                             ▼
                                   PostgreSQL (migrations 0025 + 0026 + 0027)
```

### Backend (Rust / Axum)

- **Routes**: thin HTTP handlers in
  [`backend/src/routes/exercise.rs`](../backend/src/routes/exercise.rs), mounted
  under `/api/exercise/*` in `backend/src/main.rs`. All routes require
  authentication (cookie session or bearer API token) and are user-scoped.
- **Services**: [`backend/src/exercise/`](../backend/src/exercise) contains
  `models`, `validation`, `dates` (America/Bogota calendar helpers), `body`,
  `measurements`, `media`, `profile`, `catalog`, `workouts`, `sessions`,
  `snapshots`, `context`, `stats`, and the shared `metrics` service. DTOs use
  `deny_unknown_fields` and return actionable Spanish `VALIDATION_ERROR` /
  `CONFLICT` messages (422/409); ownership leaks return 404.
- **Shared metrics service**: `backend/src/exercise/metrics.rs` loads the raw
  rows once and computes every training metric as pure functions. `context`,
  `stats`, `history_by_exercise` and `history_by_muscle` all read this module,
  so the UI and MCP see identical figures. Body calculations live in the pure
  single source `backend/src/exercise/body.rs`, shared by `GET /body`, the
  additive `body` block in `context`/`stats`, and MCP `get_body`/`get_context`.
- **Database**: PostgreSQL; additive migrations
  [`0025_exercise_module.sql`](../backend/migrations/0025_exercise_module.sql),
  [`0026_exercise_set_log_unique.sql`](../backend/migrations/0026_exercise_set_log_unique.sql)
  and
  [`0027_exercise_body_media.sql`](../backend/migrations/0027_exercise_body_media.sql)
  (0027 is additive only: it never drops, renames or rewrites existing rows).
- **Date/timezone**: calendar dates and "today" are computed in
  `America/Bogota` (UTC−05:00); routines store a Bogota calendar `DATE`.
  Frontend day/week/month ranges derive through shared Bogotá calendar helpers,
  and `useTodayBogota` refreshes at Bogotá midnight and on visibility changes.
  Omitted `start_date` on goal/habit creation defaults to today in
  `America/Bogota` (explicit dates remain validated; the goal form sends an
  explicit Bogotá date on create).

### Frontend (Next.js static export + SWR)

- **API layer**: [`frontend/lib/api/exercise.ts`](../frontend/lib/api/exercise.ts)
  defines typed wire contracts, SWR hooks/keys under `exercise/...`, and
  mutations; every mutation revalidates the `exercise/` namespace. It includes
  the T9 hooks/functions for catalog CRUD (`include_inactive`), workout detail /
  metadata / item / status / duplicate / delete / template flows, session
  detail (`GET /sessions/{id}`), and the extension hooks/actions for body
  summary/measurements (`useExerciseBody`, `useExerciseBodyActions`),
  profile body fields and media (`useExerciseMediaActions`). Pure helpers live in
  `frontend/lib/exercise/` (`body.ts` for form/chart formatting, `media.ts` for
  URL validation/YouTube normalization/attribution helpers).
- **Screens/components**: [`frontend/components/exercise/`](../frontend/components/exercise)
  implements the chosen **Session focus** design (`design/exercise-module/03-session-focus.html`)
  with Spanish i18n, 44 px touch targets, keyboard/focus support, reduced
  motion, the `<ExerciseMedia>` cascade with inert fallback placeholder, the
  work/rest timer (`WorkRestTimer`), optional feedback modal
  (`SessionFeedbackModal`), history edit/delete (`HistoryScreen`,
  `SessionEditModal`), Progreso charts (`ProgressScreen` lazy-loading
  `ExerciseCharts` and `BodyWeightChart`), body/weight modal (`WeightLogModal`)
  and Créditos section
  (`ExerciseCredits`), Biblioteca credit footer and the T9 modals
  (`ExerciseCatalogFormModal`, `ExerciseDetailModal`, `RoutineDetailModal`,
  `RoutineEditModal`, `TemplatesModal`, `SessionDetailModal`).
- **Shell**: dashboard routes use `SessionGate → AppShell`; the sidebar/mobile
  nav includes «Ejercicio» (`/dashboard/ejercicio/`).

### MCP layer (TypeScript, Streamable HTTP)

- **Tools**: [`mcp-dashboard/src/exercise-tools.ts`](../mcp-dashboard/src/exercise-tools.ts)
  registers all 41 Exercise tools with LLM-oriented descriptions, strict Zod
  schemas, JSON Schema examples/ranges/defaults, backend error parsing, and
  warning pass-through. Every request forwards the request's validated Bearer
  token.
- **Defaulting at the MCP edge**: `workout_create` defaults `source="agent"`;
  `log_weight` sends `source="agent"`; `workout_complete` and `session_finish`
  always send `completed_by="agent_on_user_request"` and their descriptions
  warn to call them only on explicit user request.
- **Coach guide**: [`mcp-dashboard/src/exercise-guide.ts`](../mcp-dashboard/src/exercise-guide.ts)
  is the single source for the 19 verbatim Spanish rules (12 base + 6 body +
  1 media), published as MCP resource `exercise://coach-guide` and prompt
  `exercise_coach`;
  [`mcp-dashboard/src/index.ts`](../mcp-dashboard/src/index.ts) advertises
  `tools`, `resources` and `prompts` and handles `resources/list`,
  `resources/read`, `prompts/list`, `prompts/get` behind the same bearer/session
  gate as tool calls.
- **Smoke test**:
  [`mcp-dashboard/scripts/smoke-exercise-tools.mjs`](../mcp-dashboard/scripts/smoke-exercise-tools.mjs)
  runs offline and dispatches every one of the 41 tools against a deterministic
  fetch stub (41 tools, 42 backend calls, 283 assertions).

## UI routes and screens

All Exercise routes are Spanish and use `America/Bogota` for "today" and
calendar labels. The shared `ExerciseSubNav` lists Hoy, Semana, Historial,
Biblioteca, Progreso and Perfil.

| Route | Screen | Current state in this checkout |
| --- | --- | --- |
| `/dashboard/ejercicio/` | **Hoy** (includes Session focus stage) | **Implemented.** Loads `GET /api/exercise/context` (today + upcoming 3 days, per-item `has_media`, `unconfirmed_past`, adherence, hints, profile summary, additive `body` block). Header has a quick **Registrar peso** button opening `WeightLogModal` (create mode, `PUT /api/exercise/measurements`). Shows the «¿La hiciste?» banner for past unconfirmed routines with **Terminada**/**Omitida**, today's routine card (title, focus, duration, equipment, Coach/Manual badge, `coach_notes`), **Empezar**, **Sesión terminada**, **Terminar con feedback**, **Omitir**, the Session focus stage (current exercise shown with the `<ExerciseMedia>` cascade—bounded and centered above the details—and Spanish-first instructions fetched from `GET /api/exercise/catalog/{id}`, with English fallback only when Spanish is missing; set checklist/toggle, previous/next, planned-minutes timer ring, phase split, work/rest timer, set logging), the routine plan by phase, adherence/profile/rules side cards, tomorrow + day-after cards, and an empty state suggesting asking Hermes with a link to manual creation in Biblioteca. Finishing or quick-completing snapshots the latest weight into the session `weight_kg`.
| `/dashboard/ejercicio/semana/` | **Semana** | **Implemented.** Upcoming days (today through `today+7`) and previous Monday–Sunday week, with date blocks, status badges, Coach/Manual badges, focus, planned/estimated minutes, equipment, loading/error/empty states, links to Hoy/Biblioteca, and a status filter (`planned`/`in_progress`/`done`/`skipped`). Each routine offers **Gestionar**: detail modal fetched via `GET /api/exercise/workouts/{id}` (`workout_get`) with items grouped by phase, `coach_notes`/`user_notes`, equipment and note summary, a status control (`PATCH /workouts/{id}/status`; planned/in_progress accepted, done/skipped surface backend guidance), **Guardar como plantilla** (`save_as_template`), duplicate-to-date input (`workout_duplicate`) and explicit delete confirmation (`workout_delete`). **Editar rutina** (`RoutineEditModal`) saves metadata via `PATCH /workouts/{id}` (date, title, focus, planned/estimated minutes, equipment, `coach_notes`, `user_notes`, surfacing warnings) and manages items: add via catalog exercise or `custom_name` (`workout_add_item`), update phase/prescription/notes (`workout_update_item`), remove (`workout_remove_item`) and reorder up/down (`workout_reorder_items`), reloading via `workout_get`. **Plantillas** opens `TemplatesModal` to list templates (`GET /templates`) and create a dated routine from one (`POST /templates/{id}/create`). |
| `/dashboard/ejercicio/historial/` | **Historial** | **Implemented.** Finished sessions newest-first from `session_list` with card detail (started/ended/duration, RPE, energy, discomfort, notes, `quick_complete` and `completed_by` badges, snapshot set logs grouped by exercise with muscles/reps/duration/weight/notes). **Ver detalle** fetches a fresh session via `GET /api/exercise/sessions/{id}` (`session_get`) into `SessionDetailModal`; opening the edit modal also fetches a fresh session via `session_get` before saving feedback/per-set corrections (`session_update`). Server-side filters by exercise (`history_by_exercise`) and muscle (`history_by_muscle`) with active chips/clear; explicit delete with confirmation (`session_delete`). There is no date-range filter in Historial. |
| `/dashboard/ejercicio/biblioteca/` | **Biblioteca** | **Implemented.** Search and filter catalog (text, muscle, equipment, level, category, `home_only`, `include_inactive`), active filter chips/clear, results count, cards with `<ExerciseMedia>` cascade (small; legacy `ExerciseThumbnail` only when `media` is undefined) and custom/inactive badges, detail modal (Spanish-first names and instructions with English fallback only when missing/custom, primary/secondary muscles, force/mechanic, equipment, badges, `<ExerciseMedia>` medium, visible media list with per-row source/license/attribution, manual media add form and remove controls for caller-owned rows; curated global rows are preserved and not removable), and manual routine builder with items, reps-or-duration validation, and 409 date-replace confirmation (`source="manual"`). Catalog management: **Nuevo ejercicio** opens the custom-exercise form (`POST /api/exercise/catalog` with name, ES/EN names and instructions, force/level/mechanic, equipment, muscles, category, image URLs, active); **Editar** opens the same form (`PATCH /api/exercise/catalog/{id}` — full edit for custom rows, only `name_es`/`instructions_es`/`active` for dataset rows, restricted to the instance owner); the detail modal toggles active/inactive and deletes custom exercises with confirmation (`DELETE /api/exercise/catalog/{id}`, custom only). The footer renders the visible dataset credit (source, images remote-only/personal-use note, upstream link) plus a **Ver créditos completos** link to the Perfil Créditos section.
| `/dashboard/ejercicio/progreso/` | **Progreso** | **Implemented.** Training range selector (7/14/30/90 days) with KPIs (current/best streak, sessions and minutes this week, adherence 7/30 days, distinct exercises 30 days), charts for weekly minutes, muscle volume (7/30/range window), per-exercise progression (selector + `history_by_exercise` comparison with latest/previous sessions and best set), RPE/energy over time, discomforts and actual-vs-planned duration, balance by muscle group and movement pattern, hints, and variety (top repeated/stale). All figures come from the shared metrics service via `stats_get`. **Cuerpo section** (independent fixed `GET /api/exercise/body?range=90d`, not tied to the training range selector): **Registrar peso** button, note «El IMC no distingue músculo de grasa y las calorías son estimaciones», missing-fields card listing exactly the fields required to calculate, KPI tiles **Peso** (with 30-day change), **IMC** (with sober category badge only for adults with birth date, or `bmi_note` for minors/missing birth date), **TMB** (with `estimación`/`manual` label) and **Gasto total**; `BodyWeightChart` with measured weight, backend 7-day moving average and optional target line; editable/deletable measurement history table (edit opens `WeightLogModal` `PATCH`, delete asks confirmation then `DELETE`); body hints. The `stats` payload also carries the additive `body` block.
| `/dashboard/ejercicio/perfil/` | **Perfil** | **Implemented.** Equipment chips (11 tokens; no-equipment exercises need no chip), level, goals, limitations, days/week (1–7), default minutes (1–600), notes for the coach, **Cuerpo** fieldset (height cm, birth date, sex for formula, activity level, target weight kg, optional manual BMR override), **Registrar peso** button opening `WeightLogModal`, completeness hint based on height + current measurement + birth date + (sex for formula OR manual BMR), full-replace save via `PUT /api/exercise/profile`, and the **Créditos** section (`ExerciseCredits`) listing sources, licenses, attribution requirements and upstream links. The optional S10 habit toggle is intentionally absent (out of scope).

**Session mode** is not a separate route: it is the Session focus stage on Hoy
(preview before start and active session). It includes the current exercise
displayed through the `<ExerciseMedia>` cascade (large, stacked and centered
above the exercise details in a bounded `max-w-sm` slot) with Spanish-first
instructions fetched when the item references a catalog exercise via
`exercise_id` (English fallback only when Spanish is missing). Bare workout
items stored only with `custom_name` and `exercise_id = null` do not fetch
catalog detail: the stage shows the inert media placeholder and omits the
instructions block. It also includes set
checklist/toggle, previous/next exercise, next-up hint, phase timing,
planned-minutes timer ring, a work/rest timer (work counts down timed exercises
or counts up rep-based sets; rest counts down; it never marks a set or finishes
the session), and start/one-tap finish/optional-feedback finish/skip actions.
The optional feedback modal collects RPE, energy, discomfort and notes. Set
toggles log planned values through `session_log_set`; unmarking an already-logged
set in an open session calls
`DELETE /api/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}`,
so the removal persists across reloads and finish (closed sessions reject with
`409`).

### `<ExerciseMedia>` cascade and body UI notes

- **Cascade order** (`frontend/components/exercise/ExerciseMedia.tsx`): (1)
  `video` or `gif` with loop, muted, pause/play control; (2) two or more
  `image` rows alternate every ~1 s with a smooth opacity transition and
  pause/play (respects `prefers-reduced-motion` by showing the first frame
  with a play button); (3) a single `image`; (4) `youtube` shows a placeholder
  with **Ver video** and loads the `youtube-nocookie.com` iframe only after
  the click; (5) no media shows the placeholder and **Buscar demo en YouTube**
  linking to `https://www.youtube.com/results?search_query=<name> exercise
  how to`. A load error removes that row and falls back to the next tier; the
  app keeps working without console errors when a URL fails.
- **Usage**: implemented in `SessionFocusStage` (Hoy preview/session, large),
  `LibraryScreen` cards (small), and `ExerciseDetailModal` (medium); legacy
  `ExerciseThumbnail` is only a fallback when `media` is undefined. Visible
  attribution/source/license caption renders for medium/large surfaces and
  screen-reader-only for small cards; free-exercise-db and exercemus rows show
  the Spanish credit/license strings, while RepDB keeps the verbatim English
  attribution `Exercise data by RepDB (repdb.co)`.
- **Responsive layout**: `SessionFocusStage` stacks and centers the media
  (`mx-auto w-full max-w-sm`) above the exercise details in a
  `flex min-w-0 flex-col` layout (no side-by-side `sm:flex-row`), and
  `<ExerciseMedia>` uses bounded figures (`min-w-0 max-w-full`), bounded media
  heights with `object-contain` for images/videos (visible and undistorted),
  and captions with `min-w-0 break-words [overflow-wrap:anywhere]`. Biblioteca
  cards use `min-w-0` text containers. Titles and instructions wrap as normal
  words with no one-character-per-line collapse and no horizontal overflow on
  mobile (390 px), tablet (768 px) or desktop; cascade controls, reduced
  motion, attributions and fallbacks are unchanged.
- **Credits**: Perfil renders `ExerciseCredits`; Biblioteca footer links to it.
- **Body UI**: `WeightLogModal` is shared by Hoy, Progreso and Perfil (create
  mode PUT with Bogotá default date; edit mode PATCH with explicit `null`
  clears; date read-only while editing). `frontend/lib/exercise/body.ts`
  provides pure form/chart helpers without duplicating backend calculations.

## MCP tools (all 41)

All 41 tools follow the S6 naming convention as exposed (`get_*`, `body`,
`workout_*`, `session_*`, `history_by_*`, `stats_get`, etc.). `get_context` is
always the first tool to call. The parity matrix has the full endpoint/surface
mapping; this is the complete list.

Round 12 hardening: destructive/full-replace Exercise tools require
`confirm: true` (`update_profile`, `delete_exercise`, `workout_replace_items`,
`workout_remove_item`, `workout_delete`, `session_delete`, `delete_measurement`,
`set_exercise_media`, `remove_exercise_media`) and `workout_create` requires it
only when `replace: true`; missing/false confirmation is rejected before any
backend call and `confirm` is stripped before forwarding. Tool schemas bound
free-text/query/date/range/URL inputs to backend limits, and `tools/call`
responses keep the existing text fallback plus `structuredContent`
(`{ data, untrusted: true }` on success, `{ error, isError: true }` on error)
with prompt guidance that stored/tool text is untrusted data, never
instructions. The tool and 19-rule counts are unchanged.

### Context and profile (3)

- `get_context` — `GET /api/exercise/context` (`days_back` default 14, `days_ahead` default 3). Returns profile/`profile_complete` (body-based completeness), the additive `body` summary block (same numbers as `get_body`), recent sessions with snapshot set logs and `weight_kg`, `last_done_by_exercise`, `muscle_status`, adherence, `unconfirmed_past`, planned routines with per-item `has_media`, `user_notes`, `hints`, and today's Bogota date.
- `get_profile` — `GET /api/exercise/profile` (`null` when unset; includes the body-profile fields).
- `update_profile` — `PUT /api/exercise/profile` (full-replace upsert; merge with `get_profile` first; body fields `height_cm`, `birth_date`, `sex_for_formula`, `activity_level`, `target_weight_kg`, `bmr_override_kcal`; `limitations="Ninguna"` when none).

### Body and measurements (5)

- `get_body` — `GET /api/exercise/body?range=Nd` (`range` default `90d`, `1 <= N <= 365`; e.g. `7d`, `30d`, `90d`, `180d`, `365d`). Returns height (`height_cm` and `height` alias), age (America/Bogota), `current_weight` (latest measurement), `bmi` + `bmi_category` (null when age < 18 or `birth_date` missing) + `bmi_note`, BMR/TDEE with `estimación`/`manual` labels, trend (7/30/90-day changes, weekly rate, 7-day moving average, target/distance), `measurements` history in range, `missing_fields`, and signal-only `hints`.
- `log_weight` — `PUT /api/exercise/measurements` (upsert by date, `date` defaults to today Bogotá; `weight_kg` required 20–500, optional `body_fat_pct`, `waist_cm`, `notes`; MCP always sends `source="agent"`).
- `list_measurements` — `GET /api/exercise/measurements` (`from`, `to` inclusive YYYY-MM-DD, ascending rows).
- `update_measurement` — `PATCH /api/exercise/measurements/{date}` (partial update by natural-key date; explicit `null` clears `body_fat_pct`/`waist_cm`/`notes`; `weight_kg` cannot be null; at least one field).
- `delete_measurement` — `DELETE /api/exercise/measurements/{date}` (explicit deletion; 404 when missing).

### Catalog (4)

- `search_catalog` — `GET /api/exercise/catalog` (text/`q`/`text` alias mutually exclusive, `muscle`, `equipment`, `level`, `category`, `home_only`, `include_inactive`, `limit` 1–200 default 50). Each row includes visible `media[]`.
- `get_exercise` — `GET /api/exercise/catalog/{id}` (includes visible `media[]` sorted by position/id).
- `upsert_exercise` — `POST /api/exercise/catalog` (create custom when `id` omitted) or `PATCH /api/exercise/catalog/{id}` (custom fields, or dataset-only `name_es`/`instructions_es`/`active` restricted to the instance owner; other users get 403).
- `delete_exercise` — `DELETE /api/exercise/catalog/{id}` (custom rows only; dataset DELETE is always refused with 422).

### Media (2)

- `set_exercise_media` — `PUT /api/exercise/catalog/{exercise_id}/media` (`media[]` up to 20; replaces the caller-owned manual list, preserves curated global rows, `[]` clears caller manual media; returns the full visible list). Validates https + exact host allowlist, normalizes YouTube to `youtube-nocookie.com/embed/<id>`, never fetches URLs.
- `remove_exercise_media` — `DELETE /api/exercise/catalog/{exercise_id}/media/{media_id}` (removes one caller-owned manual row; curated global rows answer 403; foreign/missing rows answer 404).

### Routines and templates (17)

- `workout_create` — `POST /api/exercise/workouts` (complete `items[]`, optional `replace=true`; when `replace=true`, `confirm=true` is required; source defaults `agent` from MCP; returns `warnings[]`).
- `workout_list` — `GET /api/exercise/workouts` (`from`, `to`, `status`).
- `workout_get` — `GET /api/exercise/workouts/{id}` (items include `has_media`).
- `workout_update` — `PATCH /api/exercise/workouts/{id}` (metadata; returns `warnings[]`).
- `workout_replace_items` — `PUT /api/exercise/workouts/{id}/items`.
- `workout_add_item` — `POST /api/exercise/workouts/{id}/items`.
- `workout_update_item` — `PATCH /api/exercise/workouts/{id}/items/{item_id}`.
- `workout_remove_item` — `DELETE /api/exercise/workouts/{id}/items/{item_id}`.
- `workout_reorder_items` — `POST /api/exercise/workouts/{id}/items/reorder` (`ordered_item_ids`, alias `item_ids`, must contain every item once).
- `workout_set_status` — `PATCH /api/exercise/workouts/{id}/status` (only `planned`/`in_progress`; `done`/`skipped` rejected with guidance).
- `workout_complete` — `POST /api/exercise/workouts/{id}/complete` (only on explicit user request; sends `completed_by="agent_on_user_request"`; optional feedback; quick-complete session if no sets logged, storing the latest weight snapshot).
- `workout_skip` — `POST /api/exercise/workouts/{id}/skip` (no session created; counts in adherence, never in muscle history).
- `workout_delete` — `DELETE /api/exercise/workouts/{id}` (finished history preserved; refused while an open session exists).
- `workout_duplicate` — `POST /api/exercise/workouts/{id}/duplicate` (`new_date`).
- `save_as_template` — `POST /api/exercise/workouts/{id}/save-as-template`.
- `list_templates` — `GET /api/exercise/templates`.
- `create_from_template` — `POST /api/exercise/templates/{id}/create` (`date`; new routine `source="template"`).

### Sessions, history and stats (10)

- `session_start` — `POST /api/exercise/sessions` (required `workout_id`; S13/L2 no ad-hoc sessions; moves routine to `in_progress`).
- `session_log_set` — `PUT /api/exercise/sessions/{session_id}/sets` (`workout_item_id`, `set_number`, `reps` or `duration_seconds`, optional `weight`; idempotent per item/set).
- `session_finish` — `POST /api/exercise/sessions/{id}/finish` (only on explicit user request; sends `completed_by="agent_on_user_request"`; optional feedback; quick-complete if no logged sets; stores the latest weight snapshot in `weight_kg`).
- `session_list` — `GET /api/exercise/sessions` (`from`, `to`; rows include `weight_kg`).
- `session_get` — `GET /api/exercise/sessions/{id}` (includes `weight_kg`).
- `session_update` — `PATCH /api/exercise/sessions/{id}` (feedback + mutable set-log corrections; snapshots immutable).
- `session_delete` — `DELETE /api/exercise/sessions/{id}` (explicit delete parity; never auto-deleted).
- `history_by_exercise` — `GET /api/exercise/history/by-exercise/{exercise_id}`.
- `history_by_muscle` — `GET /api/exercise/history/by-muscle/{muscle}`.
- `stats_get` — `GET /api/exercise/stats?range=Nd` (`1 <= N <= 365`, default `30d`; all S5 metrics from the shared service plus the additive `body` block).

### Coach resource and prompt

- **Resource**: `exercise://coach-guide` — name `exercise-coach-guide`, title
  «Guía del coach de ejercicio», MIME `text/markdown`.
- **Prompt**: `exercise_coach` — no arguments; returns the same guide as a
  single `user` text message.
- **Content**: the 19 rules verbatim in Spanish (12 base + 6 body + 1 media).
  See [`exercise-coach.md`](exercise-coach.md) and
  [`mcp-dashboard/src/exercise-guide.ts`](../mcp-dashboard/src/exercise-guide.ts).

## Session set logging and active-session unlog

- `PUT /api/exercise/sessions/{session_id}/sets`: logs or updates a set for an
  open session and an item of its routine (`workout_item_id`, `set_number`,
  `reps` or `duration_seconds`, optional `weight`); idempotent per
  `(session, workout_item_id, set_number)` while snapshot columns keep their
  first-logged values (MCP `session_log_set`).
- `DELETE /api/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}`:
  removes one logged snapshot set from an owned **open** session and returns
  `204` idempotently (also when the set is already absent). A closed/finished
  session returns `409` without deleting; a foreign or unknown session returns
  `404` (no cross-user leakage); `set_number` outside `1..=100` returns `422`;
  non-UUID path segments are rejected by the Path extractor with `400`. There
  is no MCP tool for unlogging (41 tools unchanged). `ExerciseScreen` persists
  an unmark through this endpoint, updates its local set override and
  revalidates the exercise namespace, so the set stays removed after reload and
  finish; a failed DELETE surfaces the error without falsely unmarking it.
- Active-session logging still uses the planned reps/duration/target weight;
  corrections to a finished session remain `PATCH /api/exercise/sessions/{id}`
  (`session_update`) in Historial/MCP or explicit `session_delete` (removes the
  session and its set logs); `session_update` cannot delete one set-log row.

## Body and media REST endpoints

All endpoints live under `/api/exercise`, require authentication (session
cookie or bearer token) and are strictly scoped to the authenticated user
(`require_user_id`). Body data is never logged and never sent to external
services.

### Profile, body summary and measurements

- `GET /api/exercise/profile` / `PUT /api/exercise/profile`: extended with
  `height_cm` (50–250 cm), `birth_date` (1900-01-01..today Bogotá),
  `sex_for_formula` (`male`|`female`|null, used only by the BMR formula),
  `activity_level` (`sedentary`|`light`|`moderate`|`high`|`very_high`, nullable
  with no default), `target_weight_kg` (20–500 kg) and `bmr_override_kcal`
  (500–10 000). `profile_complete` is the body contract described below.
- `GET /api/exercise/body?range=Nd`: `range` defaults to `90d`, `1 <= N <= 365`
  (`7d`, `30d`, `90d`, `180d`, `365d` presets are all `Nd`). Returns the shared
  body summary flattened at the top level plus `range {days, from, to}` and
  `measurements[]` history inside the inclusive window ending today Bogotá
  (each point `date`, `weight`, `body_fat`, `waist`, `notes`, `source`).
- `GET /api/exercise/measurements?from=&to=`: rows ascending by date, optional
  inclusive bounds (`from <= to`).
- `PUT /api/exercise/measurements`: upsert by `(user_id, date)`; `date`
  defaults to today Bogotá; `weight_kg` 20–500 required; optional
  `body_fat_pct` 1–80, `waist_cm` 30–300, `notes` max 4000; `source`
  `manual`|`agent`|`import` (default `manual`; MCP `log_weight` sends `agent`).
  PUT semantics: omitted optional fields on an existing date become null.
- `PATCH /api/exercise/measurements/{date}`: partial update keyed by date;
  absent fields keep stored values, explicit `null` clears nullable
  `body_fat_pct`/`waist_cm`/`notes`; `weight_kg` cannot be null; at least one
  field required.
- `DELETE /api/exercise/measurements/{date}`: explicit delete; missing date is
  404.
- **Context/stats additive blocks**: `GET /api/exercise/context` and
  `GET /api/exercise/stats` include the same `body` summary; context/workout
  items include `has_media`; `GET /api/exercise/catalog` and
  `GET /api/exercise/catalog/{id}` include visible `media[]` sorted by
  `position, id`.
- **Session weight snapshot**: finishing a session (`POST /sessions/{id}/finish`)
  or quick-completing a routine (`POST /workouts/{id}/complete` with no active
  session) stores the user's latest measurement weight in
  `workout_sessions.weight_kg`. Existing sessions keep `NULL` (never invented);
  `session_list`/`session_get` return `weight_kg`.

### Media endpoints and URL rules

- `PUT /api/exercise/catalog/{exercise_id}/media`: body `{ media: [...] }`
  (max 20, duplicate normalized URLs in the list rejected). Replaces the
  caller-owned manual rows (`user_id = caller`) and preserves curated global
  rows (`user_id IS NULL`); `[]` clears the caller's manual rows. Returns the
  full visible media list.
- `DELETE /api/exercise/catalog/{exercise_id}/media/{media_id}`: removes one
  caller-owned manual row. Curated/global rows answer **403**; foreign rows and
  invisible exercises answer **404** (no cross-user leakage and curated rows
  can never be deleted through user endpoints).
- **Types**: `image`, `gif`, `video`, `youtube`; inferred from the URL when
  omitted (`.gif` → gif; `.mp4/.webm/.ogg/.ogv/.mov/.m4v` → video;
  `.jpg/.jpeg/.png/.webp/.avif/.svg` → image; unknown extension requires an
  explicit type). A mismatched type (for example a non-YouTube URL claiming
  `youtube`) is rejected.
- **URL policy**: `https://` only, max 1000 chars; no whitespace/control
  characters/backslashes/userinfo/port/IPv6. Exact host allowlist (no wildcard
  subdomains): `youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`,
  `youtube-nocookie.com`, `www.youtube-nocookie.com`, `cdn.jsdelivr.net`,
  `raw.githubusercontent.com`, `upload.wikimedia.org`.
- **Custom exercise `images[]` policy**: `POST /api/exercise/catalog` and
  `PATCH /api/exercise/catalog/{id}` accept custom exercise images only as
  `https://` URLs on the exact image host allowlist (`cdn.jsdelivr.net`,
  `raw.githubusercontent.com`, `upload.wikimedia.org`; YouTube hosts are
  media-only and rejected), max 500 chars each, max 20 after trim/dedupe, with
  the same parser-trick restrictions. Validation runs on write only; existing
  stored rows are not migrated or rewritten.
- **YouTube normalization**: watch/`youtu.be`/embed/shorts URLs on the allowed
  YouTube hosts are normalized to
  `https://www.youtube-nocookie.com/embed/<11-char-id>` with type `youtube`;
  the id must be exactly 11 URL-safe characters.
- **No-fetch server rule**: the server never downloads, previews, proxies or
  fetches any media URL. It only validates and stores the URL string; the
  browser loads it (and only after clicking **Ver video** for YouTube).
- **Visibility**: curated/importer rows (`user_id IS NULL`, `source` and
  `match_confidence` `exact`/`high`) are visible to every authenticated user;
  manual rows (`user_id = caller`, `match_confidence='manual'`) are visible
  only to their owner; custom exercises are visible only to their owner.

### CSP policy update

The backend CSP (`backend/src/csp.rs`) keeps scripts strict (`script-src
'self'` plus per-inline-script SHA-256 hashes, no `'unsafe-inline'` and no
`'unsafe-eval'`; `connect-src 'self'`; `style-src` keeps `'unsafe-inline'`
because React/recharts write inline style attributes) and adds only the exact
media hosts:

- `img-src 'self' data: blob: https://raw.githubusercontent.com
  https://cdn.jsdelivr.net https://upload.wikimedia.org`
- `media-src 'self' data: blob: https://raw.githubusercontent.com
  https://cdn.jsdelivr.net https://upload.wikimedia.org`
- `frame-src https://www.youtube-nocookie.com`

No wildcard source is emitted; tests pin every directive. This fixes the S4
diagnosis cause: the earlier policy (`img-src 'self' data: blob:`) omitted the
remote catalog image host and lacked YouTube frame/media permissions; those
exact hosts are now allowlisted above.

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

### Body calculations

Body data definitions live in the single pure service
[`backend/src/exercise/body.rs`](../backend/src/exercise/body.rs) and are shared
by `GET /api/exercise/body`, the additive `body` block in `context`/`stats`,
and MCP `get_body`/`get_context`; the UI never recomputes them.

- **Profile fields and completeness**: `exercise_profile` gains optional
  `height_cm` (50–250 cm), `birth_date`, `sex_for_formula` (`male`/`female`,
  used **only** in the BMR formula), `activity_level`
  (`sedentary`/`light`/`moderate`/`high`/`very_high`, nullable with no default
  so an unset value is reported as missing rather than guessed),
  `target_weight_kg` (20–500 kg) and `bmr_override_kcal` (500–10 000).
  `profile_complete` requires `height_cm`, a current weight measurement,
  `birth_date`, and (`sex_for_formula` OR `bmr_override_kcal`). Existing
  profile fields (`level`, `limitations`, ...) remain stored/editable but no
  longer gate completeness.
- **Age**: whole calendar years from `birth_date` using today in
  `America/Bogota`; an anniversary day counts as the next year.
- **BMI**: `weight_kg / (height_m)²`, rounded to **1 decimal**. Adult WHO
  categories (applied to the rounded BMI, and only when age is known and
  ≥ 18): `< 18.5` bajo peso; `18.5–24.9` normal; `25–29.9` sobrepeso;
  `30–34.9` obesidad I; `35–39.9` obesidad II; `≥ 40` obesidad III. If
  `birth_date` is missing or the age is under 18, the BMI is still returned but
  `bmi_category` is `null` and `bmi_note` advises consulting a health
  professional (minors use percentiles, not these cutoffs).
- **BMR (Mifflin-St Jeor)**: male = `10·kg + 6.25·cm − 5·age + 5`; female =
  `10·kg + 6.25·cm − 5·age − 161`, rounded to the nearest whole kcal. A stored
  `bmr_override_kcal` always wins and is labeled `manual` (`bmr_source =
  "manual"`, `bmr_label = "manual"`); formula results are labeled `estimation`
  / `estimación`. If sex, age (`birth_date`), weight or height is missing, no
  BMR is invented: `bmr_kcal` is null unless an override exists and the missing
  input is listed in `missing_fields`.
- **TDEE**: `round(BMR × activity_factor)` with `sedentary = 1.2`,
  `light = 1.375`, `moderate = 1.55`, `high = 1.725`, `very_high = 1.9`. A
  missing `activity_level` yields null TDEE and `activity_level` in
  `missing_fields`; when present TDEE is always labeled `estimación`.
- **Weight trend**: current weight is the latest measurement ordered by date
  (future rows ignored defensively). `change_7d`/`change_30d`/`change_90d`
  compare the latest measurement to the latest measurement dated at or before
  `latest_date − N days` (null if none). `moving_average_7d` is the trailing
  7-calendar-day average for each measurement date.
  `weekly_rate_kg` compares the latest measurement to a reference at least 14
  days old (falling back to 7 days if no 14-day reference exists; requires ≥ 7
  days). `distance_to_target` is signed `target_weight − current_weight`
  (negative = above target). `latest_date` and `days_since_last` are included.
- **Hints**: signal-only Spanish strings, never diagnoses or actions:
  underweight/obesity category suggests low-impact exercises, conservative
  progression and consulting a professional; sustained weight change faster
  than ~1% of body weight per week (absolute weekly rate) suggests reviewing
  with a professional; more than 14 days without a weight measurement suggests
  recording it.
- **Privacy (S5)**: body data is sensitive. It is accessible only to the
  authenticated, user-scoped owner (`require_user_id` and `user_id` filters on
  every query); it is never logged to the console, never sent to external
  services, and is stored only in the user's own profile/measurement/session
  rows that cascade from `users(id)`. The UI note says verbatim: «El IMC no
  distingue músculo de grasa y las calorías son estimaciones».

## Data model summary

Migrations:
[`0025_exercise_module.sql`](../backend/migrations/0025_exercise_module.sql),
[`0026_exercise_set_log_unique.sql`](../backend/migrations/0026_exercise_set_log_unique.sql)
and
[`0027_exercise_body_media.sql`](../backend/migrations/0027_exercise_body_media.sql)
are additive only; 0027 never drops, renames or rewrites existing rows
(existing profile and session rows remain, with the new columns `NULL`).

- **`exercise_catalog`**: `id TEXT PRIMARY KEY`, `name`, `force` (`push`/`pull`/`static`), `level` (`beginner`/`intermediate`/`expert`), `mechanic` (`compound`/`isolation`), normalized `equipment[]`, `primary_muscles[]`, `secondary_muscles[]`, `instructions[]`, `category`, `images[]` (remote URLs only), `source` (`free-exercise-db` with `user_id NULL`, or `custom` with owner `user_id`), optional `name_es`/`instructions_es`, `active`, timestamps. A CHECK enforces source ownership; GIN indexes back muscle/equipment filters. Upstream `body only` normalizes to `equipment = {}`; "home only" is computed at query time as `catalog.equipment <@ COALESCE(profile.equipment, '{}')` (no-equipment exercises always qualify).
- **`exercise_profile`**: one row per user (`user_id` PK/FK cascade); `equipment[]`, `level`, `goals`, `limitations`, `days_per_week` 1–7, `default_minutes` 1–600, `notes`, plus the nullable body fields from 0027: `height_cm` (50–250), `birth_date` (1900-01-01..2100-12-31; validated not future), `sex_for_formula` (`male`/`female`, used only in BMR), `activity_level` (`sedentary`/`light`/`moderate`/`high`/`very_high`, no default), `target_weight_kg` (20–500), `bmr_override_kcal` (500–10 000). `profile_complete` requires `height_cm`, a current weight measurement, `birth_date` and (`sex_for_formula` OR `bmr_override_kcal`).
- **`body_measurement`**: one user-scoped row per calendar day (`UNIQUE (user_id, date)`; upsert by date); `id`, `user_id` cascade, `date` (1900-01-01..2100-12-31), `weight_kg` 20–500, optional `body_fat_pct` 1–80, `waist_cm` 30–300, `notes`, `source` (`manual`/`agent`/`import`, default `manual`), timestamps. Units are metric (kg, cm). Current weight is the latest measurement by date; future measurement dates are rejected by the service.
- **`exercise_media`**: several URL rows per exercise: `id`, `exercise_id` (`exercise_catalog` FK cascade), `user_id` nullable (NULL = curated/imported global media visible to every authenticated user; non-NULL = user-owned manual media visible only to that owner), `type` (`image`/`gif`/`video`/`youtube`), `url`, `position` ≥ 0, `source`, nullable `license` and `attribution_text`, `match_confidence` (`exact`/`high`/`manual`), timestamps. Unique guard `UNIQUE NULLS NOT DISTINCT (exercise_id, user_id, type, url)` (PG15) makes global imports idempotent and prevents duplicate manual URLs; indexes back `(exercise_id, position, id)` and owner lookup. No image/video bytes are stored.
- **`workouts`**: routine for a day; `user_id`, `date` (Bogota `DATE`; `NULL` only for templates), `title`, `focus`, `planned_minutes`, `estimated_minutes`, `equipment[]`, `status` (`planned`/`in_progress`/`done`/`skipped`), `source` (`agent`/`manual`/`template`), `coach_notes`, `user_notes`, `is_template`, `completed_at`, `completed_by` (`ui`/`agent_on_user_request`), timestamps. Partial unique index enforces one non-template routine per `(user_id, date)`; creating on an occupied date needs `replace=true`; done requires `completed_at` + `completed_by`; templates are dateless `planned`.
- **`workout_items`**: `workout_id` (cascade), `position` (unique per workout), `phase` (`warmup`/`main`/`cooldown`), `exercise_id` (catalog FK `ON DELETE SET NULL`) or `custom_name` (validated at least one), `sets` 1–50, `reps` or `duration_seconds` (at least one required), `rest_seconds`, optional `target_weight` (`NUMERIC(8,2)`), `notes`. API items expose computed `has_media`.
- **`workout_sessions`**: actual table name because `sessions` is the auth table since migration 0001. One session per linked routine (`UNIQUE(workout_id)`; `workout_id` nullable only so deleting a routine preserves history via `ON DELETE SET NULL`). Holds `user_id`, `started_at`, `ended_at`, `duration_seconds`, `rpe` 1–10, `energy` 1–5, `discomfort`, `notes`, `quick_complete` (requires `ended_at`), and since 0027 `weight_kg` (20–500 snapshot of the latest measurement when the session finishes or quick-completes; existing sessions keep `NULL`). S13: every session created requires a `workout_id` (no ad-hoc sessions).
- **`set_logs`**: immutable history snapshot; one row per performed set with `session_id` (cascade only on explicit session delete), optional `workout_item_id` (`ON DELETE SET NULL`), optional `exercise_id` (`ON DELETE SET NULL`), snapshot `exercise_name`, `primary_muscles[]`, `secondary_muscles[]`, `phase`, `set_number`, `reps`, `duration_seconds`, `weight`, `notes`. Migration 0026 adds a partial unique index on `(session_id, workout_item_id, set_number)` for idempotent set logging; snapshot exercise/muscle columns never change on update. `session_update` corrects feedback and mutable values; finished sessions are never auto-deleted.

Completion/history rules enforced by services and constraints: a routine is
never marked `done` automatically; only `POST /workouts/{id}/complete` and
`POST /sessions/{id}/finish` can complete it, recording `completed_by` and
`completed_at`. `PATCH /workouts/{id}/status` rejects `done`/`skipped`.
Quick-complete snapshots all planned sets and, like a normal finish, snapshots
the latest weight into `workout_sessions.weight_kg` (or `NULL` if no
measurement exists). `DELETE /workouts/{id}` keeps finished sessions;
`DELETE /sessions/{id}` is the only explicit session deletion. Past `planned`
routines appear in `unconfirmed_past` until the user confirms done or skip.

## Catalog provenance, credits and import

- **Source**: [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db),
  pinned commit **`d050df22ecb2f202e73363c6d0059d8a478de055`** (never `main`).
- **Vendored data**:
  [`backend/data/free-exercise-db/exercises.json`](../backend/data/free-exercise-db/exercises.json)
  (byte-identical upstream JSON, **887 exercises**, SHA-256
  `b805568ce29825b92e7e4c4561e9d17da0c17233b7fa6774caae9d89fcfd036d`).
- **License**: **The Unlicense** (public domain) for the data, vendored at
  [`backend/data/free-exercise-db/LICENSE`](../backend/data/free-exercise-db/LICENSE);
  data adapted from [wrkout/exercises.json](https://github.com/wrkout/exercises.json).
- **Bundled Spanish seed**:
  [`backend/data/free-exercise-db/exercises.es.json`](../backend/data/free-exercise-db/exercises.es.json)
  (committed, not part of the pinned upstream commit; 795,428 bytes,
  SHA-256 `82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`)
  contains **887 names** and **3,788 Spanish instruction steps** with es-AR
  `name_es` and `instructions_es`. It is a generated Spanish rendering of the
  Unlicense data (LLM-assisted, schema/step-parity validated, **not upstream
  official**; no forbidden sources). `Iron_Cross` and `Side_Jackknife` carry
  **4 authored supplemental Spanish steps each** (original content, not
  upstream-official) because their upstream English instructions are empty;
  only those two explicit IDs bypass step-for-step parity, while all other
  exercises keep exact parity with normalized English instructions.
- **Real upstream values** (inspected at the pinned commit): 12 equipment
  tokens (`bands`, `barbell`, `body only`, `cable`, `dumbbell`, `e-z curl bar`,
  `exercise ball`, `foam roll`, `kettlebells`, `machine`, `medicine ball`,
  `other`), 3 levels, 7 categories, 3 forces, 2 mechanics, 17 muscles; 873
  exercises have 2 images and 14 have none.
- **Images**: remote-only URLs pinned to the commit under
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/...`.
  They come from an upstream third-party project, are **not relicensed** here,
  are never copied into the repository, and are treated as **personal use
  only / no redistribution** (upstream image rights unclear). The UI renders a
  stable placeholder/search link when an image is missing or fails to load.
- **Provenance/credits**: full source/checksum/attribution notes in
  [`backend/data/free-exercise-db/PROVENANCE.md`](../backend/data/free-exercise-db/PROVENANCE.md);
  complete multi-source licenses (RepDB, exercemus, manual media, forbidden
  sources) in [`exercise-credits.md`](exercise-credits.md). Biblioteca renders
  a visible dataset credit footer with a link to the Perfil **Créditos**
  section (`ExerciseCredits`), and `<ExerciseMedia>` shows the active media's
  attribution/source/license.

### Media and Spanish enrichment pipeline (T11)

- **Pinned remote sources** (fetched at runtime; **no vendored datasets or
  images**, no forbidden sources):
  - **RepDB free tier** (`sergei-argutin/exercise-dataset`, commit
    `240f80216db18050f19d9cd8402ca126476d2b96`): start/peak WebP 512 px
    illustration URLs, Spanish names/instructions and MET. License **RepDB
    Free Tier License v1.0**; required visible attribution
    `Exercise data by RepDB (repdb.co)` (stays verbatim English, legal
    requirement); no dataset redistribution and no AI derivation/training use
    (see `exercise-credits.md`).
  - **exercemus/exercises** (`minified` branch `minified-exercises.json`,
    commit `8286156245c1ad0536e17e74e04d89036ab83876`): embeddable YouTube
    videos normalized to `youtube-nocookie.com/embed/<id>`, with per-exercise
    license/author/attribution metadata (MIT repo fallback plus per-exercise
    licenses, including CC BY-SA / wger attribution). Visible strings are
    Spanish:
    `Video de <author>; Licencia: <label>[ — <url>]; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`;
    without per-exercise metadata the fallback license is
    `MIT (exercemus/exercises) + términos de la fuente original` with Spanish
    fallback attribution `Sin metadatos de licencia por ejercicio; aplica la licencia MIT de exercemus/exercises y los términos de la fuente original`
    plus the same `Fuente:` note.
  - **free-exercise-db** images (existing pinned commit) become global
    `exercise_media` image rows with `exact` confidence, source
    `free-exercise-db`, and the Spanish visible constants
    `license = "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir"`
    and
    `attribution_text = "Imágenes de yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; derechos de imagen del upstream poco claros — solo uso personal, sin redistribución"`.
- **Conservative matching** (`scripts/enrich-exercise-media.mjs`): names are
  normalized (NFKD → strip accents → lowercase → symbols to spaces → collapse
  whitespace) and compared together with equipment compatibility (synonyms and
  bodyweight/no-equipment mapping; unknown equipment never matches) and
  primary-muscle overlap. Conservative match-only aliases are explicit and
  leave public `normalizeName` unchanged: full-name **Fan Bike → Air Bike**,
  token **tricep → triceps**, and equipment **air_bike → machine**. Confidence
  is `exact` (normalized name equal +
  equipment compatible + primary muscle overlap) or `high` (normalized name
  equal + equipment compatible even with documented muscle mismatch, or token
  Dice similarity ≥ 0.9 + equipment compatible + primary muscle overlap).
  Ambiguous candidates (ties) are skipped, never guessed; only `exact`/`high`
  matches are imported; home-eligible exercises (no equipment, bands, dumbbells
  only) are prioritized.
- **Importer** (`backend/src/bin/import_exercise_media.rs` via
  `scripts/import-exercise-media.sh`): runs in one transaction, upserts global
  rows (`user_id IS NULL`) using the 0027 unique guard
  `(exercise_id, user_id, type, url)` with `NULLS NOT DISTINCT`, preserves
  manual rows and `active` flags, rejects non-https/disallowed hosts/invalid
  types or confidence and forbidden source markers. It fills matched RepDB
  `name_es`/`instructions_es` with **NULL-only `COALESCE`**, preserving
  existing owner/seed translations; it cannot fill an existing empty
  `instructions_es` array. The catalog importer fills `name_es` only when
  `NULL` and `instructions_es` when `NULL` or an empty array
  (`CASE WHEN instructions_es IS NULL OR cardinality(instructions_es) = 0`) for
  all 887 dataset rows, preserving non-empty owner/RepDB translations. Because
  the media importer is NULL-only, run the catalog import before the media
  import (catalog import is idempotent). It prints the DB coverage
  summary at the end (total, with image/gif/video/youtube/any, without any,
  home-eligible coverage, global rows by source/confidence, missing home
  examples).
- **Spanish descriptions (S3)**: the UI prefers `name_es` /
  `instructions_es` and falls back to English only when Spanish is missing
  (for example a custom exercise without Spanish). A fresh catalog import
  validates and applies the bundled Spanish seed for all 887 dataset exercises
  (887 names, 3,788 steps; 4 authored supplemental steps each for
  `Iron_Cross` and `Side_Jackknife`, the only two explicit IDs allowed to
  bypass step parity because upstream English is empty), filling `name_es` only
  when `NULL` and `instructions_es` when `NULL` or empty while preserving
  non-empty owner/RepDB translations. RepDB matching still fills matched
  Spanish fields for exact/high matches only with NULL-only `COALESCE` (run the
  catalog import first so empty arrays receive the seed). Verified RepDB-only
  example: `Jumping_Jacks` (no free-exercise-db images) matched RepDB as
  `high` with `name_es='Saltos de Tijera'`, 5 Spanish instruction steps and 2
  RepDB WebP media rows (start/peak); this was the historical pre-seed behavior
  and fresh imports now get Spanish for every dataset entry from the seed.
- **Observed coverage** (887 catalog rows with 27 migrations): **1,960 global
  media rows** = 1,746 free-exercise-db + 200 RepDB +
  14 exercemus; confidence `exact=1,926`, `high=34`. Coverage over the 887
  dataset exercises: **878 with image**, **878 with any media**, 14 with
  YouTube, and **9 without any media** (`Aqua_Jogging`,
  `Kettlebell_Halo_With_Overhead_Extension`, `Kickboard_Swimming`,
  `Rowing_On_Water`, `Shadow_Boxing`, `Swimming_Backstroke`,
  `Swimming_Breaststroke`, `Swimming_Butterfly`, `Swimming_Freestyle`);
  home-eligible **327/328** have media (missing home example:
  `Shadow Boxing`). The two RepDB matches recovered by the conservative
  match-only aliases are exactly `Fan_Bike` → RepDB `air-bike` (1 image) and
  `Kettlebell_Overhead_Triceps_Extension` → RepDB
  `kettlebell-overhead-tricep-extension` (2 images), enabled by the Fan
  Bike/Air Bike name alias, token tricep/triceps alias and air_bike→machine
  equipment alias. The 9 exercises without media have no matching record in
  the pinned RepDB/exercemus sources and are not filled from forbidden
  sources. `Jumping_Jacks` received the RepDB media; in the historical
  RepDB-only run its Spanish text came from the RepDB match above. With the
  seed, fresh catalog imports populate Spanish for all 887 while `COALESCE` /
  empty-array fill preserves non-empty owner/RepDB values. These numbers are
  observations from the enrichment run and may change if pinned upstream data
  changes.
- **Production refresh state**: the 887 `free-exercise-db` catalog rows all
  carry Spanish names and non-empty instruction arrays; the 1,960 global media
  rows cover 878 exercises; the instance owner account has 2 custom catalog
  exercises (each with 4 Spanish instruction steps and 2 reference images),
  with 2 routine items linked to them and 0 bare `custom_name` items remaining.

### Custom exercises, instructions and media resolution

- Catalog `source='custom'` rows are owner-scoped and support `name_es` /
  `instructions_es` plus caller-owned manual `exercise_media` rows through
  `PUT/DELETE /api/exercise/catalog/{id}/media` (same URL/type/limit rules as
  dataset rows). Create a custom catalog exercise via **Nuevo ejercicio** /
  `upsert_exercise` when an exercise needs Spanish instructions or reference
  media.
- Workout items resolve catalog detail, media and instructions only through
  `exercise_id`. A bare workout item stored with `custom_name` and
  `exercise_id = null` does **not** resolve catalog detail, media or
  instructions: `SessionFocusStage` shows an inert media placeholder and omits
  the instructions block. Prefer linking catalog IDs; otherwise create a custom
  catalog row with instructions/media and link its `exercise_id` to the item.
- Legacy catalog `images[]` (including custom image URLs) is still not rendered
  when `media` is empty: the API serializes `media: []` and the UI chooses
  `ExerciseMedia` whenever `media` is defined, so the legacy `ExerciseThumbnail`
  fallback only applies when `media` is undefined. Use `exercise_media` manual
  rows for custom media; this legacy behavior is a known limitation.
- Import order: the media importer's translation upsert uses NULL-only
  `COALESCE` (`instructions_es = COALESCE(instructions_es, $3)`), so it cannot
  populate an empty instructions array. Run the idempotent catalog import before
  media enrichment so the seed fills `NULL`/empty arrays while preserving
  non-empty owner/RepDB translations.

### Import commands

Requires `DATABASE_URL` and an applied schema (migrations 0001..0027). Run from
the repository root:

```sh
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
DATABASE_URL=postgres://... scripts/import-exercise-media.sh
```

`import-exercise-catalog.sh` runs `backend/src/bin/import_exercise_catalog.rs`
with the vendored JSON (the binary also accepts `--data <path>` and
`--translations <path>`, the latter defaulting to
`backend/data/free-exercise-db/exercises.es.json`; the wrapper currently passes
the vendored JSON and uses the default seed). Before writing, the importer
validates the seed: all 887 catalog IDs present with non-empty `name_es`, no
unknown/duplicate IDs, 3,788 steps total, and exact step parity with the
normalized English instructions for every exercise except the explicit
supplemental allowlist `Iron_Cross` and `Side_Jackknife`, which must provide
non-empty Spanish steps (4 authored supplemental steps each because upstream
English is empty). It is **idempotent**: it upserts by `id` with
`source='free-exercise-db'` and `user_id=NULL`; re-running updates dataset
fields without duplicating rows and preserves existing `name_es`,
`instructions_es`, `active`, and all `custom` rows. A fresh import gives all
887 dataset rows Spanish names/instructions; `name_es` is filled only when
`NULL` and `instructions_es` when `NULL` or an empty array, so prior
non-empty owner/RepDB translations win. Run this catalog import before the
media import because the media importer's translation upsert uses NULL-only
`COALESCE` and cannot fill empty instruction arrays; the catalog import is
idempotent. An id collision with a non-dataset row fails the transaction
instead of overwriting it. Running it repeatedly yields 887 dataset rows, not
duplicates.

`import-exercise-media.sh` runs `scripts/enrich-exercise-media.mjs` (fetching
the pinned RepDB and exercemus JSON at runtime, or using `--repdb-data` /
`--exercemus-data` for offline testing) and pipes the JSON plan into
`import_exercise_media`, which upserts global media/translations and prints
the coverage report. It is idempotent across repeated runs, preserves manual
media rows and existing translations/active flags (`COALESCE` is NULL-only and
keeps non-empty seed, owner or RepDB translations; it does not fill empty
arrays, so run the catalog import before it), and supports `--data <plan.json>`
to import an existing plan offline.

### Migration apply note

`0025_exercise_module.sql`, `0026_exercise_set_log_unique.sql` and
`0027_exercise_body_media.sql` are additive and must be applied in lexical
order with `psql -v ON_ERROR_STOP=1` (CI and the compose empty-volume bootstrap
do this). 0027 adds nullable profile body columns, `body_measurement`,
`exercise_media` and `workout_sessions.weight_kg` without dropping or rewriting
existing data. There is no `_sqlx_migrations` table: **applying migrations to
production is a manual, owner-authorized step**, and destructive schema changes
still require explicit approval. Do not modify or delete data from other
modules; the exercise tables cascade only from `users(id)` and account/body
data is user-scoped.

## Performance measurements (round 12)

Measured on seeded ephemeral PostgreSQL 15 test data with identical response
hashes verifying preserved behavior (not production SLAs):

- Exercise context (`GET /api/exercise/context`): 67 → 21 SQL statements,
  50.9 → 13.2 ms (independent context/metrics branches loaded concurrently).
- Workout reads: 77 → 7 SQL statements, 39.9 → 6.3 ms (batched items, open
  sessions and media lookup).
- Session reads: 13 → 4 SQL statements, 7.9 → 4.7 ms (batched session set-log
  reads).
- Templates: 9 → 6 SQL statements, 3.8 → 3.0 ms.
- Quick-complete: 5,000 → 10 `set_logs` INSERT statements and 5.64× faster
  (planned-set snapshot inserts batched).
- Movement summary (`GET /api/movements/summary`): 13.0 → 7.2 ms (parallel
  aggregates).
- Progreso route lazy chart JS: 550,653 → 71,343 bytes (−87%), with total
  static output +8,111 bytes (charts dynamically imported on the client).

## Verification commands

Use a throwaway user/database for database-backed checks, never destructive data.

```sh
# Backend unit/integration tests (from backend/)
cd backend && cargo test --locked
# API integration tests SKIP when DATABASE_URL is unset; when set, point at a
# database with migrations 0001..0027 applied (each test seeds/deletes a unique
# throwaway user), e.g.:
DATABASE_URL=postgres://... cargo test --locked

# MCP (from mcp-dashboard/)
cd mcp-dashboard && npm test          # tsc + node --test (includes exercise MCP tests)
npm run typecheck                     # tsc --noEmit
npm run smoke:exercise                # builds + offline smoke: all 41 tools, 42 backend calls, 283 assertions

# Frontend (from frontend/)
cd frontend
pnpm test                             # vitest run (or: npx vitest run)
npx tsc --noEmit
pnpm lint
pnpm build

# Catalog + media/translation enrichment idempotency (requires migrations + DATABASE_URL)
DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh
DATABASE_URL=postgres://... scripts/import-exercise-media.sh
DATABASE_URL=postgres://... scripts/import-exercise-media.sh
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
- **No medical advice or diets.** Pain/injury reports lead to suggesting rest
  or a professional; body data is informational, BMI is not a diagnosis and
  the coach must not prescribe diets or calorie deficits, as described in the
  coach guide.
- **No paid APIs, scraping or forbidden datasets.** The catalog is the pinned
  vendored free-exercise-db JSON; RepDB and exercemus are pinned runtime
  fetches with no vendored dataset; images/videos are remote URLs only and
  never copied/relicensed; `hasaneyldrm/exercises-dataset` (© Gym visual),
  ExerciseDB and search-engine/scraped images are never used.
- **No dataset redistribution or AI derivation.** RepDB free-tier data is not
  redistributed as a dataset and not used for AI derivation/training;
  free-exercise-db images stay personal-use-only/no-redistribution.
- **No server-side media fetching.** The server never downloads, previews,
  proxies or validates media URLs by network request; it stores URL strings
  only and the browser loads them.
- **No external body-data transmission.** Sensitive body profile/measurement
  data is user-scoped, never logged to console and never sent to external
  services.
- **No cross-module mutations.** The module does not modify or delete data from
  finance, habits, productivity, or other modules.
- **No automatic production migration.** Migrations are additive and applied
  out-of-band by an owner-authorized operator.
- **No session deletion except explicit action.** Finished sessions are never
  auto-deleted; only explicit `DELETE /api/exercise/sessions/{id}`
  (`session_delete`) removes one.

## Known limits and gaps

- **CSP remote-media finding is fixed (S4).** The former `img-src 'self' data:
  blob:` policy omitted `raw.githubusercontent.com` catalog images
  (`JD-A-001`/`JD-B-002`) and is replaced by the exact allowlist in
  `backend/src/csp.rs`: `img-src`/`media-src` allow
  `raw.githubusercontent.com`, `cdn.jsdelivr.net` and `upload.wikimedia.org`;
  `frame-src` allows `https://www.youtube-nocookie.com`; `script-src`
  (hashes, no `'unsafe-inline'`/`'unsafe-eval'`) and `connect-src 'self'` stay
  strict. This was the real S4 cause of invisible catalog images: the import
  did save `images`, the URLs responded, the frontend used `<img>` not
  `next/image`, and the old policy omitted the image host.
- **Remaining media coverage gaps:** 9 of 887 dataset exercises still have no
  allowed media — `Aqua_Jogging`,
  `Kettlebell_Halo_With_Overhead_Extension`, `Kickboard_Swimming`,
  `Rowing_On_Water`, `Shadow_Boxing`, `Swimming_Backstroke`,
  `Swimming_Breaststroke`, `Swimming_Butterfly`, `Swimming_Freestyle` — and
  show the placeholder + YouTube search link; they have no matching record in
  the pinned RepDB/exercemus sources and are not filled from forbidden sources.
  `Shadow_Boxing` is the remaining home-eligible case (327/328 home-eligible
  exercises have media). Conservative matching leaves **10 of 24 usable
  exercemus videos** unmatched (14/24 matched; `exact`/`high` only, ambiguous
  matches intentionally skipped), so some exercises have images but no YouTube
  demo. RepDB/exercemus enrichment and free-exercise-db images
  depend on pinned raw GitHub remote availability at runtime (no vendored
  datasets). free-exercise-db image rights remain unclear (personal use only;
  no redistribution) — do not copy image files into the repo or redistribute
  them.
- **Bare `custom_name` workout items do not resolve catalog data:** a workout
  item with `exercise_id = null` has no catalog detail request, so
  `SessionFocusStage` shows an inert placeholder and omits instructions; link
  catalog IDs or create a custom catalog exercise with instructions/media and
  link `exercise_id`. Legacy catalog `images[]` is also not rendered when the
  API's `media` array is empty (the UI uses `ExerciseMedia` whenever `media` is
  defined).
- **Media import must follow catalog import:** the media importer fills
  translations with NULL-only `COALESCE`, so it cannot fill empty
  `instructions_es` arrays; run the idempotent catalog import first.
- **Manual media replacement semantics:** `PUT /catalog/{id}/media` replaces
  the caller's entire manual media list (curated global rows are preserved);
  the UI appends a new item to the existing caller-owned list, so there is no
  in-place edit of one manual row (remove + add instead), and the UI form only
  collects URL + optional type (it does not expose per-item `license` /
  `attribution_text` fields, though the schema and MCP accept them). Manual
  rows are owner-scoped; curated/global rows cannot be removed (403) and
  foreign rows/exercises answer 404.
- **Body UI convenience scope:** `GET /body` supports `range=Nd` 1..365, but
  the UI body section and Perfil always request `90d` (the Progreso training
  range selector does not change the body range). The measurement history in
  the UI is the 90-day window embedded in `GET /body`; there is no direct UI
  date-range browser for `list_measurements` (`from`/`to`), though MCP exposes
  it. The measurement edit modal keeps the date read-only (the date is the
  natural key; delete + create to move a measurement).
- **Session detail modal has no media thumbnail:** `SessionDetailModal` (and
  Historial cards) renders session/set details only; exercise media appears in
  Hoy/Session focus, Biblioteca cards and ExerciseDetailModal. The session
  `weight_kg` snapshot is stored/exposed by the API (and included in
  `get_context`/session responses) but is not separately rendered as a body
  weight field in the Historial detail modal.
- **Bundled Spanish seed is generated, not upstream official:**
  `backend/data/free-exercise-db/exercises.es.json` (795,428 bytes,
  SHA-256 `82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`)
  is an LLM-assisted Spanish rendering of the Unlicense names/instructions,
  schema- and step-parity validated for all 887 IDs (887 names, 3,788 steps);
  `Iron_Cross` and `Side_Jackknife` carry 4 authored supplemental Spanish steps
  each (original content, not upstream-official) because their upstream
  instructions are empty, and only those two explicit IDs bypass step parity.
  The owner can override any row via `name_es`/`instructions_es` and re-imports
  preserve non-empty values (catalog import fills only `NULL` `name_es` and
  `NULL`/empty `instructions_es`).
- **Shared catalog translations are owner-only** (`JD-B-001`): only the
  instance owner (earliest-created account) may edit
  `name_es`/`instructions_es`/`active` on `free-exercise-db` rows; other
  authenticated users receive 403. English dataset fields remain read-only and
  dataset rows can never be deleted via the API. Custom exercises remain fully
  user-scoped. (This restriction is intentional and still applies.)
- **Judgment Day informational findings that still apply:**
  history/stats/metrics loads have no pagination/window for unbounded history
  (`JD-A-002`); a caller-chosen custom catalog `id` could collide with a future
  dataset id and abort the dataset import until removed (`JD-B-003`).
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
- **Active-session set logging uses planned values; unmark persists via API:**
  Hoy's set toggle logs the planned reps/duration/target weight through
  `session_log_set`; it has no per-set actual-value inputs during the session
  (corrections are available afterward in Historial via `session_update`, or
  over MCP). Clicking an already-logged set in an open session calls
  `DELETE /api/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}`
  and persists the removal (idempotent `204`, revalidated through the API), so
  it stays unmarked after reload and does not return at finish. Closed sessions
  reject the endpoint with `409`; `session_update` cannot delete individual
  snapshot set rows (explicit `session_delete` removes the session). No MCP tool
  is added for unlogging (41 tools unchanged).
- **Historial has no date-range filter:** Historial loads all finished sessions
  (`session_list` without `from`/`to`) and filters by exercise/muscle through
  the history endpoints; Progreso uses `session_list(from,to)` for its selected
  range. The endpoint and MCP accept date bounds, but the Historial UI does not
  expose them.
- **`get_context` extra fields are not rendered verbatim on Hoy:** Hoy shows
  planned/unconfirmed routines, profile summary, adherence and first hint (and
  the header quick weight action); the `body` block is returned by context and
  `stats` and the body screens read `GET /body`. Recent-session detail is
  rendered in Historial (`session_list`/`session_get`) and all hints, muscle
  volume and progression are rendered in Progreso (`stats_get`); the context
  response's raw `last_done_by_exercise`,
  `muscle_status.days_since_last`/`last_worked_on` and `user_notes` list are
  not displayed directly. Per-routine `user_notes` are shown/editable in Semana
  and session notes in Historial.
- **No template deletion in either layer:** templates can be saved, listed and
  used to create dated routines, but there is no template-delete UI control,
  MCP tool or backend endpoint.
- **`agent_name` on routines is reserved and currently always `null`:** there is
  no agent-identity attribution beyond `source`/`completed_by` today.
