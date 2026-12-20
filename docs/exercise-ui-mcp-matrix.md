# Exercise Module — UI ↔ MCP Parity Matrix

Honest parity matrix for the Exercise module (`odd/tasks/exercise-module.md`,
S1/S6/S11/S12/S13; extended by `odd/tasks/exercise-body-media.md`, S1–S5). It
records the module as present in this checkout (`feat/exercise-body-media`,
including the base module T1–T5/T8/T9 and the body/media extension T10–T14) and
does **not** invent UI actions. Section A maps every existing UI action/surface
to its backend endpoint and MCP tool, Section B maps every one of the **41**
MCP tools to its backend endpoint and current UI surface, and Section C lists
genuine remaining limitations, capability-equivalent mappings and out-of-scope
items.

Auth and scope: every `/api/exercise/*` endpoint is authenticated (cookie
session or `Authorization: Bearer` token) and strictly user-scoped; every MCP
tool uses the request's validated Bearer token and forwards it. `GET
/api/exercise/context` is the first read for both UI and MCP. Body data is
sensitive and user-scoped; media URLs are stored as strings only and never
fetched by the server.

## A. UI action/surface → backend REST → MCP tool

All six UI routes are implemented: `/dashboard/ejercicio/` (Hoy, including the
Session focus stage), `/dashboard/ejercicio/semana/` (Semana),
`/dashboard/ejercicio/historial/` (Historial),
`/dashboard/ejercicio/biblioteca/` (Biblioteca),
`/dashboard/ejercicio/progreso/` (Progreso) and
`/dashboard/ejercicio/perfil/` (Perfil).

| Screen / area | UI action or surface | Backend REST endpoint | MCP tool | Notes / parity |
| --- | --- | --- | --- | --- |
| Global shell | Open «Ejercicio» from sidebar or mobile nav | None (client navigation) | None (navigation only) | Presentation-only navigation; not a data action. |
| Global shell | Click sub-navigation links (Hoy/Semana/Historial/Biblioteca/Progreso/Perfil) | None (client navigation) | None (navigation only) | Read surfaces below load their own data. |
| Hoy | Load today, upcoming days, unconfirmed past, adherence, profile summary, additive `body` block, per-item `has_media`, hints and rules | `GET /api/exercise/context?days_back=14&days_ahead=3` | `get_context` | Same endpoint and service. Hoy renders the core context fields; body KPIs are rendered in Progreso from `GET /body`, and `has_media` is available to MCP for planning (see Section C). |
| Hoy | **Registrar peso** quick button in the header → `WeightLogModal` create mode | `PUT /api/exercise/measurements` `{ date?, weight_kg, body_fat_pct?, waist_cm?, notes?, source: "manual" }` | `log_weight` | Same upsert endpoint by `(user, date)` (date defaults to today Bogotá). UI sends `source="manual"`; MCP `log_weight` always sends `source="agent"`. |
| Hoy | Answer «¿La hiciste?» → **Terminada** | `POST /api/exercise/workouts/{id}/complete` (empty body) | `workout_complete` | UI completion records `completed_by="ui"`; MCP forces `agent_on_user_request` and must only be called on explicit user request. Both snapshot the latest body weight into the session. |
| Hoy | Answer «¿La hiciste?» → **Omitida** | `POST /api/exercise/workouts/{id}/skip` | `workout_skip` | Same skip semantics (counts in adherence, never in muscle history). |
| Hoy | **Empezar** (start session for today's routine) | `POST /api/exercise/sessions` `{ workout_id }` | `session_start` | Requires `workout_id`; no ad-hoc sessions (S13/L2). |
| Hoy | Toggle an unlogged set to done (logging a set) | `PUT /api/exercise/sessions/{session_id}/sets` `{ workout_item_id, set_number, reps or duration_seconds, weight? }` | `session_log_set` | UI auto-starts a session if none is active and logs the planned reps/duration/target weight; MCP accepts actual per-set values. Idempotent per `(session, item, set_number)`. |
| Hoy | Toggle a logged set back off | None (local view state only) | None (not persisted) | UI-only presentation state: the set-log endpoint has no delete verb and the immutable log remains until corrected via `session_update` in Historial or MCP, or the session is explicitly deleted. Not a missing persisted capability. |
| Hoy | Start/pause/reset work-rest timer or switch work/rest mode | None (client-only timer) | None (client-only timer) | Uses item `duration_seconds`/`rest_seconds`; never marks a set or finishes the session automatically. |
| Hoy | View current exercise with visual media and instructions (Session focus stage preview / active session) | `GET /api/exercise/catalog/{id}` (when the current item has `exercise_id`) | `get_exercise` | Loaded through `useExerciseCatalogDetail`; renders the full `<ExerciseMedia>` cascade (video/gif, alternating images, single image, lazy YouTube, placeholder + YouTube search) and Spanish instructions when present, else English. Falls back to legacy thumbnail only if `media` is undefined. |
| Hoy | **Sesión terminada** (one-tap) while a session is active | `POST /api/exercise/sessions/{id}/finish` (empty body) | `session_finish` | Close session with no feedback; UI records `ui` attribution; stores latest weight snapshot `weight_kg`. |
| Hoy | **Sesión terminada** (one-tap) when no session was started | `POST /api/exercise/workouts/{id}/complete` (empty body) | `workout_complete` | Quick-complete session snapshots planned sets and latest weight when none were logged; UI records `ui`. |
| Hoy | **Terminar con feedback** → submit optional RPE/energy/discomfort/notes | `POST /api/exercise/sessions/{id}/finish` or `POST /api/exercise/workouts/{id}/complete` with feedback body | `session_finish` / `workout_complete` | Modal also offers **Terminar sin feedback** (empty body). MCP accepts the same optional fields and forces `agent_on_user_request`. |
| Hoy | **Omitir** → confirm skip | `POST /api/exercise/workouts/{id}/skip` | `workout_skip` | Confirmation is a local panel state; one backend call. |
| Hoy | Empty-state **Crear a mano** / view upcoming day / open Semana | None (link to `/dashboard/ejercicio/biblioteca/` or `/semana/`) | None (navigation only) | Creation happens through the Biblioteca manual-routine modal below. |
| Hoy | Previous/next exercise, select current item, view routine plan | None (client state) | None (presentation-only) | Reading the current routine/items is covered by `get_context`; no dedicated UI fetch. |
| Semana | Load upcoming days (today..+7) and previous week with optional status filter | `GET /api/exercise/workouts?from=YYYY-MM-DD&to=YYYY-MM-DD&status=...` (status: planned, in_progress, done, skipped) | `workout_list` | Same range and `status` contract; the status filter covers all four statuses. Item rows include `has_media`. |
| Semana | Open routine detail (**Gestionar**) with fresh metadata, items, notes and completion info | `GET /api/exercise/workouts/{id}` | `workout_get` | Fetches the routine on open (and the edit modal reloads through it after item changes); renders items grouped by phase, `coach_notes`, `user_notes`, status and equipment. |
| Semana | Edit routine metadata (date, title, focus, planned/estimated minutes, equipment, `coach_notes`, `user_notes`) | `PATCH /api/exercise/workouts/{id}` | `workout_update` | Same partial-patch semantics; returns and surfaces `warnings[]`. UI does not expose the `source` field. |
| Semana | Add item to an existing routine (catalog exercise or `custom_name`) | `POST /api/exercise/workouts/{id}/items` | `workout_add_item` | Form supports catalog exercise (active, limit 100) or custom name, phase, sets, reps or duration, rest, target weight and notes; appends and reloads via `workout_get`; order adjusted with reorder controls. |
| Semana | Update existing routine item (phase, sets, reps, duration, rest, target weight, notes) | `PATCH /api/exercise/workouts/{id}/items/{item_id}` | `workout_update_item` | Edits phase and prescription fields plus notes; changing exercise identity is done by remove + add, and position via up/down reorder. |
| Semana | Remove routine item | `DELETE /api/exercise/workouts/{id}/items/{item_id}` | `workout_remove_item` | Removes the item and compacts positions; reloads via `workout_get`. |
| Semana | Reorder routine items (move up/down) | `POST /api/exercise/workouts/{id}/items/reorder` | `workout_reorder_items` | Each step sends the full ordered item id list through the reorder endpoint. |
| Semana | Change routine status | `PATCH /api/exercise/workouts/{id}/status` | `workout_set_status` | Detail modal exposes planned/in_progress/done/skipped; planned/in_progress are accepted, while done/skipped surface backend guidance to use the dedicated completion/skip paths. |
| Semana | Duplicate routine to another date | `POST /api/exercise/workouts/{id}/duplicate` | `workout_duplicate` | Date input defaults to the day after; 409/occupied-date and validation errors shown inline. |
| Semana | Delete routine | `DELETE /api/exercise/workouts/{id}` | `workout_delete` | Confirmation panel; finished session history is preserved and backend refuses while an open session exists (error surfaced). |
| Semana | Save routine as template | `POST /api/exercise/workouts/{id}/save-as-template` | `save_as_template` | Button in the routine detail modal; success banner; no template-delete action exists in UI or MCP. |
| Semana | Open templates modal and list saved templates | `GET /api/exercise/templates` | `list_templates` | Shows title, focus, minutes and item count for each dateless template. |
| Semana | Create dated routine from a template | `POST /api/exercise/templates/{id}/create` | `create_from_template` | Per-template date input defaults to today; creates `source="template"` routine and surfaces 409/validation errors. |
| Semana | Links to Hoy, Biblioteca, or today's routine | None (client navigation) | None (navigation only) | Presentation-only. |
| Historial | Load finished sessions newest-first with card detail and snapshot set logs | `GET /api/exercise/sessions` | `session_list` | Shared list; also shows `quick_complete` and `completed_by` badges. UI loads the unfiltered list (no date-range filter in Historial). Rows include `weight_kg` snapshot. |
| Historial | **Ver detalle** → fetch fresh session and open detail modal | `GET /api/exercise/sessions/{id}` | `session_get` | Server-fetched detail via `getExerciseSession`; modal shows fresh feedback, snapshots and set logs (no media thumbnail; see Section C). |
| Historial | Open **Editar** session → fetches fresh session before editing | `GET /api/exercise/sessions/{id}` | `session_get` | Falls back to the list row if the fresh read fails; then saves via `session_update`. |
| Historial | Resolve workout titles/metadata for session cards | `GET /api/exercise/workouts` | `workout_list` | Read-only lookup by `workout_id`. |
| Historial | Filter by exercise | `GET /api/exercise/history/by-exercise/{exercise_id}` | `history_by_exercise` | Server snapshot history intersected with the session list. |
| Historial | Filter by muscle | `GET /api/exercise/history/by-muscle/{muscle}` | `history_by_muscle` | Server snapshot history intersected with the session list. |
| Historial | Remove an active filter / clear filters | None (client state; stops the filtered SWR read) | None (presentation-only) | No write; the unfiltered list remains from `session_list`. |
| Historial | **Editar** session → save RPE, energy, discomfort, notes and per-set reps/duration/weight/notes | `PATCH /api/exercise/sessions/{id}` | `session_update` | Snapshot exercise/muscle columns are never modified; modal matches rows by `id` or `workout_item_id` + `set_number`. |
| Historial | **Eliminar** session → confirm explicit delete | `DELETE /api/exercise/sessions/{id}` | `session_delete` | Explicit confirmation panel; set logs cascade; never auto-deleted. |
| Biblioteca | Search/filter catalog: text (`q`), muscle, equipment, level, category, `home_only`, `include_inactive`, limit 100 | `GET /api/exercise/catalog?q=...&muscle=...&equipment=...&level=...&category=...&home_only=...&include_inactive=...&limit=...` | `search_catalog` | Same query contract plus include-inactive toggle; each returned row includes visible `media[]` sorted by position. UI fixes `limit=100` while MCP exposes configurable `limit` 1..200 (default 50) and `text` alias. |
| Biblioteca | Toggle **Mostrar inactivos** (`include_inactive=true`) | `GET /api/exercise/catalog?include_inactive=true&...` | `search_catalog` | Active-filter chip/clear included; inactive rows render an «Inactivo» badge. |
| Biblioteca | Render exercise card media | Uses the row from `GET /api/exercise/catalog` (`media[]`) | `search_catalog` / `get_exercise` | `<ExerciseMedia size="sm">` cascade; legacy `ExerciseThumbnail` only when `media` is undefined; missing media shows placeholder + YouTube search link. |
| Biblioteca | Open exercise detail modal (name ES/EN, level, category, muscles, force, mechanic, equipment, instructions ES/EN, `<ExerciseMedia>` preview, media list, custom/inactive/home badges) | Uses the row already returned by `GET /api/exercise/catalog`; manual media actions call the media endpoints | `get_exercise` (backend `GET /api/exercise/catalog/{id}`) | Equivalent single-exercise read exists via MCP and is used by the Hoy session stage; the Biblioteca modal does not issue a separate `GET /catalog/{id}` call. Media preview is medium cascade with visible attribution/source/license and manual rows list. |
| Biblioteca | **Agregar medio** in exercise detail (URL + optional type) | `PUT /api/exercise/catalog/{id}/media` `{ media: [...existing caller manual..., new] }` | `set_exercise_media` | Client validates https/exact host allowlist; server re-validates, normalizes YouTube to `youtube-nocookie.com/embed/<id>`, stores `source="manual"`, preserves curated global rows and replaces only the caller's manual list. UI only sends URL/type (no license/attribution fields; see Section C). |
| Biblioteca | **Quitar** a manual media row in exercise detail | `DELETE /api/exercise/catalog/{id}/media/{media_id}` | `remove_exercise_media` | Remove button appears only for caller-owned manual rows; curated/global rows cannot be removed (backend 403) and foreign rows answer 404. |
| Biblioteca | **Nuevo ejercicio** → create custom exercise | `POST /api/exercise/catalog` | `upsert_exercise` (create path) | Form covers name, `name_es`, force, level, mechanic, equipment, primary/secondary muscles, instructions, `instructions_es`, category, remote image URLs and active; custom `id` is generated by the backend (MCP can supply an explicit id). |
| Biblioteca | Edit exercise from detail modal (custom full edit; dataset only `name_es`, `instructions_es`, `active`) | `PATCH /api/exercise/catalog/{id}` | `upsert_exercise` (patch path) | Same dataset-restriction contract as backend/MCP; dataset English fields are read-only in the form and dataset edits clear nullable translation fields with explicit `null`. Dataset translation/active edits are owner-only (earliest-created account); other authenticated users get 403 (`JD-B-001`). |
| Biblioteca | Activate/deactivate exercise from detail modal | `PATCH /api/exercise/catalog/{id}` `{ active: ... }` | `upsert_exercise` (patch path) | Toggle button on dataset and custom rows; active/inactive badge updates in the current view. Dataset active toggles require the instance owner (403 otherwise). |
| Biblioteca | Delete custom exercise from detail modal | `DELETE /api/exercise/catalog/{id}` | `delete_exercise` | Delete button appears only for `source="custom"`; explicit confirmation panel; dataset rows cannot be deleted (backend rejects them). |
| Biblioteca | **Crear rutina a mano** / **Usar en rutina** from the detail modal → submit routine builder | `POST /api/exercise/workouts` with `{ date, title, focus?, planned_minutes?, estimated_minutes?, equipment?, source: "manual", items: [...] }` | `workout_create` | UI collects date, title, focus, minutes, equipment, phase, sets, reps or duration, rest, target weight, notes and catalog exercise items; MCP defaults `source="agent"` but accepts `manual`. Custom names, `coach_notes` and `user_notes` are added afterwards in the Semana editor. |
| Biblioteca | 409 occupied date → **Reemplazar rutina** confirmation | `POST /api/exercise/workouts` with `replace: true` | `workout_create` with `replace: true` | Same date-conflict contract; backend refuses replacing a routine that already has a session. |
| Biblioteca | Add/remove/edit draft items inside the manual routine modal | None until create (client-side draft) | None (covered by full `workout_create` body; MCP also has item tools for existing routines) | No endpoint or persisted action until submit; not a missing tool. |
| Biblioteca | Click upstream dataset credit link or **Ver créditos completos** in footer | None (external link to `github.com/yuhonas/free-exercise-db`; client link to `/dashboard/ejercicio/perfil/` Créditos) | None (navigation only) | Footer renders local i18n copy (source + images personal-use note + link) and links to the full Créditos section in Perfil. |
| Progreso | Load body summary, KPIs, weight chart, history window, missing fields and body hints | `GET /api/exercise/body?range=90d` | `get_body` | UI always requests `90d`; renders note, missing-fields card, KPI tiles Peso/IMC/TMB/Gasto total, `BodyWeightChart` (weight, 7-day moving average, target line), history table and body hints from the same shared service as MCP. |
| Progreso | **Registrar peso** button in body section → `WeightLogModal` create mode | `PUT /api/exercise/measurements` | `log_weight` | Same upsert; UI sends `source="manual"`, MCP sends `source="agent"`. |
| Progreso | Edit measurement in history table → `WeightLogModal` edit mode | `PATCH /api/exercise/measurements/{date}` | `update_measurement` | Partial update by date; explicit `null` clears optional body fat/waist/notes; date is read-only while editing. |
| Progreso | Delete measurement in history table with confirmation | `DELETE /api/exercise/measurements/{date}` | `delete_measurement` | Explicit confirmation panel; 404 surfaced if already missing. |
| Progreso | Load full training metrics for selected range (7d/14d/30d/90d) | `GET /api/exercise/stats?range=Nd` | `stats_get` | KPIs, weekly minutes, muscle volume, progression, effort, balance, hints, variety plus additive `body` block; all from the shared metrics service. Body section itself reads `GET /body?range=90d`. |
| Progreso | Load sessions in the selected range for RPE/energy over time | `GET /api/exercise/sessions?from=&to=` | `session_list` | Effort chart series; same metric values as stats. |
| Progreso | Select an exercise in the progression card → load its snapshot history for the chart/comparison | `GET /api/exercise/history/by-exercise/{exercise_id}` | `history_by_exercise` | Uses the exercise id/key from `stats_get` progression; latest/previous/best-set comparison. |
| Progreso | Change range, muscle-volume window (7d/30d/range) or selected exercise | None (client state; SWR refetch) | Same tools as above | No write; selects which existing read is requested. Body section remains fixed at `range=90d`. |
| Perfil | Load profile form, body fields and completeness hint | `GET /api/exercise/profile` and `GET /api/exercise/body?range=90d` | `get_profile` / `get_body` | Profile returns `null` when unset; body current weight feeds the completeness preview (height + weight + birth date + sex/override). |
| Perfil | **Guardar** profile (equipment chips, level, goals, limitations, days/week, default minutes, notes + **Cuerpo** fields: height, birth date, sex for formula, activity level, target weight, optional manual BMR) | `PUT /api/exercise/profile` (full replace) | `update_profile` | Same full-replace semantics; MCP callers should merge with `get_profile` first. Completeness requires height + current weight + birth date + (sex OR manual BMR). |
| Perfil | **Registrar peso** button in Cuerpo fieldset → `WeightLogModal` create mode | `PUT /api/exercise/measurements` | `log_weight` | Same shared modal/endpoint as Hoy and Progreso; UI sends `source="manual"`. |
| Perfil | View **Créditos** section (sources, licenses, attribution requirements, upstream links) | None (static local i18n component `ExerciseCredits`) | None (documentation/UI only) | Lists free-exercise-db, RepDB free tier with "Exercise data by RepDB (repdb.co)", exercemus/exercises, manual media; per-media attribution is also rendered next to displayed media. |

**Every existing non-navigation UI action above has an MCP counterpart.** No
UI-only persisted mutation was found; the local set-unmark toggle, the work/rest
timer and the static Créditos/navigation surfaces are presentation-only.

## B. All 41 MCP tools → backend REST → UI surface

Order matches the tool registration order in `exercise-tools.ts` (the 34 base
tools followed by the 7 body/media tools).

| # | MCP tool | Backend REST endpoint | UI surface in this checkout? | Notes / genuine gap |
| --- | --- | --- | --- | --- |
| 1 | `get_context` | `GET /api/exercise/context` | **Yes — partial** (Hoy; related fields across Historial/Progreso) | Returns profile/`profile_complete`, additive `body` summary, per-item `has_media`, planned/unconfirmed routines, adherence/streak/minutes, hints, recent sessions. Hoy consumes core context fields; body KPIs render in Progreso from `GET /body`, and raw `last_done_by_exercise`/`muscle_status`/context `user_notes` are not displayed verbatim on Hoy. |
| 2 | `get_profile` | `GET /api/exercise/profile` | **Yes** (Perfil) | Includes body fields; also summarized by Hoy profile card from context. |
| 3 | `update_profile` | `PUT /api/exercise/profile` | **Yes** (Perfil) | Full replace; UI validates ranges and sends the same fields including the Cuerpo fieldset. |
| 4 | `search_catalog` | `GET /api/exercise/catalog` | **Yes — partial** (Biblioteca) | Returns visible `media[]` per row; UI exposes `include_inactive` and fixes `limit=100` while MCP accepts 1..200 (default 50); `text` is an MCP alias for `q`. |
| 5 | `get_exercise` | `GET /api/exercise/catalog/{id}` | **Yes — equivalent** (Hoy session stage + Biblioteca detail) | Returns visible `media[]`; Hoy session stage fetches current exercise detail/media via `GET /catalog/{id}`; Biblioteca detail renders the already-loaded list row without a separate fetch. |
| 6 | `upsert_exercise` | `POST /api/exercise/catalog` (create custom) or `PATCH /api/exercise/catalog/{id}` (edit/translate/activate) | **Yes** (Biblioteca form + detail) | Create/edit custom exercises with all custom fields, dataset translations (`name_es`/`instructions_es`) and active toggles; dataset edits are restricted to the instance owner (other users get 403). MCP's optional explicit custom `id` is not exposed in the UI form (backend generates a UUID). |
| 7 | `delete_exercise` | `DELETE /api/exercise/catalog/{id}` | **Yes** (Biblioteca custom detail) | Custom rows only with confirmation; dataset rows remain non-deletable and the UI omits the delete action for them (backend also rejects deletion). |
| 8 | `workout_create` | `POST /api/exercise/workouts` | **Yes — subset** (Biblioteca manual builder; templates in Semana) | UI creates `source="manual"` routines with catalog exercise items and optional replace confirmation. `source="template"` comes from the templates modal; `source="agent"`, initial `custom_name` items, `coach_notes` and `user_notes` are not set in the Biblioteca builder (custom names/notes can be added afterwards via the Semana editor). |
| 9 | `workout_list` | `GET /api/exercise/workouts` | **Yes** (Semana + Historial metadata) | Semana uses date range plus the status filter (all four statuses); Historial uses an unfiltered list for card metadata. Item rows include `has_media`. |
| 10 | `workout_get` | `GET /api/exercise/workouts/{id}` | **Yes** (Semana detail + edit modal) | **Gestionar** fetches a fresh routine before opening the detail modal; the editor reloads via `workout_get` after item changes; items include `has_media`. |
| 11 | `workout_update` | `PATCH /api/exercise/workouts/{id}` | **Yes — partial** (Semana edit modal) | Edits date, title, focus, planned/estimated minutes, equipment, `coach_notes` and `user_notes` and surfaces warnings. `source` is not exposed in the UI. |
| 12 | `workout_replace_items` | `PUT /api/exercise/workouts/{id}/items` | **Yes — equivalent** (Semana item editor) | No single bulk-replace control; item-level add/update/remove/reorder reaches the same final item list. `replaceExerciseWorkoutItems` exists in the API layer and tests but is not called by UI components. |
| 13 | `workout_add_item` | `POST /api/exercise/workouts/{id}/items` | **Yes** (Semana edit modal) | Adds via catalog exercise or `custom_name` with phase, sets, reps/duration, rest, target weight and notes; appends, then reorder controls adjust position. |
| 14 | `workout_update_item` | `PATCH /api/exercise/workouts/{id}/items/{item_id}` | **Yes — partial** (Semana edit modal) | Edits phase, sets, reps, duration, rest, target weight and notes. Exercise identity changes use remove + add; position changes use up/down reorder. |
| 15 | `workout_remove_item` | `DELETE /api/exercise/workouts/{id}/items/{item_id}` | **Yes** (Semana edit modal) | Removes the item, compacts positions and reloads via `workout_get`. |
| 16 | `workout_reorder_items` | `POST /api/exercise/workouts/{id}/items/reorder` | **Yes** (Semana edit modal) | Up/down buttons send the full ordered id list each move. |
| 17 | `workout_set_status` | `PATCH /api/exercise/workouts/{id}/status` | **Yes — partial** (Semana detail) | Select exposes planned/in_progress/done/skipped; backend accepts only planned/in_progress and the UI surfaces its corrective guidance for done/skipped (completion/skip use Hoy or dedicated endpoints). |
| 18 | `workout_complete` | `POST /api/exercise/workouts/{id}/complete` | **Yes** (Hoy) | UI one-tap/feedback modal/unconfirmed past; UI records `ui`; MCP forces `agent_on_user_request` and must only be called on explicit request. Both snapshot current weight into `workout_sessions.weight_kg`. |
| 19 | `workout_skip` | `POST /api/exercise/workouts/{id}/skip` | **Yes** (Hoy) | Unconfirmed past and today's routine skip both use it. |
| 20 | `workout_delete` | `DELETE /api/exercise/workouts/{id}` | **Yes** (Semana detail) | Delete confirmation; backend preserves finished session history and refuses while an open session exists (error shown). |
| 21 | `workout_duplicate` | `POST /api/exercise/workouts/{id}/duplicate` | **Yes** (Semana detail) | New-date input; 409 conflict and validation errors shown. |
| 22 | `save_as_template` | `POST /api/exercise/workouts/{id}/save-as-template` | **Yes** (Semana detail) | Saves the routine as a dateless template; no template-delete control exists in UI or MCP. |
| 23 | `list_templates` | `GET /api/exercise/templates` | **Yes** (Semana templates modal) | Lists saved templates; there is no template-delete tool in MCP or endpoint in backend either. |
| 24 | `create_from_template` | `POST /api/exercise/templates/{id}/create` | **Yes** (Semana templates modal) | Per-template date input; creates `source="template"` routine and surfaces errors. |
| 25 | `session_start` | `POST /api/exercise/sessions` | **Yes** (Hoy session stage) | UI **Empezar** or first set log auto-starts; `workout_id` is required. |
| 26 | `session_log_set` | `PUT /api/exercise/sessions/{session_id}/sets` | **Yes — subset** (Hoy) | UI logs planned reps/duration/target weight when marking a set done; no active-session inputs for actual values (corrections via Historial `session_update` or MCP). Unmarking a logged set is a local view toggle only. |
| 27 | `session_finish` | `POST /api/exercise/sessions/{session_id}/finish` | **Yes** (Hoy) | One-tap finish and optional feedback modal; UI records `ui`; MCP forces `agent_on_user_request`; stores latest weight snapshot. |
| 28 | `session_list` | `GET /api/exercise/sessions` | **Yes — partial** (Historial + Progreso) | Historial loads the unfiltered full list; Progreso loads sessions within the selected range for the effort chart. Rows include `weight_kg` snapshot (not rendered separately). Historial has no date-range filter even though the endpoint/MCP accept `from`/`to`. |
| 29 | `session_get` | `GET /api/exercise/sessions/{id}` | **Yes** (Historial detail + edit prefill) | **Ver detalle** fetches a fresh session into the detail modal; opening the edit modal also fetches a fresh session (falling back to the row on error). `SessionDetailModal` has no media thumbnail and does not render the body `weight_kg` snapshot separately. |
| 30 | `session_update` | `PATCH /api/exercise/sessions/{id}` | **Yes** (Historial edit modal) | Corrects feedback and mutable set-log values; snapshots never change. |
| 31 | `session_delete` | `DELETE /api/exercise/sessions/{id}` | **Yes** (Historial delete) | Explicit confirmation; never auto-deleted. Added for explicit-delete parity (S4). |
| 32 | `history_by_exercise` | `GET /api/exercise/history/by-exercise/{exercise_id}` | **Yes** (Historial filter + Progreso progression) | Server snapshot history for the selected exercise. |
| 33 | `history_by_muscle` | `GET /api/exercise/history/by-muscle/{muscle}` | **Yes** (Historial filter) | Server snapshot history for the selected muscle. |
| 34 | `stats_get` | `GET /api/exercise/stats?range=Nd` | **Yes** (Progreso) | Full S5 stats payload plus additive `body` block; same service as MCP. The body section itself reads `GET /body?range=90d`. |
| 35 | `get_body` | `GET /api/exercise/body?range=Nd` | **Yes** (Progreso body section; Perfil completeness preview) | Progreso renders KPIs Peso/IMC/TMB/Gasto total, missing-fields card, note, `BodyWeightChart` (weight/7-day moving average/target), 90-day history and body hints; Perfil uses `GET /body` current weight for the completeness preview. UI always requests `range=90d`; MCP accepts any `Nd` 1..365. |
| 36 | `log_weight` | `PUT /api/exercise/measurements` | **Yes** (`WeightLogModal` create mode from Hoy, Progreso, Perfil) | Upsert by date (default today Bogotá); UI sends `source="manual"`, MCP always sends `source="agent"`. |
| 37 | `list_measurements` | `GET /api/exercise/measurements` | **No direct call — capability-equivalent via `get_body`** | Progreso history shows the measurements embedded in `GET /body?range=90d` (ascending 90-day window); there is no UI date-range browser calling `GET /measurements?from=&to=`. |
| 38 | `update_measurement` | `PATCH /api/exercise/measurements/{date}` | **Yes** (Progreso history edit via `WeightLogModal`) | Partial update by date; explicit `null` clears optional body fat/waist/notes; date read-only while editing (delete + create to move a measurement). |
| 39 | `delete_measurement` | `DELETE /api/exercise/measurements/{date}` | **Yes** (Progreso history delete) | Explicit confirmation; 404 surfaced if already missing. |
| 40 | `set_exercise_media` | `PUT /api/exercise/catalog/{id}/media` | **Yes** (Biblioteca detail modal add) | Client+server validate https and exact host allowlist; YouTube normalized; replaces caller-owned manual list (UI appends to existing caller manual rows) and preserves curated global rows; returns visible list. UI form only exposes URL + optional type (no license/attribution inputs). |
| 41 | `remove_exercise_media` | `DELETE /api/exercise/catalog/{id}/media/{media_id}` | **Yes** (Biblioteca detail modal remove) | Remove button only for caller-owned manual rows; curated/global rows have no button and backend answers 403; foreign/missing rows answer 404. |

Total MCP tools: **41** (`get_context`, `get_profile`, `update_profile`,
`search_catalog`, `get_exercise`, `upsert_exercise`, `delete_exercise`,
`workout_create`, `workout_list`, `workout_get`, `workout_update`,
`workout_replace_items`, `workout_add_item`, `workout_update_item`,
`workout_remove_item`, `workout_reorder_items`, `workout_set_status`,
`workout_complete`, `workout_skip`, `workout_delete`, `workout_duplicate`,
`save_as_template`, `list_templates`, `create_from_template`, `session_start`,
`session_log_set`, `session_finish`, `session_list`, `session_get`,
`session_update`, `session_delete`, `history_by_exercise`,
`history_by_muscle`, `stats_get`, `get_body`, `log_weight`,
`list_measurements`, `update_measurement`, `delete_measurement`,
`set_exercise_media`, `remove_exercise_media`).

## C. Parity findings and remaining limitations

1. **Parity summary.** Every existing mutating UI action maps to an MCP tool
   through the same backend endpoint and service; no UI-only persisted mutation
   was found. Every one of the 41 MCP tools has either a direct UI surface or a
   labeled capability-equivalent path; no MCP-only persisted capability remains
   without a documented path. The local set unmark, work/rest timer, static
   Créditos section and navigation are presentation-only.

2. **Capability-equivalent mappings (not exact 1:1 controls, not gaps).**
   - `workout_replace_items`: the Semana item editor reaches the same final
     routine items via item-level add/update/remove/reorder; there is no single
     bulk-replace button (the `replaceExerciseWorkoutItems` API function exists
     and is tested, but no UI component calls it).
   - `get_exercise`: the Biblioteca detail modal renders the already-loaded
     `search_catalog` row; the Hoy session stage performs the dedicated
     `GET /api/exercise/catalog/{id}` read for media/instructions. Both cover
     the single-exercise read outcome.
   - `list_measurements`: Progreso shows the 90-day measurement history embedded
     in `GET /body` instead of calling `GET /measurements?from=&to=`; the data
     comes from the same measurements service but there is no UI date-range
     filter.

3. **Genuinely remaining limitations and gaps.**
   - **Catalog search limit:** Biblioteca exposes `include_inactive` and fixes
     `limit=100`; MCP `search_catalog` accepts `limit` 1..200 (default 50).
     MCP's `text` is an alias for the UI's `q` parameter, not a missing filter.
   - **Routine creation subset in Biblioteca:** the manual builder creates
     `source="manual"` routines from catalog exercise items only; it cannot set
     initial `custom_name` items, `coach_notes`, `user_notes`, or
     `source="agent"`. Custom items and notes can be added afterwards in the
     Semana editor; `source="template"` comes from the templates modal.
   - **Routine metadata `source` not editable in UI:** `workout_update` covers
     date/title/focus/minutes/equipment/notes but the UI edit modal does not
     expose the `source` field.
   - **Item edit mutations:** `workout_update_item` UI edits phase/prescription
     fields/notes only; changing an item's exercise or custom name requires
     remove + add, and positioning uses up/down reorder rather than arbitrary
     `position` values. The same final state is reachable.
   - **Active-session set logging uses planned values:** Hoy's set toggle logs
     planned reps/duration/target weight through `session_log_set`; it has no
     per-set actual-value inputs during the session. Corrections happen
     afterwards in Historial (`session_update`) or over MCP. Unmarking a logged
     set on Hoy is a local view toggle only; the immutable set-log row remains
     until corrected or the session is explicitly deleted (there is no
     delete-set verb).
   - **Historial lacks a date-range filter:** Historial loads all finished
     sessions via `session_list` and filters only by exercise/muscle via the
     history endpoints; Progreso uses `session_list(from,to)` for its selected
     range. The endpoint/MCP support `from`/`to`, but the Historial UI does not.
   - **`get_context` extra fields:** Hoy consumes the core context (planned and
     unconfirmed routines, profile summary, adherence, first hint). Related
     detail is rendered across Historial (**session detail** via
     `session_list`/`session_get`) and Progreso (**all training hints**, muscle
     volume, progression via `stats_get`; **body KPIs/hints** via `GET /body`),
     not by rendering the raw context extras verbatim:
     `last_done_by_exercise`, `muscle_status.days_since_last`/
     `last_worked_on`, and the context `user_notes` list are not displayed
     directly. `has_media` is available to MCP planning and media rendering
     comes from catalog detail, not from rendering `has_media` itself. Routine
     `user_notes` are shown/editable per routine in Semana and session notes in
     Historial.
   - **Body UI range/history limits:** Progreso and Perfil always request
     `GET /body?range=90d`; the Progreso training range selector does not change
     the body range. There is no UI browser for `list_measurements` (`from`/`to`)
     beyond the embedded 90-day history, and the measurement edit modal keeps
     the date read-only (date is the natural key; delete + create to move).
   - **Manual media replacement semantics:** `PUT /catalog/{id}/media` replaces
     the caller's entire manual media list while preserving curated global rows;
     the UI appends a new item to the existing caller-owned manual list. Editing
     a manual row requires remove + add, there is no per-item edit control, and
     the UI add form only collects URL + optional type (no `license` /
     `attribution_text` inputs, though the API/MCP accept them). Manual rows are
     owner-scoped and invisible to other users; curated global rows cannot be
     deleted (403) and foreign rows/exercises answer 404.
   - **Session detail has no media / body snapshot:** `SessionDetailModal` (and
     Historial cards) shows session and set-log details without an
     `<ExerciseMedia>` thumbnail; exercise media appears in Hoy/Session focus,
     Biblioteca cards and ExerciseDetailModal. The `workout_sessions.weight_kg`
     snapshot is stored and returned by the API/MCP but is not rendered as a
     separate body-weight field in the Historial detail modal.
   - **Media coverage remains incomplete:** 11 of 887 dataset exercises have no
     media at all (including `Shadow Boxing`, a missing home-eligible example;
     home-eligible 328 total / 327 with media) and show the placeholder +
     YouTube search link. Conservative matching leaves **14 of 24 usable
     exercemus videos** unmatched (`exact`/`high` only; ambiguous matches are
     skipped). RepDB/exercemus enrichment JSON and free-exercise-db images
     depend on pinned raw GitHub remote availability at runtime (no vendored
     datasets), and free-exercise-db image rights remain unclear (personal use
     only, no redistribution).
   - **Non-owner dataset edits remain 403:** shared `free-exercise-db`
     translations/active flags are owner-only (`JD-B-001`); other authenticated
     users receive 403 on dataset PATCH, while custom exercises stay fully
     user-scoped. Dataset rows remain non-deletable.
   - **CSP finding closed:** remote media now works under the exact CSP
     allowlist (`img-src`/`media-src` for `raw.githubusercontent.com`,
     `cdn.jsdelivr.net`, `upload.wikimedia.org`; `frame-src` for
     `youtube-nocookie.com`; scripts/connect stay strict). Older informational
     findings that still apply: unbounded history/stats/metrics loads
     (`JD-A-002`) and a caller-chosen custom catalog `id` colliding with a future
     dataset id (`JD-B-003`).
   - **No template deletion anywhere:** templates can be saved, listed and used
     to create routines, but there is no template-delete UI control, MCP tool
     or backend endpoint (a shared limitation, not a UI↔MCP parity gap).
   - **Other limits:** catalog images/media depend on upstream hosts/network and
     fall back to the placeholder/search link; `agent_name` on routines is
     reserved and always `null`; `upsert_exercise`'s optional explicit custom
     `id` is not exposed in the Biblioteca create form (backend generates a
     UUID); dataset English fields stay read-only in the UI by design.

4. **Visible credit:** Perfil renders the **Créditos** section
   (`ExerciseCredits`) with every source, license, attribution requirement and
   upstream link; `<ExerciseMedia>` shows the active media's attribution,
   source and license next to the media (visible on medium/large, sr-only on
   small cards); Biblioteca renders a visible dataset credit footer with a link
   to the full Créditos section; docs and `PROVENANCE.md` carry the full
   license/checksum details.

5. **Intentional completion rules (not gaps):** `workout_set_status` only
   accepts `planned`/`in_progress`; done/skipped require the explicit completion
   or skip paths, and the UI surfaces the backend guidance. MCP
   `workout_complete`/`session_finish` always send
   `completed_by="agent_on_user_request"`; UI calls default to `ui`. Neither
   path can mark a routine done implicitly. `session_delete` remains the extra
   explicit-delete tool beyond the original S6 list; the extension adds the 7
   body/media tools (41 total).

6. **Out-of-scope items (documented, not gaps):**
   - **S10 optional habit toggle — deferred:** linking session completion to a
     habit would be a cross-module write into habits; there is no profile
     toggle and no habit write in this delivery.
   - **L2/S13 ad-hoc sessions — excluded:** every session belongs to a routine;
     `session_start` requires a `workout_id`.
   - **Media non-goals:** no vendored RepDB/exercemus datasets, no forbidden
     sources (`hasaneyldrm`/Gym visual, ExerciseDB, scraping/search images), no
     server-side fetching/downloading of media URLs, no dataset redistribution
     or AI derivation, no external transmission or console logging of sensitive
     body data, and no medical advice/diets.
