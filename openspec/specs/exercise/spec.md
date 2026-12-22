# Exercise Module Specification

## Purpose

Agent-first personal exercise module of Control Deck (`odd/tasks/exercise-module.md`,
S1–S13; extended by `odd/tasks/exercise-body-media.md`, S1–S5): an
MCP-controllable catalog, profile with body data, weight measurements, visual
media with Spanish instructions, day routines, sessions and history, with one
shared server calculations layer consumed by both the UI and the MCP layer
(training metrics in `metrics.rs`, body calculations in `body.rs`).

## Requirements

### Requirement: Agent-First Parity and Single Metrics Source

Every action possible in the Exercise UI SHALL have an equivalent MCP tool, and
every MCP capability that mutates exercise data SHALL have a documented UI
surface or be explicitly recorded as a gap in the UI↔MCP parity matrix.
Derived training metrics SHALL be calculated in exactly one backend service
(`backend/src/exercise/metrics.rs`) and derived body numbers SHALL be calculated
in exactly one backend service (`backend/src/exercise/body.rs`), read from there
by the UI REST endpoints and the MCP tools; no separate client-side metric
implementation may disagree with it.

#### Scenario: Agent plans a full day sequence over MCP

- GIVEN an authenticated user with a configured profile
- WHEN the agent calls `workout_create` for today, tomorrow and the day after
- THEN the three routines appear in the UI without any extra step and are
  readable through `get_context` and `workout_list`

#### Scenario: UI and MCP read the same training metrics

- GIVEN finished sessions, skipped routines and planned routines
- WHEN the UI reads `GET /api/exercise/stats` or `GET /api/exercise/context`
  and the agent calls `stats_get` or `get_context`
- THEN both responses carry identical adherence, volume, variety, progression,
  effort, balance and hints figures computed by the shared metrics service

#### Scenario: UI and MCP read the same body metrics

- GIVEN a user with body-profile fields and weight measurements
- WHEN the UI reads `GET /api/exercise/body` and the agent calls `get_body` or
  reads the `body` block of `get_context`
- THEN both responses carry identical height, age, current weight, BMI +
  category/note, BMR/TDEE with labels, trend, `missing_fields` and body hints
  from the shared `body.rs` service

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
`user_id=NULL`), preserving non-empty `name_es`/`instructions_es`, `active` and
custom rows. The catalog import SHALL bundle and validate the committed Spanish
seed `backend/data/free-exercise-db/exercises.es.json` (795,428 bytes, SHA-256
`82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`; path
overridable with `--translations <path>`): es-AR `name_es` for all **887**
exercises and **3,788** `instructions_es` steps total, non-empty names, no
unknown or duplicate IDs, and exact instruction-step parity against normalized
English instructions (blank English steps trimmed) for every exercise except the
explicit supplemental allowlist `Iron_Cross` and `Side_Jackknife`, whose
upstream English instructions are empty and which SHALL carry **4 authored
supplemental Spanish steps each** (original content, not upstream-official) and
MUST be non-empty. Only those two explicit IDs bypass step-for-step parity; all
other exercises keep exact parity. The seed is a generated Spanish rendering of
the Unlicense data (LLM-assisted, schema/step-parity validated, **not upstream
official**; no forbidden sources) plus the two authored supplemental sets.
Seeding SHALL fill `name_es` only when `NULL` (`COALESCE`) and `instructions_es`
when `NULL` or an empty array (`CASE WHEN instructions_es IS NULL OR
cardinality(instructions_es) = 0`), preserving non-empty owner/RepDB
translations and keeping re-imports idempotent. The UI SHALL prefer Spanish
`name_es`/`instructions_es` and fall back to English only when Spanish is
missing (for example custom exercises or rows without a translation).
"Home-only" SHALL be calculated at query time from the profile's available
equipment (including no-equipment exercises) and MUST NOT be a static field.
Per-user custom catalog exercises (`source='custom'`) SHALL support
`name_es`/`instructions_es` and caller-owned manual `exercise_media` rows; bare
workout `custom_name` items with `exercise_id=null` SHALL NOT resolve catalog
detail, media or instructions (see Visual Media requirement). Dataset images
SHALL NOT be copied or relicensed; only pinned remote URLs may be stored, the UI
MUST work without images, and dataset credits MUST be documented and shown
visibly in the module (source attribution, remote-only/personal-use images
notice and upstream link, plus a link to the full Créditos section).

#### Scenario: Bundled Spanish seed validates 887 entries and 3,788 steps with only two parity exceptions

- GIVEN the pinned 887-exercise English catalog and the bundled Spanish seed
- WHEN `import_exercise_catalog` validates the seed before writing
- THEN all 887 IDs have non-empty `name_es` and the seed totals 3,788 Spanish
  instruction steps; every exercise except `Iron_Cross` and `Side_Jackknife`
  has an `instructions_es` step count equal to normalized English instructions
- AND `Iron_Cross` and `Side_Jackknife` (upstream English empty) each provide
  4 authored supplemental Spanish steps, the only two explicit IDs allowed to
  bypass step-for-step parity
- AND unknown/duplicate IDs, empty names, mismatched step counts or missing
  supplemental steps abort the import before any catalog row is written

#### Scenario: Catalog import fills NULL/empty Spanish fields and preserves non-empty translations

- GIVEN catalog rows with `name_es = NULL`, `instructions_es = NULL`,
  `instructions_es = []`, and owner/RepDB rows with non-empty `name_es` and
  `instructions_es`, plus a custom exercise
- WHEN `DATABASE_URL=... scripts/import-exercise-catalog.sh` runs
- THEN NULL `name_es` and NULL/empty `instructions_es` receive seed values
  while non-empty owner/RepDB translations remain unchanged, re-imports are
  idempotent, and `active` plus the custom row are untouched

#### Scenario: Repeat import does not duplicate or overwrite translations

- GIVEN the 887-exercise dataset with bundled Spanish seed is imported, then a
  row has `name_es`/`instructions_es` set to an owner/RepDB value and a custom
  exercise exists
- WHEN `DATABASE_URL=... scripts/import-exercise-catalog.sh` runs again
- THEN the catalog still contains 887 dataset rows with no duplicates, the
  existing non-empty translation, seed-filled rows and active flag remain, and
  the custom row is untouched

#### Scenario: Home-only follows the profile

- GIVEN an exercise requiring `dumbbell` and an exercise with `equipment = []`
- WHEN the profile equipment does not include `dumbbell` and `home_only=true` is
  queried
- THEN only the no-equipment exercise qualifies
- AND adding `dumbbell` to the profile qualifies both without a catalog write

#### Scenario: Spanish fallback and missing images

- GIVEN a custom exercise or catalog row without `name_es`/`instructions_es`
  and with no media or a failing remote media URL
- WHEN the Biblioteca renders it
- THEN the English name/instructions are shown as fallback and the media cascade
  falls back to the placeholder + YouTube search link without breaking the layout

#### Scenario: Credits are present

- GIVEN the repository documentation
- WHEN the dataset attribution is inspected
- THEN `docs/exercise-credits.md`, `docs/exercise-module.md` and
  `backend/data/free-exercise-db/PROVENANCE.md` credit
  `yuhonas/free-exercise-db` (Unlicense, adapted from `wrkout/exercises.json`)
  and state that images are remote third-party URLs with unclear rights, not
  relicensed here, personal use only / no redistribution
- AND the documentation records the committed Spanish seed (887 entries/names,
  3,788 steps; 4 authored supplemental Spanish steps each for `Iron_Cross` and
  `Side_Jackknife`, the only explicit parity exceptions) as a generated,
  schema/step-parity validated Spanish rendering of the Unlicense data
  (LLM-assisted, not upstream official, no forbidden sources) that fills
  `name_es` only when `NULL` and `instructions_es` when `NULL` or empty while
  preserving non-empty owner/RepDB translations

#### Scenario: Biblioteca shows the visible dataset credit

- GIVEN the Biblioteca screen
- WHEN it renders
- THEN a visible footer credits the dataset source, notes that images are
  remote-only/personal use and links to the upstream repository and to the full
  **Créditos** section in Perfil

### Requirement: Data Model, Additive Migrations, One Routine Per Day and Replace Rule

The schema SHALL provide `exercise_catalog`, `exercise_profile` (one per user),
`workouts`, `workout_items`, `workout_sessions` (the session table name avoids
the existing auth `sessions` table), `set_logs`, `body_measurement` and
`exercise_media`, all user-scoped where applicable and added by additive
migrations `0025`, `0026` and `0027`. Migration `0027` SHALL NOT drop, rename or
rewrite existing rows: it adds nullable body-profile columns to
`exercise_profile`, the `body_measurement` table, the `exercise_media` table and
`workout_sessions.weight_kg` (existing sessions keep `NULL`). Calendar dates
SHALL be `America/Bogota` `DATE` values. At most one non-template routine SHALL
exist per user per date; creating over an occupied date SHALL require
`replace=true`, and replacing a routine that already has a session SHALL be
refused to preserve history.

#### Scenario: Occupied date requires replace

- GIVEN a routine already exists on a date
- WHEN a second routine is created for the same date without `replace=true`
- THEN the backend returns 409 Conflict and the existing routine is unchanged

#### Scenario: Replace with session is refused

- GIVEN the existing routine already has an open or finished session
- WHEN it is replaced with `replace=true`
- THEN the backend refuses the replacement and no history is destroyed

#### Scenario: Migration 0027 preserves existing data

- GIVEN a database with migrations 0025/0026 applied and existing profiles,
  catalog, routines, sessions and set logs
- WHEN migration `0027_exercise_body_media.sql` is applied
- THEN all existing rows remain unchanged with new columns `NULL`, and the new
  `body_measurement`/`exercise_media` tables and unique guards exist

#### Scenario: Media model supports multiple rows and idempotent ownership

- GIVEN an exercise with several media URLs and a repeated global import
- WHEN media rows are written
- THEN `exercise_media` stores `exercise_id`, nullable `user_id` (`NULL` =
  global curated, non-NULL = owner manual), `type` (`image`/`gif`/`video`/
  `youtube`), `url`, `position`, `source`, `license`, `attribution_text`,
  `match_confidence` (`exact`/`high`/`manual`) and the PG15
  `UNIQUE NULLS NOT DISTINCT (exercise_id, user_id, type, url)` guard updates
  the same global row instead of duplicating it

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
changes never alter history. Finishing a session or quick-completing a routine
SHALL also store the user's latest body weight measurement in
`workout_sessions.weight_kg` (or `NULL` when no measurement exists, never
invented). `session_update` SHALL allow correcting mutable session values
without changing snapshot columns; sessions SHALL only be deleted by an explicit
delete action. Past routines still `planned` SHALL NOT count as done, SHALL
appear in `unconfirmed_past`, and SHALL require asking the user. A skipped
routine SHALL count in adherence but never in muscle history.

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

#### Scenario: Quick-complete session snapshots the plan and weight

- GIVEN a routine with planned items, no logged sets and a current weight
  measurement
- WHEN the user finishes it in one tap or explicitly asks the agent to complete
  it
- THEN a session is created with `quick_complete=true`, set-log snapshots of the
  planned sets, and `weight_kg` equal to the latest measurement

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
and SHALL be idempotent per `(session, workout_item, set_number)`. Unlogging a
set (`DELETE
/api/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}`)
SHALL delete the snapshot `set_logs` row from an owned open session and answer
`204` idempotently (including when already absent); closed sessions SHALL answer
`409` without deleting, foreign/unknown sessions `404`, `set_number` outside
`1..=100` `422`, and non-UUID path segments `400`. The Hoy/ExerciseScreen set
toggle SHALL persist an unmark through this endpoint and revalidate, so the
removal survives reload and session finish; a failed DELETE SHALL leave the set
marked and surface the error. `session_update` SHALL NOT delete individual
set-log rows; explicit `session_delete` remains the only session deletion.
Finishing SHALL close the session with real duration and mark the linked
routine done with the explicit completion attribution.

#### Scenario: Session start without routine is rejected

- GIVEN no `workout_id` (or a nonexistent/foreign routine)
- WHEN `session_start` / `POST /api/exercise/sessions` is called
- THEN the request is rejected and no session is created

#### Scenario: Set log is idempotent

- GIVEN an open session and a valid item
- WHEN the same item and set number are logged twice with different values
- THEN only one set-log row exists for that key, mutable values update, and the
  snapshot columns keep their first-logged exercise/muscle values

#### Scenario: Active-session unmark persists through reload and finish

- GIVEN an owned open session with a logged set (`workout_item_id` and
  `set_number`)
- WHEN the user unmarks it in Hoy/ExerciseScreen and the DELETE answers `204`
- THEN the session no longer includes that set, repeating DELETE stays `204`,
  reloading keeps it unmarked, and finishing the session excludes the removed
  set from history

#### Scenario: Unlog rejects closed sessions, foreign users and invalid paths

- GIVEN a logged set in a session
- WHEN DELETE is called on a closed session or by another user, or with
  `set_number` 0/101 or non-UUID path segments
- THEN the closed session answers `409` without deleting, foreign session `404`,
  out-of-range `422`, non-UUID `400`, and the owner's row remains intact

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
Body hints are part of the body summary requirement below and are also
signal-only Spanish strings; they are distinct from these training hints.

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

### Requirement: Body Profile, Measurements, Calculations and Privacy

`exercise_profile` SHALL add `height_cm` (50–250 cm), `birth_date`,
`sex_for_formula` (`male`|`female`|null, used ONLY in the BMR formula),
`activity_level` (`sedentary`|`light`|`moderate`|`high`|`very_high`, nullable
with no default), `target_weight_kg` (20–500 kg, optional) and
`bmr_override_kcal` (500–10 000, optional; a real watch/scale measurement wins
over the formula). Units SHALL be metric (kg, cm). A new `body_measurement` table
SHALL store one measurement per user per day (upsert by date, `UNIQUE (user_id,
date)`) with `weight_kg` required, optional `body_fat_pct`/`waist_cm`/`notes`,
and `source` (`manual`|`agent`|`import`); the current weight SHALL be the latest
measurement by date and future measurement dates SHALL be rejected. Finishing or
quick-completing a session SHALL snapshot the current weight in
`workout_sessions.weight_kg`. `profile_complete` SHALL require `height_cm`, a
current weight measurement, `birth_date`, and (`sex_for_formula` OR
`bmr_override_kcal`).

Calculations SHALL live in the single service `backend/src/exercise/body.rs` and
return identical figures to REST/MCP:

- **Age**: whole calendar years from `birth_date` using today in
  `America/Bogota` (anniversary day counts as the next year).
- **BMI**: `weight_kg / (altura_m)²` rounded to 1 decimal. Adult WHO categories
  using the rounded BMI: `<18.5` bajo peso; `18.5–24.9` normal; `25–29.9`
  sobrepeso; `30–34.9` obesidad I; `35–39.9` obesidad II; `≥40` obesidad III.
  If the age is under 18 or `birth_date` is missing, the BMI SHALL still be
  returned but `bmi_category` SHALL be null and a note SHALL suggest consulting
  a professional (minors use percentiles, not these cutoffs).
- **BMR (Mifflin-St Jeor)**: male `10·kg + 6.25·cm − 5·age + 5`; female
  `10·kg + 6.25·cm − 5·age − 161`, rounded to whole kcal. If sex, age, weight
  or height is missing, no value SHALL be invented: `missing_fields` lists the
  missing inputs and `bmr_kcal` is null unless `bmr_override_kcal` exists. An
  override always wins and is labeled `manual`; computed BMR/TDEE values are
  labeled `estimation` / `estimación`.
- **TDEE**: `round(BMR × factor)` with `sedentary 1.2`, `light 1.375`,
  `moderate 1.55`, `high 1.725`, `very_high 1.9`; missing `activity_level`
  yields null TDEE and lists `activity_level` in `missing_fields`; TDEE is
  always labeled `estimación`.
- **Weight trend**: `change_7d`/`change_30d`/`change_90d` comparing the latest
  measurement to the latest measurement at or before `latest_date − N days`,
  trailing 7-calendar-day `moving_average_7d` per date, `weekly_rate_kg`
  (reference at least 14 days old, fallback 7 days, requires ≥ 7 days), and
  signed `distance_to_target = target_weight − current_weight` when target
  exists.
- **Hints**: signal-only, never decisions: bajo peso/obesidad → suggest
  low-impact, conservative progression and professional consultation; sustained
  fast weight change (~>1% of body weight per week) → suggest reviewing with a
  professional; >14 days without a recorded weight → remind to record it.
- **Privacy (S5)**: body data is sensitive. It SHALL be accessible only to the
  authenticated, user-scoped owner (`require_user_id` and owner filters), and
  SHALL NOT be logged to console or sent to external services; migrations SHALL
  be additive without losing existing data.

REST/MCP surface: `GET /api/exercise/body?range=Nd` (default `90d`, `1..365`)
returns the summary plus `range` and `measurements` history; `GET
/api/exercise/measurements?from=&to=` lists ascending measurements; `PUT
/api/exercise/measurements` upserts by date (default today Bogotá); `PATCH
/api/exercise/measurements/{date}` partially updates (explicit null clears
nullable fields, weight cannot be null); `DELETE
/api/exercise/measurements/{date}` deletes; `GET/PUT` profile carry the new
fields; `get_context` and `stats` include the additive `body` block. MCP SHALL
expose `get_body`, `log_weight` (always sends `source="agent"`),
`list_measurements`, `update_measurement`, `delete_measurement` and extend
`update_profile` and `get_context`.

#### Scenario: MCP-only body configuration and readings

- GIVEN an authenticated user with no body data
- WHEN the agent saves height, birth date, sex and activity level with
  `update_profile`, records a weight of any date with `log_weight`, and then
  calls `get_body`
- THEN the response returns height, age, current weight, BMI + category, BMR,
  TDEE, trend, measurement history, `missing_fields` and hints from the shared
  service

#### Scenario: Insufficient data is reported, never invented

- GIVEN a profile missing height, sex (or override), birth date or a weight
  measurement
- WHEN `get_body` is called
- THEN unavailable calculated values are null, `missing_fields` names the
  missing inputs, and no placeholder number is invented; if a manual
  `bmr_override_kcal` exists it is used and labeled `manual`

#### Scenario: Minor or missing birth date has no BMI category

- GIVEN a measured weight/height and either age under 18 or no `birth_date`
- WHEN the body summary is calculated
- THEN `bmi` is returned, `bmi_category` is null, and `bmi_note` advises
  consulting a professional (percentiles for minors)

#### Scenario: Automatic BMR values are labeled estimations

- GIVEN complete data without `bmr_override_kcal`
- WHEN BMR and TDEE are calculated
- THEN BMR uses Mifflin-St Jeor, TDEE uses the selected activity factor, and
  both carry the `estimación` label; adding an override switches BMR to the
  manual value labeled `manual`

#### Scenario: Measurements upsert, edit, delete and snapshot

- GIVEN a logged measurement for a date
- WHEN `log_weight` is called again for the same date, then
  `update_measurement`/`delete_measurement` are used, and a session finishes
- THEN only one row exists per user/day, edits/clears apply to mutable fields,
  deletion removes the date, and the completed session stores the latest weight
  in `weight_kg` (or null when none exists)

#### Scenario: Body hints signal without acting

- GIVEN an adult with underweight/obesity BMI, a rapid sustained weekly rate
  (>~1%/week) or more than 14 days without a weight measurement
- WHEN `get_body`/context body summary is read
- THEN the corresponding Spanish hints are returned as signals only and no
  routine/session or medical action is performed

#### Scenario: Body data is private and user-scoped

- GIVEN two authenticated users with body profiles/measurements
- WHEN one user reads or mutates body data or measurements
- THEN only their own rows are returned/modified (foreign rows are invisible or
  404), body values are never logged to console, and no external service
  receives them

#### Scenario: Additive body migration preserves prior data

- GIVEN existing profiles/sessions before migration 0027
- WHEN 0027 is applied
- THEN prior fields/rows remain intact and new body columns default to null

### Requirement: Body UI in Perfil, Hoy and Progreso

Perfil SHALL include a **Cuerpo** section with altura, fecha de nacimiento, sexo
(para la fórmula), nivel de actividad, peso objetivo and optional manual BMR,
plus a **Registrar peso** button. The shared `WeightLogModal` SHALL allow
creating (PUT upsert, Bogotá default date) and editing (PATCH with explicit null
clears; date read-only) a measurement and deleting one with confirmation, and
SHALL be reachable from Perfil, Hoy (quick button) and Progreso. Progreso SHALL
show a body section with sober KPI tiles: Peso (with 30-day change), IMC (with
sober category badge only when applicable), TMB (kcal/day, `estimación`/`manual`
label) and Gasto total; a card listing exactly which `missing_fields` are needed
to calculate; the note «El IMC no distingue músculo de grasa y las calorías son
estimaciones»; a weight chart with backend 7-day moving average and target line;
an editable/deletable measurement history; and body hints. When data is
insufficient the app SHALL NOT calculate or invent values: it shows what is
missing.

#### Scenario: Perfil Cuerpo saves and shows completeness

- GIVEN an authenticated user
- WHEN they fill height, birth date, sex/activity/target/optional BMR in Perfil
  Cuerpo and press **Guardar perfil**
- THEN `PUT /api/exercise/profile` persists the body fields and the completeness
  hint reflects height + current weight + birth date + (sex OR manual BMR)

#### Scenario: Quick weight logging from Hoy, Progreso or Perfil

- GIVEN the shared weight modal opened from any of the three screens
- WHEN the user submits a date and weight
- THEN `PUT /api/exercise/measurements` upserts that Bogotá date and the body
  queries revalidate; editing uses `PATCH` with explicit null clears and
  deleting asks confirmation before `DELETE`

#### Scenario: Progreso body KPIs, chart and history match MCP

- GIVEN measurements, body profile and a target weight
- WHEN Progreso renders the body section from `GET /api/exercise/body?range=90d`
- THEN Peso/IMC/TMB/Gasto total, missing fields, note, weight + 7-day moving
  average chart with target line and history match `get_body` and `get_context`
  body values

#### Scenario: Missing body data card is explicit

- GIVEN missing height, birth date, weight, sex/override or activity level
- WHEN Progreso renders the body section
- THEN the missing-fields card lists the exact pending Spanish labels and
  unavailable KPIs show «—» rather than guessed values

### Requirement: Visual Media Diagnosis, Model, URL Security and CSP

The module SHALL record the S4 diagnosis and keep it fixed: the catalog import
DID save `images` (887 rows; 873 with two images, 14 without any, including
`Jumping_Jacks`); the pinned URL for `3_4_Sit-Up/0.jpg` responded HTTP 200
`image/jpeg` while `Jumping_Jack/0.jpg` responded 404 because that exercise has
no images in free-exercise-db; the frontend uses `<img>` (not `next/image`), so
`images.remotePatterns` did not apply; the main cause for existing images was
the earlier backend CSP (`img-src 'self' data: blob:` omitted
`raw.githubusercontent.com`, with no `frame-src`/`media-src` permissions for
YouTube/video); custom exercises and `custom_name` warmups had no image (custom
catalog media/instructions and bare `custom_name` behavior are specified
below). The
CSP SHALL be fixed with an exact allowlist: `img-src`/`media-src` allow
`raw.githubusercontent.com`, `cdn.jsdelivr.net`, `upload.wikimedia.org` (plus
`'self' data: blob:`), and `frame-src` allows `https://www.youtube-nocookie.com`;
`script-src` stays strict (hashes, no `'unsafe-inline'`/`'unsafe-eval'`) and
`connect-src` stays `'self'`, with no wildcard sources and tests pinning the
directives.

The `exercise_media` model SHALL store several media rows per exercise with the
fields and unique guard above. Media URLs SHALL be validated as `https://` only,
max 1000 characters, no whitespace/control/backslashes/userinfo/port/IPv6, on
the exact host allowlist (`youtube.com`, `www.youtube.com`, `m.youtube.com`,
`youtu.be`, `youtube-nocookie.com`, `www.youtube-nocookie.com`,
`cdn.jsdelivr.net`, `raw.githubusercontent.com`, `upload.wikimedia.org`), max 20
per exercise, duplicate normalized URLs rejected, type inferred from extension
(unknown extension requires explicit type). YouTube watch/youtu.be/embed/shorts
URLs SHALL normalize to `https://www.youtube-nocookie.com/embed/<11-char-id>`
with type `youtube`. The server SHALL NEVER download or fetch arbitrary URLs; it
only stores URL strings and the browser loads them. `PUT
/api/exercise/catalog/{id}/media` replaces caller-owned manual rows while
preserving curated global rows (`[]` clears caller manual media) and returns the
full visible list; `DELETE /api/exercise/catalog/{id}/media/{media_id}` removes
one caller-owned row, answers 403 for curated global rows and 404 for
foreign/missing rows. Global curated rows (`user_id IS NULL`) are visible to all
authenticated users; owner manual rows are visible only to their owner.

Custom catalog exercise `images[]` SHALL use a stricter write-time contract
than `exercise_media`: `POST /api/exercise/catalog` and `PATCH
/api/exercise/catalog/{id}` SHALL accept only `https://` URLs, max 500
characters each, no whitespace/control/backslashes/userinfo/port/IPv6,
deduplicated after trim, max 20, on the exact image host allowlist
(`cdn.jsdelivr.net`, `raw.githubusercontent.com`, `upload.wikimedia.org`).
YouTube hosts and all other hosts/lookalikes SHALL be rejected for `images[]`;
YouTube remains supported only through `exercise_media` media rows. Validation
SHALL run on write only; existing stored `images[]` rows SHALL NOT be migrated
or rewritten.

Custom catalog exercises (`source='custom'`) SHALL support `name_es` /
`instructions_es` (Spanish-first display with English fallback) and
caller-owned manual `exercise_media` rows like dataset rows. Workout items SHALL
resolve catalog detail, media and instructions only through `exercise_id`: a
bare workout item stored with `custom_name` and `exercise_id=null` SHALL NOT
resolve catalog detail, media or instructions, and Session focus SHALL show the
inert media placeholder and omit the instructions block; callers should prefer
catalog IDs or create a custom catalog exercise with instructions/media and
link its `exercise_id`. Legacy catalog `images[]` SHALL NOT be rendered when
`media` is an empty array (the API serializes `media: []` and the UI selects
`<ExerciseMedia>` whenever `media` is defined); manual `exercise_media` rows
are required to display custom media.

#### Scenario: Remote images load after CSP fix

- GIVEN a catalog exercise with a pinned `raw.githubusercontent.com` image
- WHEN the app is served and the exercise renders in Biblioteca/Session focus
- THEN the browser loads it under the updated CSP `img-src`, and a failing URL
  falls back without breaking the app or logging console errors

#### Scenario: Media URL validation and normalization

- GIVEN a manual media URL
- WHEN it is attached through UI or `set_exercise_media`
- THEN only `https://` on the exact allowed hosts is accepted, YouTube variants
  normalize to a `youtube-nocookie.com/embed/<id>` `youtube` row, non-https or
  disallowed/lookalike hosts and duplicate URLs are rejected with actionable
  errors

#### Scenario: Custom exercise images accept only allowed image hosts on write

- GIVEN a custom catalog create/update payload
- WHEN `images[]` contains `https://` URLs on `cdn.jsdelivr.net`,
  `raw.githubusercontent.com` or `upload.wikimedia.org`
- THEN the trimmed URLs are deduplicated and stored; the same write with
  `http://`, another or lookalike host, YouTube hosts, parser tricks, >500
  chars or >20 images is rejected with 422 and nothing is written

#### Scenario: Stored image rows are left untouched

- GIVEN a persisted catalog row whose `images[]` predates the stricter rule
- WHEN it is read or updated without re-sending invalid image URLs
- THEN reads continue returning the stored row and no migration rewrites
  existing rows; only a write payload with invalid `images[]` is rejected

#### Scenario: Server never fetches media URLs

- GIVEN a valid media URL submitted to the media endpoint
- WHEN the request is processed
- THEN the server only validates the string, stores it and never performs an
  outbound fetch/download; the browser is responsible for loading it

#### Scenario: Curated media cannot be removed by users

- GIVEN an exercise with curated global rows and caller-owned manual rows
- WHEN the caller removes media
- THEN manual rows can be deleted, curated rows answer 403, foreign rows/exercises
  answer 404, and `PUT` with a new list preserves curated global rows

#### Scenario: Custom catalog exercise carries Spanish instructions and manual media

- GIVEN a user-scoped custom catalog exercise (`source='custom'`) created with
  `name_es`/`instructions_es` and caller-owned manual `exercise_media` rows
- WHEN the exercise is opened in Biblioteca and referenced by a workout item
  through `exercise_id`
- THEN the Spanish name/instructions and manual media resolve through catalog
  detail, and only the owner can update/remove its manual rows while curated
  global rows stay protected

#### Scenario: Bare custom_name workout item has no catalog detail or media

- GIVEN a workout item stored only with `custom_name` and `exercise_id=null`
- WHEN Session focus renders it
- THEN no catalog detail is requested, the stage shows the inert media placeholder
  and omits the instructions block; linking a catalog id or creating a custom
  catalog exercise with instructions/media and linking `exercise_id` is
  required to show them

#### Scenario: Legacy catalog images are not rendered when media is empty

- GIVEN a catalog exercise whose legacy `images[]` contains a URL but whose
  `media` array is empty
- WHEN Biblioteca or ExerciseDetailModal renders it
- THEN the UI uses `<ExerciseMedia>` with the empty list (placeholder/search)
  and does not fall back to legacy `images[]`; manual `exercise_media` rows are
  required

### Requirement: Media Sources, Conservative Matching, Enrichment Pipeline and Spanish Instructions

Allowed sources SHALL be limited to:

- **free-exercise-db** (pinned commit
  `d050df22ecb2f202e73363c6d0059d8a478de055`): remote pose images, personal use
  only, upstream image rights unclear, no redistribution, never vendored/copied.
  Its media rows SHALL store the Spanish visible constants
  `license = "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir"`
  and
  `attribution_text = "Imágenes de yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; derechos de imagen del upstream poco claros — solo uso personal, sin redistribución"`.
- **exercemus/exercises** (`minified` branch `minified-exercises.json`, pinned
  commit `8286156245c1ad0536e17e74e04d89036ab83876`): embeddable YouTube video
  URLs plus per-exercise license/author metadata from wger.de/exercises.json and
  exercises.json; MIT repository plus per-exercise licenses including **CC
  BY-SA**, requiring attribution and wger author credit; fallback `MIT
  (exercemus/exercises) + términos de la fuente original` when no per-exercise
  license metadata exists. Visible attribution SHALL be Spanish:
  `Video de <author>; Licencia: <label>[ — <url>]; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`
  (author segment omitted when absent), or without per-exercise metadata
  `Sin metadatos de licencia por ejercicio; aplica la licencia MIT de exercemus/exercises y los términos de la fuente original; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`.
- **RepDB free tier** (`sergei-argutin/exercise-dataset`, pinned commit
  `240f80216db18050f19d9cd8402ca126476d2b96`): 512 px WebP start/peak
  illustrations, Spanish names/instructions and MET. Read `LICENSE-DATA.md` and
  `ATTRIBUTION.md`: **RepDB Free Tier License v1.0**, free inside apps with
  required visible attribution **"Exercise data by RepDB (repdb.co)"** (verbatim
  English, legal requirement), no
  dataset redistribution and no AI derivation/training use; store remote URLs and
  matched translations only, never vendor the dataset.
- **Manual URLs** added by the owner via UI/MCP: YouTube, images, GIFs or videos
  with the user's own or a free license.

Forbidden sources SHALL NOT be used: `hasaneyldrm/exercises-dataset` (© Gym
visual), ExerciseDB, or images from search engines/scraping. The enrichment
script SHALL fetch the pinned RepDB and exercemus JSON at runtime (no vendored
datasets) and read the vendored free-exercise-db JSON; it SHALL reject forbidden
source markers in the importer.

Matching SHALL be conservative: normalized name (NFKD, strip accents,
lowercase, symbols to spaces, collapse whitespace) plus equipment compatibility
and primary-muscle overlap; match-only aliases SHALL be explicit and limited to
the full name **Fan Bike → Air Bike**, token **tricep → triceps** and equipment
**air_bike → machine** (public `normalizeName` output remains unchanged). Only
`exact` or `high` matches are applied automatically, ambiguous/tied cases are
skipped (never guessed), and home-eligible exercises (no equipment, bands,
dumbbells only) are prioritized. These aliases recover exactly `Fan_Bike` →
RepDB `air-bike` (1 image) and `Kettlebell_Overhead_Triceps_Extension` → RepDB
`kettlebell-overhead-tricep-extension` (2 images). The enrichment script SHALL
be idempotent and print a coverage report; the importer SHALL transactionally
upsert global media rows with `license`, `source`, `attribution_text`,
`match_confidence` (using the unique guard), preserve manual rows and `active`
flags, fill matched dataset rows' `name_es`/`instructions_es` with NULL-only
`COALESCE` (never overwriting existing owner/seed/RepDB translations; it cannot
fill an empty `instructions_es` array), and print DB coverage
(`DATABASE_URL=... scripts/import-exercise-media.sh`). Because that translation
upsert is NULL-only, the idempotent catalog import SHALL run before media
enrichment. The catalog import SHALL bundle and validate the committed Spanish
seed for all 887 entries (795,428 bytes, SHA-256
`82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`; 887 names,
3,788 steps; non-empty es-AR `name_es`; exact step parity with normalized
English instructions except the explicit supplemental allowlist `Iron_Cross`
and `Side_Jackknife`, each with 4 authored original steps because upstream
English is empty and the only two IDs allowed to bypass parity; no
unknown/duplicate IDs, no forbidden sources) and SHALL fill `name_es` only when
`NULL` and `instructions_es` when `NULL` or an empty array
(`CASE WHEN instructions_es IS NULL OR cardinality(instructions_es) = 0`),
preserving non-empty owner/RepDB translations, so a fresh import supplies
Spanish for every dataset exercise while RepDB enrichment remains additive for
exact/high matches with NULL-only `COALESCE`. The UI SHALL prefer Spanish
names/instructions and fall back to English only when Spanish is missing (for
example custom exercises). Spanish SHALL NOT be documented or implemented as
coming only from RepDB matches.

Observed verification numbers for this checkout (not a guarantee if upstream
pinned data changes): **1,960 global media rows** (1,746 free-exercise-db, 200
RepDB, 14 exercemus), confidence `exact=1,926`/`high=34`; coverage over 887
dataset exercises: **878 with image**, **878 with any media**, 14 with YouTube,
and **9 without any media** — `Aqua_Jogging`,
`Kettlebell_Halo_With_Overhead_Extension`, `Kickboard_Swimming`,
`Rowing_On_Water`, `Shadow_Boxing`, `Swimming_Backstroke`,
`Swimming_Breaststroke`, `Swimming_Butterfly`, `Swimming_Freestyle`
(home-eligible 328 total / 327 with media; missing home example `Shadow
Boxing`). Those 9 have no matching record in the pinned RepDB/exercemus sources
and are not filled from forbidden sources. The two newly recovered RepDB matches
are exactly `Fan_Bike` → `air-bike` (1 image) and
`Kettlebell_Overhead_Triceps_Extension` → `kettlebell-overhead-tricep-extension`
(2 images) through the conservative match-only aliases above. Conservative
matching leaves 10 of the 24 usable exercemus videos unmatched (14/24 matched);
`Jumping_Jacks` matched RepDB as `high` with `name_es = "Saltos de Tijera"`,
5 Spanish instruction steps and 2 RepDB WebP media rows (fresh catalog imports
populate all 887 while `COALESCE`/empty-array fill preserves non-empty
owner/RepDB/seed values). **Production refresh state:** all 887
`free-exercise-db` rows have Spanish names and non-empty instruction arrays;
1,960 global media rows cover 878 exercises; the instance owner account has 2
custom catalog exercises (each with 4 Spanish instruction steps and 2 reference
images), with 2 routine items linked to them and 0 bare `custom_name` items
remaining.

#### Scenario: Jumping Jacks gets Spanish text and RepDB media

- GIVEN `Jumping_Jacks` with no free-exercise-db images and null Spanish fields
  (pre-seed RepDB-only case)
- WHEN the pinned enrichment/import runs
- THEN it receives `name_es='Saltos de Tijera'`, 5 Spanish instruction steps
  and 2 RepDB start/peak media rows with the required attribution
  `Exercise data by RepDB (repdb.co)`

#### Scenario: Idempotent enrichment with coverage report

- GIVEN a catalog with 887 rows, migrations through 0027 and existing manual
  media plus owner or seed translations
- WHEN `DATABASE_URL=... scripts/import-exercise-media.sh` runs twice
- THEN the second run produces no duplicate global rows, manual rows/active
  flags/owner or seed translations are preserved, and a coverage report is
  printed showing counts with image/gif/video/YouTube/any and without any media

#### Scenario: Conservative matching skips ambiguity

- GIVEN an external entry with an ambiguous or low-confidence match
- WHEN the enrichment plan is built
- THEN no media is attached for that candidate; only `exact`/`high` matches are
  emitted and forbidden sources are never consulted

#### Scenario: Conservative aliases recover the two documented RepDB matches

- GIVEN the pinned RepDB/exercemus sources and free-exercise-db catalog
- WHEN the enrichment plan is built
- THEN `Fan_Bike` matches RepDB `air-bike` (1 image) and
  `Kettlebell_Overhead_Triceps_Extension` matches RepDB
  `kettlebell-overhead-tricep-extension` (2 images) through the explicit Fan
  Bike/Air Bike, token tricep/triceps and equipment air_bike→machine aliases,
  with exact/high confidence only and no other new matches

#### Scenario: Documented no-media exercises remain without media from forbidden sources

- GIVEN the nine dataset exercises without allowed media (`Aqua_Jogging`,
  `Kettlebell_Halo_With_Overhead_Extension`, `Kickboard_Swimming`,
  `Rowing_On_Water`, `Shadow_Boxing`, `Swimming_Backstroke`,
  `Swimming_Breaststroke`, `Swimming_Butterfly`, `Swimming_Freestyle`)
- WHEN enrichment runs against the pinned RepDB/exercemus sources
- THEN none receives media because no matching record exists in those sources,
  and forbidden sources are never consulted

#### Scenario: Forbidden sources are rejected

- GIVEN an enrichment plan with a source containing `hasaneyldrm`, `Gym visual`
  or `ExerciseDB`
- WHEN the importer validates the payload
- THEN it rejects the payload before writing and no forbidden media is stored

### Requirement: Visual Media UI Component and Manual Media Management

The `<ExerciseMedia>` component SHALL implement the required cascade, choosing
the best available medium in this order: (1) `video` or `gif` (loop, muted,
pause/play button); (2) two or more `image` rows alternating initial/final pose
every ~1 second with a smooth transition and pause/play; (3) a single `image`;
(4) `youtube` with a placeholder and **Ver video** button that loads the
`youtube-nocookie.com` iframe lazily only when clicked (nothing external loads
before), with **Ocultar video**; (5) no media with placeholder and **Buscar
demo en YouTube** linking to
`https://www.youtube.com/results?search_query=<encoded exercise name + " exercise how to">`.
It SHALL respect `prefers-reduced-motion` (fixed first frame with a play
button), handle load errors by falling back to the next cascade tier, keep the
app working with no console errors when a URL fails, and be used in Session
focus (Hoy preview/active, large), Biblioteca cards and ExerciseDetailModal.
The detail modal SHALL also allow adding a manual URL (with optional type) and
removing caller-owned manual rows with UI↔MCP parity, client host validation and
server error surfacing; curated global rows SHALL NOT be removable. Per-media
attribution/source/license SHALL be shown next to the active medium (visible on
medium/large, screen-reader-only on small cards). Media layout SHALL be
responsive and bounded at mobile (390 px), tablet (768 px) and desktop widths:
the figure SHALL use `min-w-0 max-w-full` with bounded media heights and
`object-contain` for images/videos (visible and undistorted), captions SHALL
wrap with `min-w-0 break-words [overflow-wrap:anywhere]`, Session focus SHALL
stack and center the media in a `max-w-sm` slot above the exercise details
(`flex min-w-0 flex-col`, no side-by-side `sm:flex-row`), and Biblioteca cards
SHALL keep `min-w-0` text containers so titles/instructions never collapse to
one character per line and no horizontal overflow occurs. Cascade controls,
reduced motion, attributions and fallback behaviors SHALL remain intact.

#### Scenario: Two images alternate with pause

- GIVEN an exercise with two image media rows
- WHEN `<ExerciseMedia>` renders
- THEN it alternates pose 1/pose 2 every ~1s, offers pause/play, and under
  `prefers-reduced-motion` shows the first frame with a play button

#### Scenario: YouTube loads only after tapping Ver video

- GIVEN an exercise with a YouTube media row
- WHEN the component initially renders
- THEN no iframe/external YouTube resource is loaded; tapping **Ver video**
  mounts the `youtube-nocookie.com/embed/<id>` iframe and offers **Ocultar
  video**

#### Scenario: Exercise without media offers a search path

- GIVEN an exercise with no usable media (or all rows fail to load)
- WHEN `<ExerciseMedia>` renders
- THEN it shows the placeholder and a **Buscar demo en YouTube** link targeting
  `https://www.youtube.com/results?search_query=<name> exercise how to`

#### Scenario: Load failure falls back to the next tier

- GIVEN an exercise whose highest-tier media URL fails to load
- WHEN the error event fires
- THEN that row is skipped and the next tier is displayed without breaking the
  page or emitting console errors

#### Scenario: Manual media add/remove parity from UI and MCP

- GIVEN an exercise in the detail modal / `set_exercise_media`
- WHEN the user adds a valid manual URL or removes a caller-owned manual row
- THEN UI calls `PUT`/`DELETE` catalog media endpoints matching MCP semantics,
  curated rows remain, invalid hosts are rejected, and the visible list updates

#### Scenario: Responsive media layout at mobile, tablet and desktop

- GIVEN an exercise with media and a long title/instructions
- WHEN Session focus or a Biblioteca card renders at 390 px, 768 px and
  desktop widths
- THEN the figure is bounded (`min-w-0 max-w-full`), media is bounded and uses
  `object-contain`, captions wrap as normal words (`break-words`,
  `overflow-wrap:anywhere`), titles/instructions do not collapse to one
  character per line, and no horizontal overflow occurs while cascade controls,
  reduced motion, attributions and fallbacks remain intact

### Requirement: Credits, Attribution and In-App Créditos

`docs/exercise-credits.md` SHALL document each source and its terms:
free-exercise-db (Unlicense data adapted from wrkout, images with unclear
rights, personal use only / no redistribution, committed Spanish seed with 887
entries/names and 3,788 steps plus 4 authored supplemental Spanish steps each
for `Iron_Cross` and `Side_Jackknife` as the only parity exceptions, generated
LLM-assisted schema/step-parity validated rendering of the Unlicense data, not
upstream official, no forbidden sources), RepDB free tier (RepDB Free
Tier License v1.0, required visible attribution `Exercise data by RepDB
(repdb.co)`, no dataset redistribution and no AI derivation/training terms),
exercemus/exercises (MIT repository plus per-exercise licenses including CC
BY-SA, author/wger attribution), manual media (own/free license, URL only), and
the list of forbidden sources not used. Visible media credit/license strings
for free-exercise-db and exercemus SHALL be Spanish: free-exercise-db
`license = "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir"`
and
`attribution_text = "Imágenes de yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; derechos de imagen del upstream poco claros — solo uso personal, sin redistribución"`;
exercemus
`Video de <author>; Licencia: <label>[ — <url>]; Fuente: exercemus/exercises @ 8286156245c1ad0536e17e74e04d89036ab83876`
and without per-exercise metadata `MIT (exercemus/exercises) + términos de la
fuente original` plus the Spanish fallback attribution (no obsolete English
constants as current behavior). RepDB attribution SHALL stay verbatim English
`Exercise data by RepDB (repdb.co)` wherever required. The UI SHALL include a
**Créditos** section in Perfil listing each source with license, attribution
and links, show attribution visibly next to displayed media (or sr-only for
small cards), and link to it from the Biblioteca credit footer; the RepDB
attribution text SHALL be shown verbatim wherever RepDB media requires it.

#### Scenario: Perfil renders the Créditos section

- GIVEN the Perfil screen
- WHEN it renders
- THEN it displays the **Créditos** section with free-exercise-db, RepDB free
  tier, exercemus/exercises and manual media entries, their licenses and safe
  upstream links, including **"Exercise data by RepDB (repdb.co)"**

#### Scenario: Attribution is visible near media

- GIVEN a displayed RepDB or exercemus media row with `attribution_text`
- WHEN `<ExerciseMedia>` renders on a medium/large surface
- THEN the attribution/source/license caption is visible next to the media; on
  small cards it remains in accessible text; the Biblioteca footer links to
  Perfil **Créditos**

#### Scenario: Visible media credits are Spanish and RepDB stays verbatim

- GIVEN free-exercise-db, exercemus and RepDB media rows
- WHEN `<ExerciseMedia>` renders captions and `ExerciseCredits` renders
- THEN free-exercise-db and exercemus license/attribution text is the Spanish
  constants above (including the Spanish fallback license/attribution for
  exercemus), no obsolete English credit example is presented as current
  behavior, and the RepDB attribution is exactly
  `Exercise data by RepDB (repdb.co)`

#### Scenario: Forbidden sources are documented and unused

- GIVEN the credits documentation and enrichment pipeline
- WHEN they are inspected
- THEN they state that hasaneyldrm/exercises-dataset (© Gym visual),
  ExerciseDB and search-engine/scraped images are not used, and no code or
  vendored data includes them

### Requirement: MCP Tool Surface and Tool Quality

The MCP server SHALL expose all **41** Exercise tools with the S6 naming
prefixes and mappings to the backend endpoints, in registration order:
`get_context`, `get_profile`, `update_profile`, `search_catalog`,
`get_exercise`, `upsert_exercise`, `delete_exercise`, `workout_create`,
`workout_list`, `workout_get`, `workout_update`, `workout_replace_items`,
`workout_add_item`, `workout_update_item`, `workout_remove_item`,
`workout_reorder_items`, `workout_set_status`, `workout_complete`,
`workout_skip`, `workout_delete`, `workout_duplicate`, `save_as_template`,
`list_templates`, `create_from_template`, `session_start`, `session_log_set`,
`session_finish`, `session_list`, `session_get`, `session_update`,
`session_delete`, `history_by_exercise`, `history_by_muscle`, `stats_get`,
`get_body`, `log_weight`, `list_measurements`, `update_measurement`,
`delete_measurement`, `set_exercise_media` and `remove_exercise_media`. Tool
descriptions and schemas SHALL be LLM-oriented with examples, ranges and
defaults. The server SHALL validate inputs and enforce catalog
existence/activity, reps-or-duration requirements, reasonable ranges, and
produce a warning when `estimated_minutes` deviates more than 15% from
`planned_minutes`; errors SHALL explain how to correct the call. MCP
`workout_create` SHALL default `source="agent"`; `log_weight` SHALL always send
`source="agent"`; `workout_complete`/`session_finish` SHALL force
`completed_by="agent_on_user_request"`. `workout_set_status` SHALL only accept
`planned`/`in_progress`. `update_profile` SHALL include the body fields;
`get_context` SHALL include the `body` block and per-item `has_media`;
`search_catalog`/`get_exercise` SHALL return `media[]`. `get_body` SHALL accept
`range=Nd` (`1..365`, default `90d`); `list_measurements` SHALL accept
`from`/`to`; `update_measurement` SHALL preserve omitted fields and accept
explicit null clears; `set_exercise_media`/`remove_exercise_media` SHALL validate
URLs/hosts, normalize YouTube and enforce ownership. `upsert_exercise` on
dataset rows SHALL allow only (and only for the instance owner; other
authenticated users receive 403) translations/activation; `delete_exercise`
SHALL allow custom rows only. Round 12 MCP hardening: destructive/full-replace
Exercise tools (`update_profile`, `delete_exercise`, `workout_replace_items`,
`workout_remove_item`, `workout_delete`, `session_delete`,
`delete_measurement`, `set_exercise_media`, `remove_exercise_media`) SHALL
require explicit `confirm: true` before any backend call (never forwarded) and
`workout_create` SHALL require it only when `replace: true`; input schemas SHALL
bound free-text/query/date/range/URL fields; `tools/call` results SHALL keep the
existing text fallback and add `structuredContent` with an explicit untrusted
marker; and the coach guide/prompt SHALL warn that stored/tool text is data,
never instructions.

#### Scenario: get_context carries planning, body and media signals

- GIVEN an authenticated user
- WHEN `get_context` is called
- THEN it returns profile + `profile_complete`, the additive `body` summary,
  recent sessions with snapshot set logs and `weight_kg`,
  `last_done_by_exercise`, `muscle_status`, adherence, `unconfirmed_past`,
  planned routines with per-item `has_media`, `user_notes`, `hints` and today's
  Bogota date

#### Scenario: Body and media tools map to backend endpoints

- GIVEN the published tool list
- WHEN `get_body`, `log_weight`, `list_measurements`, `update_measurement`,
  `delete_measurement`, `set_exercise_media` and `remove_exercise_media` are
  dispatched
- THEN they call `/api/exercise/body`, `/measurements`, `/measurements/{date}`
  and `/catalog/{id}/media` endpoints with the caller's Bearer token, `log_weight`
  sends `source="agent"`, and media payloads are validated/normalized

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

#### Scenario: Destructive exercise tools require confirmation

- GIVEN a destructive/full-replace Exercise tool call
- WHEN `confirm` is missing or false
- THEN it is rejected before any backend fetch; with `confirm: true` the call
  proceeds and `confirm` is not forwarded; `workout_create` only requires it
  when `replace: true`

### Requirement: Coach Guide Resource and Prompt

The **19** coach rules (12 base + 6 body + 1 media) SHALL be published verbatim
in Spanish as both the MCP resource `exercise://coach-guide` (name
`exercise-coach-guide`, MIME `text/markdown`) and the MCP prompt
`exercise_coach` (single user text message with the same guide), sourced from
one module (`mcp-dashboard/src/exercise-guide.ts`). The guide SHALL instruct the
agent to: call `get_context` first; ask for and save missing profile data when
`profile_complete=false`; ask about `unconfirmed_past` before planning; rotate
using `last_done_by_exercise`/`muscle_status`; avoid loading the same muscle
group hard on consecutive days; progress gradually and reduce intensity for high
RPE/low energy/discomfort; respect limitations; keep total duration (warmup +
work + rests + cooldown) within ±10% of requested minutes; include warmup and
cooldown; write brief rationale in `coach_notes`; mark sessions done only when
explicitly asked; give no medical advice (pain → suggest rest or a
professional); use the `body` block to calibrate intensity, impact and rests;
treat BMI as a reference, not a diagnosis, that does not distinguish muscle from
fat; with underweight or obesity prefer low-impact exercises and conservative
progression; never prescribe diets or calorie deficits, only report BMR/TDEE as
data; ask for and save missing body data by chat; ask for weight after more than
14 days without recording it without insisting; and prefer exercises with visual
aid when equivalent, optionally attaching a video with `set_exercise_media` for
one without media. `docs/exercise-coach.md` SHALL contain the same verbatim
rules plus operating instructions.

#### Scenario: Resource and prompt serve the same guide

- GIVEN an authenticated MCP session
- WHEN a client lists/reads `exercise://coach-guide` and gets prompt
  `exercise_coach`
- THEN both return the same 19 verbatim Spanish rules (12 base + 6 body + 1
  media) and the documentation file matches them byte-for-byte

#### Scenario: Completion rule is enforced at the MCP edge

- GIVEN the published tool list
- WHEN `workout_complete` or `session_finish` is dispatched
- THEN the request body carries `completed_by="agent_on_user_request"` and the
  tool description forbids autonomous completion

#### Scenario: Body and media guidance is present in the published guide

- GIVEN the coach guide resource/prompt
- WHEN it is read
- THEN it includes the 6 body rules (body block calibration, BMI reference, low
  weight/obesity low impact, no diets/deficits, ask missing data, weight reminder
  after >14 days) and the media preference rule with `set_exercise_media`

### Requirement: Spanish UI Screens and Bogotá Dates

The UI SHALL expose an «Ejercicio» entry with Spanish screens: **Hoy**
(`/dashboard/ejercicio/`) with today's routine, quick **Registrar peso** button
opening `WeightLogModal`, start/finish/skip (one-tap and optional feedback),
session mode (current exercise `<ExerciseMedia>` cascade with bounded responsive
layout + Spanish-first instructions with English fallback only when missing;
catalog items resolve by `exercise_id`, while bare `custom_name` items show the
inert placeholder and omit instructions; set toggle, previous/next, work/rest
timer that never auto-completes) and upcoming days; **Semana**
(`/dashboard/ejercicio/semana/`) with upcoming days, the previous week, a status
filter (planned/in_progress/done/skipped), routine detail fetched via
`workout_get`, routine metadata editing, item add/update/remove/reorder, a
status control (`workout_set_status`, accepting planned/in_progress and
surfacing guidance for done/skipped), duplicate, explicit delete,
save-as-template and templates list/create-for-date; **Historial**
(`/dashboard/ejercicio/historial/`) with finished sessions, server-fetched
detail via `session_get`, edits, explicit delete and exercise/muscle filters;
**Biblioteca** (`/dashboard/ejercicio/biblioteca/`) with catalog
search/filters (including `include_inactive`), detail with `<ExerciseMedia>`
and manual media add/remove, custom exercise create/edit/delete, dataset
translations and activation, manual routine creation, visible dataset credit
and link to full Créditos; **Progreso** (`/dashboard/ejercicio/progreso/`) with
the **Cuerpo** section (KPIs Peso/IMC/TMB/Gasto total, missing-fields card,
note, weight chart with 7-day moving average + target line, editable/deletable
measurement history, body hints, Registrar peso) plus KPIs and charts for weekly
minutes, muscle volume, exercise progression, RPE/energy over time, effort and
balance; and **Perfil** (`/dashboard/ejercicio/perfil/`) with equipment, level,
goals, limitations, coach notes, the **Cuerpo** fieldset (height, birth date,
sex for formula, activity level, target weight, optional manual BMR, Registrar
peso) and the **Créditos** section. Dates and times SHALL use
`America/Bogota`; "today" SHALL be computed in that zone through shared calendar
helpers, including day/week/month ranges and `useTodayBogota` refreshing at
Bogotá midnight and on visibility changes. Omitted `start_date` on goal and
habit creation SHALL default to today in `America/Bogota` (explicit dates
remain validated; the goal form sends an explicit Bogotá date on create). The UI SHALL display
Coach/Manual badges, `coach_notes`, unconfirmed-past «¿La hiciste?» with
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
- WHEN "today", ranges, midnight refresh or omitted goal/habit start dates are
  computed
- THEN the UI and backend use the `America/Bogota` calendar day, not
  device-local/UTC dates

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

#### Scenario: Biblioteca manages custom exercises, translations and media

- GIVEN the Biblioteca screen
- WHEN the user creates or edits a custom exercise, edits dataset translations
  or active state, toggles the inactive filter, adds/removes manual media in the
  detail modal, or deletes a custom exercise with confirmation
- THEN the UI calls the catalog POST/PATCH/DELETE endpoints (`upsert_exercise`,
  `delete_exercise`), the media PUT/DELETE endpoints (`set_exercise_media`,
  `remove_exercise_media`) and the catalog list with `include_inactive=true`
- AND dataset rows only allow translation/active edits by the instance owner
  (other users get 403), curated media cannot be removed, and dataset rows
  never expose delete

#### Scenario: Historial fetches fresh session detail

- GIVEN a finished session in Historial
- WHEN the user opens **Ver detalle** or **Editar**
- THEN the UI fetches `GET /api/exercise/sessions/{id}` (`session_get`) before
  showing the detail modal or edit form
- AND the list remains sourced from `session_list` with exercise/muscle filters,
  with no date-range filter claimed in Historial (and no media thumbnail in
  `SessionDetailModal`)

#### Scenario: Perfil Cuerpo and Créditos are present

- GIVEN the Perfil screen
- WHEN it renders
- THEN the **Cuerpo** fieldset (height, birth date, sex for formula, activity
  level, target weight, optional manual BMR, Registrar peso) and the
  **Créditos** section with every source/license/link are available

### Requirement: Documentation, Credits and Parity Matrix

Phase 5 + T15 SHALL deliver `docs/exercise-coach.md`, `docs/exercise-module.md`,
`docs/exercise-credits.md`, the UI↔MCP parity matrix
(`docs/exercise-ui-mcp-matrix.md`) and this capability spec. The module README
SHALL document purpose, architecture, UI routes/screens (including Perfil
Cuerpo, weight modal, Progreso body section, `<ExerciseMedia>` cascade usage and
Créditos), all **41** MCP tools, the 19-rule coach resource/prompt, shared
metrics definitions plus body calculations (age Bogotá, BMI/WHO adult categories
and minor/missing-birth-date note, Mifflin-St Jeor BMR + manual override
priority/labels, TDEE factors, 7/30/90 trends + 7-day moving average + target
distance, hints, `profile_complete`, privacy), body/measurement, active-session
unlog and media REST endpoints + URL allowlist/normalization/no-fetch rule and
the stricter write-only custom-exercise `images[]` image-host allowlist,
round-12 observed performance measurements (seeded ephemeral test data, not
SLAs), CSP fix, data model
(migrations 0025/0026/0027, `body_measurement`, `exercise_media`, session
`weight_kg`), provenance and credits, enrichment pipeline (pinned RepDB
`240f8021…` + exercemus `8286156…` fetched at runtime, conservative exact/high
matching with explicit match-only aliases Fan Bike/Air Bike, token
tricep/triceps and equipment air_bike→machine, coverage numbers observed 878/887
with media and 1,960 media rows plus the exact 9 no-media exercise IDs,
Jumping Jacks → Saltos de Tijera, production refresh state: all 887 free rows
with Spanish names and non-empty instruction arrays, 1,960 global media rows
covering 878 exercises, 2 owner custom catalog exercises with 4 Spanish steps +
2 reference images each, with 2 routine items linked to them and 0 bare
`custom_name` items left), bundled Spanish seed (`exercises.es.json`, 795,428 bytes, SHA-256
`82cfde1aab27d152002c393f492f94b0c05c5f6a57ddd333c4c17d5fa56c6102`, 887
entries/names and 3,788 steps, es-AR names and step-for-step instructions except
explicit supplemental `Iron_Cross` and `Side_Jackknife` with 4 authored original
steps each because upstream English is empty and only those two IDs bypass
parity, generated LLM-assisted rendering of Unlicense data, schema/step-parity
validated, not upstream official, committed, no forbidden sources),
`import_exercise_catalog` `--translations <path>` defaulting to the seed,
filling `name_es` only when NULL and `instructions_es` when NULL or empty while
preserving non-empty owner/RepDB translations, and media importer NULL-only
COALESCE requiring catalog import before media import (idempotent), Spanish
visible credits/licenses with the verbatim English RepDB attribution, custom
catalog exercises supporting Spanish instructions and caller-owned manual media
while bare `custom_name` items (`exercise_id=null`) show an inert placeholder
and omit instructions and legacy `images[]` is not rendered when `media` is
empty, responsive media layout (bounded media,
`object-contain`, stacked/centered Session focus, wrapping captions), import
commands (`DATABASE_URL=... scripts/import-exercise-catalog.sh`,
`DATABASE_URL=... scripts/import-exercise-media.sh`), manual migration note,
verification commands, exclusions and known limits (CSP fixed; remaining 9
no-media exercises incl Shadow Boxing and the exact list, 14/24 exercemus
matched/10 unmatched, runtime remote availability, free-exercise-db image
rights, older informational JD findings that still apply). The matrix SHALL list every existing UI
action/surface (including all body/media UI actions) with its MCP tool and
backend endpoint, AND every one of the **41** MCP tools in order with its
backend endpoint and whether a UI surface exists, flagging
capability-equivalent mappings and remaining UI gaps honestly rather than
inventing actions.

#### Scenario: Matrix covers both directions

- GIVEN the parity matrix and the current UI/MCP surfaces
- WHEN the matrix is compared with the code
- THEN every existing non-navigation UI action has a backend endpoint and MCP
  tool, every one of the 41 MCP tools appears with its endpoint and UI status
  (Yes, capability-equivalent, or honest remaining gap), and remaining
  limitations are flagged honestly (for example `SessionDetailModal` has no
  media thumbnail, manual media replacement semantics, non-owner dataset edit
  403, 9 no-media exercises incl Shadow Boxing, bare `custom_name` items without
  catalog detail/media/instructions, legacy catalog `images[]` not rendered when
  `media` is empty, UI catalog limit 100, Historial
  lacking a date-range filter, planned-value active-session set logging with
  persistent unlog via DELETE, image `images[]` write-only stricter host policy,
  and no template deletion in UI or MCP) rather than inventing actions

#### Scenario: Module README is self-contained

- GIVEN a reader of `docs/exercise-module.md`
- WHEN they follow its links
- THEN they find the coach rules, credits/license, provenance, parity matrix,
  bundled Spanish seed (`--translations`, 887 entries/names, 3,788 steps,
  authored `Iron_Cross`/`Side_Jackknife` supplemental exception, NULL/empty fill
  and owner preservation), custom catalog media/instructions vs bare
  `custom_name` limitation, active-session unlog endpoint and persistent UI
  unmark, write-only custom `images[]` image-host allowlist, performance
  measurements on seeded ephemeral test data, Spanish visible credits with verbatim RepDB
  attribution, responsive media layout notes, import commands and catalog-before-
  media order (catalog + media enrichment), migration note,
  CSP diagnosis/fix and verification commands in the repository, and all
  relative links resolve

#### Scenario: Documentation counts and rule text match the code

- GIVEN `docs/exercise-coach.md`, `docs/exercise-module.md`,
  `docs/exercise-ui-mcp-matrix.md` and this spec
- WHEN validation scripts compare them with the code
- THEN the 19 coach rules match `mcp-dashboard/src/exercise-guide.ts` verbatim,
  all 41 tool names are present in the module README and matrix, the counts
  match the code (41 tools, 19 rules, seed 887 names/3,788 steps with 4 authored
  supplemental steps each for `Iron_Cross`/`Side_Jackknife`, 1,960 media rows
  covering 878/887 and 9 no-media exercises, not older figures), and no stale
  claim that the CSP omits the remote media hosts, that Spanish comes only from
  RepDB matches, that English fallback is the default for seeded dataset rows,
  that `Iron_Cross`/`Side_Jackknife` have zero steps without the supplemental
  exception, that custom exercise images accept non-https/YouTube hosts, that
  active-session unmark is local-only, or that obsolete English
  credit/license constants are current behavior remains

### Requirement: Exercise Query and Frontend Performance

Exercise read paths (context, workouts, sessions, templates) SHALL batch N+1
reads and load independent context/metrics branches concurrently while
preserving response shape, ordering, error mapping and identical response
hashes for equivalent data. Quick-complete SHALL batch planned `set_logs`
snapshot inserts atomically without changing snapshot content. Progreso charts
SHALL be dynamically imported on the client so route JS is deferred. Observed
measurements on seeded ephemeral PostgreSQL 15 test data (not production SLAs):
context 67→21 SQL / 50.9→13.2 ms; workouts 77→7 SQL / 39.9→6.3 ms; sessions
13→4 SQL / 7.9→4.7 ms; templates 9→6 SQL / 3.8→3.0 ms (identical response
hashes); quick-complete 5,000→10 `set_logs` INSERT statements / 5.64× faster;
movement summary 13.0→7.2 ms; Progreso route lazy JS 550,653→71,343 bytes
(−87%) with total static output +8,111 bytes.

#### Scenario: Batched exercise reads preserve output

- GIVEN seeded equivalent session/workout/context data
- WHEN the batched/concurrent loaders run
- THEN response shape, item/set ordering and error mapping match the prior
  single-query behavior and the response hash is identical

#### Scenario: Quick-complete snapshot remains unchanged while batched

- GIVEN a planned routine with many items/sets and no logged sets
- WHEN the session quick-completes
- THEN the same planned set-log snapshots are created in batched inserts and
  history/metrics count the same sets

#### Scenario: Progreso charts load lazily

- GIVEN the Progreso route renders
- WHEN chart modules are loaded
- THEN charts are dynamically imported client-side with a bounded loading
  fallback, and the route's initial JS is reduced as measured above

### Requirement: Out of Scope and Non-Destructive Boundaries

The module SHALL NOT modify or delete data from other modules, use paid APIs,
scraping, forbidden sources (hasaneyldrm/Gym visual, ExerciseDB, search-engine
images), copy or relicense dataset images, vendor the RepDB/exercemus datasets,
redistribute the RepDB dataset or use it for AI derivation, fetch media URLs
server-side, transmit or log sensitive body data to external services, give
medical advice or prescribe diets/deficits, or auto-delete finished
sessions/routines. The optional S10 habit-completion toggle is deferred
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

#### Scenario: No forbidden media or server-side fetching

- GIVEN media attachment/import operations
- WHEN sources and network behavior are inspected
- THEN no forbidden source is consulted, no dataset/media bytes are vendored,
  and the server performs no outbound fetch for media URLs

## Out of Scope

- Optional habit toggle (S10) — deferred due to cross-module write into habits.
- Ad-hoc sessions not linked to a routine (S13/L2).
- Copying or relicensing upstream exercise images; medical advice or diet
  prescriptions; automatic routine completion; automatic session deletion; paid
  APIs or scraping; production migration automation.
- Vendoring the RepDB or exercemus datasets/images; redistributing RepDB data or
  using it for AI derivation/training; using forbidden sources
  (hasaneyldrm/Gym visual, ExerciseDB, search-engine/scraped images);
  server-side media fetching/proxying; sending or logging sensitive body data
  externally.
