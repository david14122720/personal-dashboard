# Exercise Module Specification

## Purpose

Agent-first personal exercise module of Control Deck (`odd/tasks/exercise-module.md`,
S1–S13): an MCP-controllable catalog, profile, day routines, sessions and
history, with one shared server metrics service consumed by both the UI and the
MCP layer.

## Requirements

### Requirement: Agent-First Parity and Single Metrics Source

Every action possible in the Exercise UI SHALL have an equivalent MCP tool, and
every MCP capability that mutates exercise data SHALL have a documented UI
surface or be explicitly recorded as a gap in the UI↔MCP parity matrix.
Derived metrics SHALL be calculated in exactly one backend service
(`backend/src/exercise/metrics.rs`) and read from there by the UI REST endpoints
and the MCP tools; no separate client-side metric implementation may disagree
with it.

#### Scenario: Agent plans a full day sequence over MCP

- GIVEN an authenticated user with a configured profile
- WHEN the agent calls `workout_create` for today, tomorrow and the day after
- THEN the three routines appear in the UI without any extra step and are
  readable through `get_context` and `workout_list`

#### Scenario: UI and MCP read the same metrics

- GIVEN finished sessions, skipped routines and planned routines
- WHEN the UI reads `GET /api/exercise/stats` or `GET /api/exercise/context`
  and the agent calls `stats_get` or `get_context`
- THEN both responses carry identical adherence, volume, variety, progression,
  effort, balance and hints figures computed by the shared metrics service

#### Scenario: UI action has an MCP counterpart

- GIVEN any existing non-navigation UI action that persists exercise data
- WHEN the parity matrix is inspected
- THEN the action lists a backend endpoint and an equivalent MCP tool, and no
  UI-only data mutation is found

### Requirement: Pinned Catalog, Attribution and Idempotent Import

The catalog SHALL be based on `yuhonas/free-exercise-db` pinned to commit
`d050df22ecb2f202e73363c6d0059d8a478de055` (never a moving branch) with data
under The Unlicense, adapted from `wrkout/exercises.json`. The import script
SHALL be idempotent (upsert by `id`, `source='free-exercise-db'`,
`user_id=NULL`), preserving existing `name_es`, `instructions_es`, `active` and
custom rows. "Home-only" SHALL be calculated at query time from the profile's
available equipment (including no-equipment exercises) and MUST NOT be a static
field. English source data SHALL support optional `name_es` and
`instructions_es`; the UI SHALL show Spanish when present, otherwise English.
Per-user custom exercises (`source='custom'`) SHALL be supported. Dataset
images SHALL NOT be copied or relicensed; only pinned remote URLs may be stored,
the UI MUST work without images, and dataset credits MUST be documented and
shown visibly in the module (source attribution, remote-only images notice and
upstream link).

#### Scenario: Repeat import does not duplicate or overwrite translations

- GIVEN the 887-exercise dataset is imported, then a row has `name_es` set and a
  custom exercise exists
- WHEN `DATABASE_URL=... scripts/import-exercise-catalog.sh` runs again
- THEN the catalog still contains 887 dataset rows with no duplicates, the
  translation and active flag remain, and the custom row is untouched

#### Scenario: Home-only follows the profile

- GIVEN an exercise requiring `dumbbell` and an exercise with `equipment = []`
- WHEN the profile equipment does not include `dumbbell` and `home_only=true` is
  queried
- THEN only the no-equipment exercise qualifies
- AND adding `dumbbell` to the profile qualifies both without a catalog write

#### Scenario: Spanish fallback and missing images

- GIVEN a catalog exercise without `name_es`/`instructions_es` and with no
  image or a failing remote image
- WHEN the Biblioteca renders it
- THEN the English name/instructions are shown and a stable placeholder is used
  without breaking the layout

#### Scenario: Credits are present

- GIVEN the repository documentation
- WHEN the dataset attribution is inspected
- THEN `docs/exercise-credits.md`, `docs/exercise-module.md` and
  `backend/data/free-exercise-db/PROVENANCE.md` credit
  `yuhonas/free-exercise-db` (Unlicense, adapted from `wrkout/exercises.json`)
  and state that images are remote third-party URLs not relicensed here

#### Scenario: Biblioteca shows the visible dataset credit

- GIVEN the Biblioteca screen
- WHEN it renders
- THEN a visible footer credits the dataset source, notes that images are
  remote-only, and links to the upstream repository

### Requirement: Data Model, One Routine Per Day and Replace Rule

The schema SHALL provide `exercise_catalog`, `exercise_profile` (one per user),
`workouts`, `workout_items`, `workout_sessions` (the session table name avoids
the existing auth `sessions` table) and `set_logs`, all user-scoped and additive
via migrations `0025` and `0026`. Calendar dates SHALL be `America/Bogota`
`DATE` values. At most one non-template routine SHALL exist per user per date;
creating over an occupied date SHALL require `replace=true`, and replacing a
routine that already has a session SHALL be refused to preserve history.

#### Scenario: Occupied date requires replace

- GIVEN a routine already exists on a date
- WHEN a second routine is created for the same date without `replace=true`
- THEN the backend returns 409 Conflict and the existing routine is unchanged

#### Scenario: Replace with session is refused

- GIVEN the existing routine already has an open or finished session
- WHEN it is replaced with `replace=true`
- THEN the backend refuses the replacement and no history is destroyed

### Requirement: Explicit Completion, Immutable Snapshots and Unconfirmed Past

A routine MUST NEVER be marked done automatically (not by elapsed time and not
by agent initiative). Completion SHALL happen only through (a) the UI user
pressing «Sesión terminada» or completing a routine, recording
`completed_by="ui"`, or (b) MCP `workout_complete`/`session_finish` called only
when the user explicitly requests it, recording
`completed_by="agent_on_user_request"`; both record `completed_at`. One-tap
completion with no feedback fields SHALL work. Finishing without logged sets
SHALL create a session with `quick_complete=true` snapshotting the planned sets.
Completion SHALL persist an immutable snapshot of exercise name, primary and
secondary muscles, sets, reps, duration and weight so later catalog/workout
changes never alter history. `session_update` SHALL allow correcting mutable
session values without changing snapshot columns; sessions SHALL only be
deleted by an explicit delete action. Past routines still `planned` SHALL NOT
count as done, SHALL appear in `unconfirmed_past`, and SHALL require asking the
user. A skipped routine SHALL count in adherence but never in muscle history.

#### Scenario: UI completion attribution

- GIVEN today's routine
- WHEN the user presses the UI finish button
- THEN the routine becomes `done` with `completed_by="ui"` and `completed_at`
  set

#### Scenario: MCP completion attribution

- GIVEN the user explicitly asks in chat to mark a routine done
- WHEN the agent calls `workout_complete` or `session_finish`
- THEN the backend records `completed_by="agent_on_user_request"` and
  `completed_at`

#### Scenario: No implicit completion

- GIVEN a routine dated in the past that is still `planned`
- WHEN time passes or the agent reads context without a user instruction
- THEN the routine remains `planned`, appears in `unconfirmed_past`, and is
  never marked `done` or `skipped`

#### Scenario: Quick-complete session snapshots the plan

- GIVEN a routine with planned items and no logged sets
- WHEN the user finishes it in one tap or explicitly asks the agent to complete
  it
- THEN a session is created with `quick_complete=true` and set-log snapshots of
  the planned sets

#### Scenario: Routine edits/deletes do not erase history

- GIVEN a finished session
- WHEN its routine or catalog exercise is edited or deleted
- THEN the session and set-log snapshots remain readable with the historical
  names and muscles

#### Scenario: Skipped routine is excluded from muscle history

- GIVEN a routine marked skipped
- WHEN adherence, muscle volume/status and history are queried
- THEN the skip counts in adherence as planned-not-done and produces no set-log
  or muscle-history entry

### Requirement: Session Lifecycle Bound to a Routine

Sessions SHALL belong to a routine: `session_start` SHALL require a
`workout_id` and no ad-hoc session SHALL be creatable (S13/L2). A routine SHALL
admit at most one session; starting moves it to `in_progress`. Logging a set
(`session_log_set`) SHALL require an open session and an item of that routine
and SHALL be idempotent per `(session, workout_item, set_number)`. Finishing
SHALL close the session with real duration and mark the linked routine done
with the explicit completion attribution.

#### Scenario: Session start without routine is rejected

- GIVEN no `workout_id` (or a nonexistent/foreign routine)
- WHEN `session_start` / `POST /api/exercise/sessions` is called
- THEN the request is rejected and no session is created

#### Scenario: Set log is idempotent

- GIVEN an open session and a valid item
- WHEN the same item and set number are logged twice with different values
- THEN only one set-log row exists for that key, mutable values update, and the
  snapshot columns keep their first-logged exercise/muscle values

#### Scenario: Finished session is visible in history

- GIVEN a finished session
- WHEN `get_context`, `history_by_exercise` and `history_by_muscle` are queried
- THEN the session and its recorded set details appear in all applicable
  responses

#### Scenario: Session correction and explicit deletion

- GIVEN a finished session
- WHEN its feedback or mutable set values are corrected via the Historial edit
  modal / `session_update`
- THEN the corrected values are stored while snapshot columns remain unchanged
- AND the session is only removed by an explicit Historial delete /
  `session_delete`

### Requirement: Shared Metrics Definitions

The single metrics service SHALL implement all S5 metric groups using
`America/Bogota` rolling windows (`7d`/`30d`, plus the requested `Nd` range for
stats) and finished sessions only:

- **Adherence**: planned vs completed vs skipped routines (7 and 30 days),
  current streak and best streak; skipped routines stay in the denominator;
  rest days do not break streaks, skips and past unconfirmed planned routines
  do, and today's pending routine does not break the streak yet.
- **Volume**: sessions and minutes per week, total sets, muscle volume (7 and 30
  days) with primary+secondary set attribution, days since each muscle was last
  worked, and `last_done_by_exercise`.
- **Variety**: distinct exercises used in 14 and 30 days, most repeated
  exercises, and stale exercises (last use ≥ 14 days ago).
- **Progression per exercise**: last done, best set (weight, reps, duration
  ranking), trend (reps/duration/weight) and comparison with the previous
  session.
- **Effort and recovery**: average RPE and energy with trend, reported
  discomforts, and actual vs planned duration.
- **Balance**: distribution by muscle group and by movement pattern (catalog
  `force`: push/pull/static, with unknown fallback).
- **Hints**: short Spanish rule-based signals only, never actions; at minimum
  incomplete profile, muscle not worked ≥ 5 days, RPE average ≥ 8 over the last
  3 sessions, energy average ≤ 2 over the last 3 sessions, recent discomfort,
  and two complete weeks suggesting progression.

Quick-complete sessions count in volume/muscle/variety/progression and carry the
`quick_complete` flag; skipped routines never enter muscle/history metrics.

#### Scenario: Skipped counts in adherence but not muscle volume

- GIVEN one done routine, one skipped routine and one pending past routine
- WHEN 7-day adherence and muscle volume are computed
- THEN planned=3, completed=1, skipped=1, percent=round(1/3×100)=33, and the
  skipped routine contributes zero sets to any muscle

#### Scenario: Quick-complete counts with its flag

- GIVEN a finished quick-complete session with snapshotted planned sets
- WHEN volume, muscle status and progression are computed
- THEN its sets count like a detailed session and the session remains flagged
  `quick_complete=true`

#### Scenario: Progression compares the latest two sessions

- GIVEN two finished sessions for the same exercise with different best sets
- WHEN `stats_get` is called
- THEN progression returns the best set, trend direction, metric and deltas
  against the previous session

#### Scenario: Hints are signals only

- GIVEN a high-RPE or incomplete-profile history
- WHEN context or stats are read
- THEN hints include the corresponding Spanish signals and no automatic routine
  or session mutation is performed

### Requirement: MCP Tool Surface and Tool Quality

The MCP server SHALL expose all 34 Exercise tools with the S6 naming prefixes
and mappings to the backend endpoints: `get_context`, `get_profile`,
`update_profile`, `search_catalog`, `get_exercise`, `upsert_exercise`,
`delete_exercise`, `workout_create`, `workout_list`, `workout_get`,
`workout_update`, `workout_replace_items`, `workout_add_item`,
`workout_update_item`, `workout_remove_item`, `workout_reorder_items`,
`workout_set_status`, `workout_complete`, `workout_skip`, `workout_delete`,
`workout_duplicate`, `save_as_template`, `list_templates`,
`create_from_template`, `session_start`, `session_log_set`, `session_finish`,
`session_list`, `session_get`, `session_update`, `session_delete`,
`history_by_exercise`, `history_by_muscle` and `stats_get`. Tool descriptions and
schemas SHALL be LLM-oriented with examples, ranges and defaults. The server
SHALL validate inputs and enforce catalog existence/activity, reps-or-duration
requirements, reasonable ranges, and produce a warning when `estimated_minutes`
deviates more than 15% from `planned_minutes`; errors SHALL explain how to
correct the call. MCP `workout_create` SHALL default `source="agent"`; MCP
`workout_complete`/`session_finish` SHALL force
`completed_by="agent_on_user_request"`. `workout_set_status` SHALL only accept
`planned`/`in_progress`. `upsert_exercise` on dataset rows SHALL allow only
(and only for the instance owner; other authenticated users receive 403)
translations/activation; `delete_exercise` SHALL allow custom rows only.

#### Scenario: get_context carries planning signals

- GIVEN an authenticated user
- WHEN `get_context` is called
- THEN it returns profile + `profile_complete`, recent sessions with snapshot set
  logs, `last_done_by_exercise`, `muscle_status`, adherence, `unconfirmed_past`,
  planned routines, `user_notes`, `hints` and today's Bogota date

#### Scenario: Invalid routine creation explains the fix

- GIVEN a routine item with neither `reps` nor `duration_seconds`, or an
  inactive/missing exercise id
- WHEN `workout_create` is called
- THEN validation fails with an actionable error and nothing is persisted

#### Scenario: Duration warning is returned

- GIVEN `planned_minutes=20` and `estimated_minutes=24`
- WHEN a routine is created or updated
- THEN the response includes a `warnings[]` entry explaining the > 15% deviation

#### Scenario: Custom delete only

- GIVEN a dataset exercise and a user custom exercise
- WHEN `delete_exercise` is called on each
- THEN the dataset row is rejected with guidance to deactivate it instead, while
  the custom row is deleted and any routine item keeps a fallback name/history
  snapshot

### Requirement: Coach Guide Resource and Prompt

The 12 S7 coach rules SHALL be published verbatim in Spanish as both the MCP
resource `exercise://coach-guide` (name `exercise-coach-guide`, MIME
`text/markdown`) and the MCP prompt `exercise_coach` (single user text message
with the same guide), sourced from one module
(`mcp-dashboard/src/exercise-guide.ts`). The guide SHALL instruct the agent to:
call `get_context` first; ask for and save missing profile data when
`profile_complete=false`; ask about `unconfirmed_past` before planning; rotate
using `last_done_by_exercise`/`muscle_status`; avoid loading the same muscle
group hard on consecutive days; progress gradually and reduce intensity for high
RPE/low energy/discomfort; respect limitations; keep total duration (warmup +
work + rests + cooldown) within ±10% of requested minutes; include warmup and
cooldown; write brief rationale in `coach_notes`; mark sessions done only when
explicitly asked; and give no medical advice (pain → suggest rest or a
professional). `docs/exercise-coach.md` SHALL contain the same verbatim rules
plus operating instructions.

#### Scenario: Resource and prompt serve the same guide

- GIVEN an authenticated MCP session
- WHEN a client lists/reads `exercise://coach-guide` and gets prompt
  `exercise_coach`
- THEN both return the same 12 verbatim Spanish rules and the documentation file
  matches them

#### Scenario: Completion rule is enforced at the MCP edge

- GIVEN the published tool list
- WHEN `workout_complete` or `session_finish` is dispatched
- THEN the request body carries `completed_by="agent_on_user_request"` and the
  tool description forbids autonomous completion

### Requirement: Spanish UI Screens and Bogotá Dates

The UI SHALL expose an «Ejercicio» entry with Spanish screens: **Hoy**
(`/dashboard/ejercicio/`) with today's routine, start/finish/skip (one-tap and
optional feedback), session mode (current exercise image/instructions where
available, set toggle, previous/next, work/rest timer that never auto-completes)
and upcoming days; **Semana** (`/dashboard/ejercicio/semana/`) with upcoming
days, the previous week, a status filter (planned/in_progress/done/skipped),
routine detail fetched via `workout_get`, routine metadata editing, item
add/update/remove/reorder, a status control (`workout_set_status`, accepting
planned/in_progress and surfacing guidance for done/skipped), duplicate,
explicit delete, save-as-template and templates list/create-for-date;
**Historial** (`/dashboard/ejercicio/historial/`) with finished sessions,
server-fetched detail via `session_get`, edits, explicit delete and
exercise/muscle filters; **Biblioteca** (`/dashboard/ejercicio/biblioteca/`)
with catalog search/filters (including `include_inactive`), detail, custom
exercise create/edit/delete, dataset translations and activation, manual
routine creation and visible dataset credit; **Progreso**
(`/dashboard/ejercicio/progreso/`) with KPIs and charts for weekly minutes,
muscle volume, exercise progression, RPE/energy over time, effort and balance;
and **Perfil** (`/dashboard/ejercicio/perfil/`) with equipment, level, goals,
limitations and coach notes. Dates and times SHALL use `America/Bogota`;
"today" SHALL be computed in that zone. The UI SHALL display Coach/Manual
badges, `coach_notes`, unconfirmed-past «¿La hiciste?» with
Terminada/Omitida, and an empty state suggesting asking Hermes plus manual
creation. The optional S10 habit toggle is out of scope for this delivery.

#### Scenario: Today screen respects the completion rule

- GIVEN a planned routine for today
- WHEN the user opens Hoy
- THEN the routine is shown with its Coach/Manual badge, `coach_notes`, start,
  finish and skip actions, and no automatic completion occurs; tomorrow and
  day-after cards appear below when planned

#### Scenario: Loose session ends in one touch

- GIVEN the user starts a session and logs no sets
- WHEN they press «Sesión terminada»
- THEN the session closes as quick-complete and the routine becomes done with
  UI attribution, with RPE/energy/discomfort/notes optional (separate feedback
  modal or one-tap finish)

#### Scenario: Work/rest timer only clocks

- GIVEN an active session with a timed exercise
- WHEN the work/rest timer reaches zero
- THEN the timer stops and no set is marked and no session is finished
  automatically

#### Scenario: Bogotá date boundary

- GIVEN an instant that is a different calendar day in UTC than in Bogotá
- WHEN "today" and routine dates are computed
- THEN the UI and backend use the `America/Bogota` calendar day

#### Scenario: Semana manages routines and templates

- GIVEN an existing routine in Semana
- WHEN the user opens **Gestionar** and edits metadata/items, changes status
  between planned and in_progress, duplicates, deletes with confirmation, saves
  it as a template, or creates a dated routine from a listed template
- THEN the UI calls `workout_get`, `workout_update`, the item tools,
  `workout_set_status`, `workout_duplicate`, `workout_delete`,
  `save_as_template`, `list_templates` and `create_from_template` against the
  same backend endpoints as MCP, with the status filter calling `workout_list`
- AND backend rejections for done/skipped status or invalid transitions are
  surfaced instead of silently changing status

#### Scenario: Biblioteca manages custom exercises and translations

- GIVEN the Biblioteca screen
- WHEN the user creates or edits a custom exercise, edits dataset translations
  or active state, toggles the inactive filter, or deletes a custom exercise
  with confirmation
- THEN the UI calls the catalog POST/PATCH/DELETE endpoints (`upsert_exercise`,
  `delete_exercise`) and the catalog list with `include_inactive=true`
- AND dataset rows only allow translation/active edits by the instance owner (other users get 403) and never expose delete

#### Scenario: Historial fetches fresh session detail

- GIVEN a finished session in Historial
- WHEN the user opens **Ver detalle** or **Editar**
- THEN the UI fetches `GET /api/exercise/sessions/{id}` (`session_get`) before
  showing the detail modal or edit form
- AND the list remains sourced from `session_list` with exercise/muscle filters,
  with no date-range filter claimed in Historial

### Requirement: Documentation, Credits and Parity Matrix

Phase 5 SHALL deliver `docs/exercise-coach.md`, `docs/exercise-module.md`,
`docs/exercise-credits.md`, the UI↔MCP parity matrix (inside the module doc
and/or `docs/exercise-ui-mcp-matrix.md`), and this capability spec. The module
README SHALL document purpose, architecture, UI routes/screens, all 34 MCP
tools, coach resource/prompt, metrics definitions, data model, provenance and
credits, the import command, manual migration note, verification commands,
exclusions and known limits. The matrix SHALL list every existing UI
action/surface with its MCP tool and backend endpoint, AND every one of the 34
MCP tools with its backend endpoint and whether a UI surface exists, flagging
capability-equivalent mappings and remaining UI gaps honestly rather than
inventing actions.

#### Scenario: Matrix covers both directions

- GIVEN the parity matrix and the current UI/MCP surfaces
- WHEN the matrix is compared with the code
- THEN every existing non-navigation UI action has a backend endpoint and MCP
  tool, every one of the 34 MCP tools appears with its endpoint and UI status
  (Yes, capability-equivalent, or honest remaining gap), and remaining
  limitations are flagged honestly (for example the UI catalog limit fixed at
  100, Historial lacking a date-range filter, planned-value active-session set
  logging, and no template deletion in UI or MCP) rather than inventing actions

#### Scenario: Module README is self-contained

- GIVEN a reader of `docs/exercise-module.md`
- WHEN they follow its links
- THEN they find the coach rules, credits/license, provenance, parity matrix,
  import command, migration note and verification commands in the repository

### Requirement: Out of Scope and Non-Destructive Boundaries

The module SHALL NOT modify or delete data from other modules, use paid APIs or
scraping, copy or relicense dataset images, give medical advice, or auto-delete
finished sessions/routines. The optional S10 habit-completion toggle is deferred
(cross-module write) and ad-hoc sessions are excluded (S13/L2). Production
schema migrations remain a manual owner-authorized action; exercise migrations
are additive and must not be destructive.

#### Scenario: No cross-module writes

- GIVEN exercise profile/session/routine operations
- WHEN the data changes are inspected
- THEN only exercise tables (plus the user cascade on user deletion) are written
  and habits/other module data are untouched; the S10 habit toggle is absent

#### Scenario: No ad-hoc sessions

- GIVEN the session creation endpoint and MCP tool
- WHEN no routine is supplied
- THEN session creation is rejected and no orphan session exists

## Out of Scope

- Optional habit toggle (S10) — deferred due to cross-module write into habits.
- Ad-hoc sessions not linked to a routine (S13/L2).
- Copying or relicensing upstream exercise images; medical advice; automatic
  routine completion; automatic session deletion; paid APIs or scraping;
  production migration automation.
