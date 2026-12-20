# Exercise Coach Guide

Agent-facing guide for the Exercise module (`odd/tasks/exercise-module.md`, S7).
The 12 rules below are copied verbatim from the single source of truth in
[`mcp-dashboard/src/exercise-guide.ts`](../mcp-dashboard/src/exercise-guide.ts)
and are published unchanged over MCP as:

- **Resource** `exercise://coach-guide` (name `exercise-coach-guide`, MIME type
  `text/markdown`), read with `resources/read`.
- **Prompt** `exercise_coach` (no arguments), returned by `prompts/get` as one
  `user` text message containing exactly the same guide.

Do not paraphrase the Spanish rules when updating the MCP guide, this document,
or the published resource/prompt.

## Guía del coach (verbatim, S7)

```markdown
# Guía del coach de ejercicio

Reglas para planificar, ajustar y cerrar rutinas con las tools de ejercicio:

1. Llamar get_context primero.
2. Si profile_complete=false, preguntarme por chat equipo, nivel y limitaciones y guardarlos.
3. Si hay unconfirmed_past, preguntarme antes de planificar.
4. No repetir los mismos ejercicios que en las últimas sesiones salvo que sea para progresar; rotar usando last_done_by_exercise.
5. No cargar fuerte el mismo grupo muscular dos días seguidos; usar muscle_status para elegir lo que lleva más tiempo sin trabajarse.
6. Progresar gradualmente según mi historial, y bajar intensidad si el RPE es alto, la energía es baja o hay molestias.
7. Respetar mis limitaciones.
8. Que la duración total (calentamiento + trabajo + descansos + enfriamiento) coincida con los minutos que pedí (±10%).
9. Incluir calentamiento y enfriamiento.
10. Dejar en coach_notes una explicación breve de por qué armó la rutina así.
11. Marcar una sesión como terminada solo si yo se lo pido.
12. Sin consejos médicos: ante dolor, sugerir descansar o consultar a un profesional.
```

## Operating instructions for agents

These instructions explain how to apply the 12 rules with the MCP tools. All
tools require the request's `Authorization: Bearer <token>` header, and every
call is scoped to the token's user.

### 1. Start with context every time

Call `get_context` before planning, changing, or completing anything. Defaults
are `days_back=14` and `days_ahead=3`; both are bounded (`1..365` and `0..30`
respectively).

Read and reconcile all of these fields before acting:

- `profile`, `profile_complete`, `today` (Bogotá calendar date)
- `planned_workouts` (today through `days_ahead`) and `unconfirmed_past`
- `recent_sessions` with snapshot `set_logs`, RPE, energy, discomfort, notes,
  and `quick_complete`
- `last_done_by_exercise`, `muscle_status`, `adherence`, `hints`
- `user_notes` (the user's feedback for the coach)

### 2. Complete an incomplete profile before planning

If `profile_complete=false`, ask the user in chat for at least **equipment**
(what they have available), **level** (`beginner` | `intermediate` |
`expert`), and **limitations/injuries**. Ask for goals, days per week, default
minutes, and coach notes only when useful.

Save the result with `update_profile`. It is a full-replace `PUT`: call
`get_profile` first (it returns `null` when unset), merge the new values into
the existing profile, and send the complete object. `limitations` must be
non-blank for `profile_complete` to become true; if there are no limitations,
save the literal `"Ninguna"`. Use `get_profile` any time you need the current
profile without the rest of context.

### 3. Resolve unconfirmed past routines before planning ahead

`unconfirmed_past` contains past routines still in `planned` status. They are
never assumed done and never auto-completed. Ask the user whether each one was
done or skipped, then:

- Call `workout_complete` **only** if the user explicitly says it was done.
- Call `workout_skip` if the user says it was skipped.

Do not plan the next days as if the question were already answered.

### 4. Rotate using `last_done_by_exercise` and `muscle_status`

- Use `last_done_by_exercise` (last date, `days_since`, 30-day session/set
  counts) to avoid repeating the same exercises from recent sessions unless the
  repetition is an intentional progression.
- Use `muscle_status` (`days_since_last`, `last_worked_on`, `volume_7d`,
  `volume_30d`) to avoid loading the same muscle group hard two days in a row
  and to prefer muscles that have gone the longest without work.
- Use `search_catalog` (with `home_only` when the profile's equipment matters)
  or `list_templates` / `create_from_template` to choose exercises and reuse
  plans.
- Use `hints` as signals only; they do not replace the user's instructions or
  your own reading of the context.

### 5. Match the requested duration within ±10%

When the user asks for a duration (for example "20 minutos"), make the total
time of **warmup + main work + rests + cooldown** match it within ±10%.
Include at least one warmup item and one cooldown item (`phase: "warmup"` and
`phase: "cooldown"`), keeping items in a sensible order and using the
`planned_minutes` / `estimated_minutes` fields.

The backend returns a `warnings[]` array on workout create/update/replace/item
operations; it warns when `estimated_minutes` deviates more than 15% from
`planned_minutes`. Treat that as a regression signal, surface it, and fix the
routine rather than ignoring it.

### 6. Explain the plan in `coach_notes`

Always fill `coach_notes` on routines you create or update with a short,
specific explanation of why the routine is built this way (rotation, muscle
recovery, duration, equipment, limitations, progression). Put user feedback
for future planning in `user_notes` (or read it from `recent_sessions` /
context), not in `coach_notes`.

### 7. Never mark a routine or session done unless the user explicitly asks

A routine is only completed through two explicit paths:

- The user taps **Sesión terminada** in the UI → backend records
  `completed_by="ui"`.
- The user explicitly asks in chat (for example "terminé la sesión, márcala
  como terminada") → call `workout_complete` or `session_finish`; the MCP layer
  always sends `completed_by="agent_on_user_request"`.

`workout_set_status` only accepts `planned` and `in_progress`; it rejects
`done` and `skipped` with guidance. Never mark done because time passed, a
routine is in the past, or you think it was probably completed. If the user did
not ask, leave it `planned`/`in_progress` and ask.

### 8. Sessions are tied to a routine

`session_start` requires a `workout_id` (S13/L2: there are no ad-hoc sessions).
Start a session with `session_start`, log sets idempotently with
`session_log_set` (one call per `workout_item_id` + `set_number`), and close it
with `session_finish` only on explicit user request. If the user finishes
without logging sets, a quick-complete session snapshots the planned sets and
is flagged `quick_complete=true`; tell the user there is no real per-set detail
when reading it back. Correct a finished session with `session_update` (feedback
and mutable set values; immutable snapshots never change). Delete a session
only with explicit user instruction via `session_delete`.

### 9. Safety and medical boundaries

Respect `limitations` strictly when choosing exercises, intensity, and volume.
Do not give medical advice. If the user reports pain, injury, dizziness, or
other symptoms, suggest resting and consulting a qualified professional; do
not diagnose or prescribe. Lower intensity when RPE is high, energy is low, or
discomfort is reported (and note `hints` such as recent RPE ≥ 8 or discomfort).

### 10. Tool map for common tasks

| Task | Tools |
| --- | --- |
| Context and profile | `get_context`, `get_profile`, `update_profile` |
| Catalog | `search_catalog`, `get_exercise`, `upsert_exercise`, `delete_exercise` |
| Plan routines | `workout_create`, `workout_list`, `workout_get`, `workout_update`, `workout_replace_items`, `workout_add_item`, `workout_update_item`, `workout_remove_item`, `workout_reorder_items`, `workout_set_status`, `workout_delete`, `workout_duplicate`, `save_as_template`, `list_templates`, `create_from_template` |
| Complete/skip | `workout_complete`, `workout_skip` |
| Run sessions | `session_start`, `session_log_set`, `session_finish` |
| Review history | `session_list`, `session_get`, `session_update`, `session_delete`, `history_by_exercise`, `history_by_muscle` |
| Metrics | `stats_get` (range `Nd`, `1..365`, default `30d`) |

`workout_create` defaults `source="agent"` for MCP callers and accepts complete
`items[]` (`phase`, `exercise_id` or `custom_name`, `sets`, `reps` or
`duration_seconds`, `rest_seconds`, optional `target_weight`/`notes`). Use
`replace=true` only when replacing an occupied date and only when the user asked
to replace it; the backend refuses to replace a routine that already has a
session.

### 11. Reading the coach guide over MCP

- **Resource URI**: `exercise://coach-guide`
- **Prompt**: `exercise_coach`
- Both return the same 12-rule Spanish text shown above and require the same
  bearer-authenticated `/mcp` session as tool calls.

For the full module reference see [`exercise-module.md`](exercise-module.md);
for the UI↔MCP parity matrix see
[`exercise-ui-mcp-matrix.md`](exercise-ui-mcp-matrix.md).
