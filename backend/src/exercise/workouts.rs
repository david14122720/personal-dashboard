//! Workout routines, items, completion/skip and templates.
//!
//! Invariants:
//! * One non-template routine per user per Bogota calendar day (partial unique
//!   index). Creating on an occupied day requires `replace=true`; replacing a
//!   day that already has a session (open or finished) is refused 409 so
//!   history is never silently destroyed.
//! * A routine is NEVER marked `done` automatically: the only paths are
//!   `POST /workouts/{id}/complete` and `POST /sessions/{id}/finish`.
//!   `PATCH /workouts/{id}/status` rejects `done` (and `skipped`) with
//!   guidance pointing to the explicit endpoints.
//! * `complete` is idempotent when the routine is already `done`: it returns
//!   the existing done routine unchanged (no second session, no duplicated
//!   snapshot sets). If an open session exists it is finished (and snapshotted
//!   + `quick_complete=true` when no set was logged); otherwise a new
//!     quick-complete session is created with every planned set snapshotted.
//! * `skip` never creates a session/set_log (so skipped routines count in
//!   adherence but never in muscle history) and is idempotent when already
//!   skipped. It is refused for done routines or routines with a session.
//! * `DELETE` preserves finished sessions via FK `ON DELETE SET NULL` and is
//!   refused while an open session exists.
//! * Templates are dateless `is_template=true` routines (`status=planned`);
//!   `create-from-template` copies items into a new routine with
//!   `source='template'` and the requested date.

use chrono::{NaiveDate, Utc};
use rust_decimal::Decimal;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::catalog::ensure_exercises_active;
use crate::exercise::measurements;
use crate::exercise::media;
use crate::exercise::models::{
    CreateWorkoutRequest, DuplicateWorkoutRequest, ExerciseUserNoteWire, PatchWorkoutItemRequest,
    PatchWorkoutRequest, ReorderItemsRequest, ReplaceItemsRequest, UpdateWorkoutStatusRequest,
    WorkoutFeedbackRequest, WorkoutItemInput, WorkoutItemRow, WorkoutItemWire, WorkoutListQuery,
    WorkoutRow, WorkoutWire, WorkoutWithWarnings,
};
use crate::exercise::sessions::{
    fetch_session_wire, find_open_session_id_for_workout, finish_session_record,
    lock_session_by_workout_tx,
};
use crate::exercise::snapshots::snapshot_planned_sets;
use crate::exercise::validation::{
    estimated_minutes_warnings, normalize_equipment, normalize_optional_text, parse_date,
    parse_optional_date, parse_weight, require_text, validate_feedback, validate_items_shape,
    validate_phase, validate_set_status_target, validate_workout_item_shape,
    validate_workout_source, validate_workout_status, ValidatedFeedback, ValidatedWorkoutItem,
    MAX_NOTES_LEN, MAX_TITLE_LEN,
};

const FETCH_WORKOUT_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE id=$1 AND user_id=$2";
const FETCH_WORKOUT_FOR_UPDATE_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE id=$1 AND user_id=$2 FOR UPDATE";
const FETCH_EXISTING_DATE_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE user_id=$1 AND date=$2 AND NOT is_template FOR UPDATE";
const LIST_WORKOUTS_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE user_id=$1 AND NOT is_template AND ($2::date IS NULL OR date >= $2) AND ($3::date IS NULL OR date <= $3) AND ($4::text IS NULL OR status::text = $4) ORDER BY date ASC, created_at ASC, id ASC";
const LIST_TEMPLATES_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE user_id=$1 AND is_template ORDER BY created_at DESC, id ASC";
const CONTEXT_PLANNED_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE user_id=$1 AND NOT is_template AND date >= $2 AND date <= $3 ORDER BY date ASC, created_at ASC";
const CONTEXT_UNCONFIRMED_SQL: &str = "SELECT id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at FROM workouts WHERE user_id=$1 AND NOT is_template AND date < $2 AND status='planned' ORDER BY date DESC, created_at DESC";
const CONTEXT_USER_NOTES_SQL: &str = "SELECT id, date, user_notes FROM workouts WHERE user_id=$1 AND NOT is_template AND user_notes IS NOT NULL AND btrim(user_notes) <> '' ORDER BY COALESCE(date, created_at::date) DESC, updated_at DESC LIMIT 20";
const INSERT_WORKOUT_SQL: &str = "INSERT INTO workouts (user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, source, coach_notes, user_notes, is_template, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::workout_source,$9,$10,$11,'planned') RETURNING id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at";
const UPDATE_WORKOUT_SQL: &str = "UPDATE workouts SET date=$3, title=$4, focus=$5, planned_minutes=$6, estimated_minutes=$7, equipment=$8, source=$9::workout_source, coach_notes=$10, user_notes=$11, updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at";
const UPDATE_WORKOUT_STATUS_SQL: &str = "UPDATE workouts SET status=$3::workout_status, updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at";
const UPDATE_WORKOUT_DONE_SQL: &str = "UPDATE workouts SET status='done', completed_at=$3, completed_by=$4::workout_completed_by, updated_at=now() WHERE id=$1 AND user_id=$2";
const UPDATE_WORKOUT_SKIPPED_SQL: &str = "UPDATE workouts SET status='skipped', updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING id, user_id, date, title, focus, planned_minutes, estimated_minutes, equipment, status::text AS status, source::text AS source, coach_notes, user_notes, is_template, completed_at, completed_by::text AS completed_by, created_at, updated_at";
const DELETE_WORKOUT_SQL: &str = "DELETE FROM workouts WHERE id=$1 AND user_id=$2";
const CHECK_DATE_CONFLICT_SQL: &str = "SELECT id FROM workouts WHERE user_id=$1 AND date=$2 AND NOT is_template AND id <> $3 LIMIT 1";
const CHECK_DATE_OCCUPIED_SQL: &str =
    "SELECT id FROM workouts WHERE user_id=$1 AND date=$2 AND NOT is_template LIMIT 1";
const SESSION_EXISTS_SQL: &str =
    "SELECT EXISTS(SELECT 1 FROM workout_sessions WHERE workout_id=$1)";
const OPEN_SESSION_EXISTS_SQL: &str = "SELECT EXISTS(SELECT 1 FROM workout_sessions WHERE workout_id=$1 AND ended_at IS NULL)";

const LIST_ITEMS_SQL: &str = "SELECT wi.id, wi.workout_id, wi.position, wi.phase::text AS phase, wi.exercise_id, wi.custom_name, wi.sets, wi.reps, wi.duration_seconds, wi.rest_seconds, wi.target_weight, wi.notes, COALESCE(c.name, wi.custom_name) AS exercise_name, c.name_es, c.equipment FROM workout_items wi LEFT JOIN exercise_catalog c ON c.id = wi.exercise_id WHERE wi.workout_id=$1 ORDER BY CASE wi.phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, wi.position ASC";
const GET_ITEM_SQL: &str = "SELECT wi.id, wi.workout_id, wi.position, wi.phase::text AS phase, wi.exercise_id, wi.custom_name, wi.sets, wi.reps, wi.duration_seconds, wi.rest_seconds, wi.target_weight, wi.notes, COALESCE(c.name, wi.custom_name) AS exercise_name, c.name_es, c.equipment FROM workout_items wi LEFT JOIN exercise_catalog c ON c.id = wi.exercise_id WHERE wi.id=$1 AND wi.workout_id=$2";
const LOCK_ITEM_SQL: &str = "SELECT id, workout_id, position, phase::text AS phase, exercise_id, custom_name, sets, reps, duration_seconds, rest_seconds, target_weight, notes FROM workout_items WHERE id=$1 AND workout_id=$2 FOR UPDATE";
const INSERT_ITEM_SQL: &str = "INSERT INTO workout_items (workout_id, position, phase, exercise_id, custom_name, sets, reps, duration_seconds, rest_seconds, target_weight, notes) VALUES ($1,$2,$3::workout_phase,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id";
const UPDATE_ITEM_SQL: &str = "UPDATE workout_items SET position=$2, phase=$3::workout_phase, exercise_id=$4, custom_name=$5, sets=$6, reps=$7, duration_seconds=$8, rest_seconds=$9, target_weight=$10, notes=$11, updated_at=now() WHERE id=$1 AND workout_id=$12";
const DELETE_ITEM_SQL: &str = "DELETE FROM workout_items WHERE id=$1 AND workout_id=$2";
const DELETE_ALL_ITEMS_SQL: &str = "DELETE FROM workout_items WHERE workout_id=$1";
const MAX_POSITION_SQL: &str =
    "SELECT COALESCE(MAX(position) + 1, 0) FROM workout_items WHERE workout_id=$1";
const POSITION_TAKEN_SQL: &str =
    "SELECT EXISTS(SELECT 1 FROM workout_items WHERE workout_id=$1 AND position=$2 AND id <> $3)";
const BUMP_POSITIONS_SQL: &str =
    "UPDATE workout_items SET position = position + 1000000 WHERE workout_id=$1";
const SET_POSITION_SQL: &str =
    "UPDATE workout_items SET position=$2, updated_at=now() WHERE id=$1 AND workout_id=$3";
const ITEM_IDS_BY_POSITION_SQL: &str =
    "SELECT id FROM workout_items WHERE workout_id=$1 ORDER BY position ASC, id ASC";
const COPY_ITEMS_SQL: &str = "SELECT position, phase::text AS phase, exercise_id, custom_name, sets, reps, duration_seconds, rest_seconds, target_weight, notes FROM workout_items WHERE workout_id=$1 ORDER BY position ASC";
const INSERT_QUICK_SESSION_SQL: &str = "INSERT INTO workout_sessions (user_id, workout_id, started_at, ended_at, duration_seconds, rpe, energy, discomfort, notes, quick_complete, weight_kg) VALUES ($1,$2,$3,$3,NULL,$4,$5,$6,$7,TRUE,$8) RETURNING id";

#[derive(Debug, sqlx::FromRow)]
struct ItemCoreRow {
    position: i32,
    phase: String,
    exercise_id: Option<String>,
    custom_name: Option<String>,
    sets: i16,
    reps: Option<i16>,
    duration_seconds: Option<i32>,
    rest_seconds: i32,
    target_weight: Option<Decimal>,
    notes: Option<String>,
}

#[derive(Debug, sqlx::FromRow)]
struct CopyItemRow {
    position: i32,
    phase: String,
    exercise_id: Option<String>,
    custom_name: Option<String>,
    sets: i16,
    reps: Option<i16>,
    duration_seconds: Option<i32>,
    rest_seconds: i32,
    target_weight: Option<Decimal>,
    notes: Option<String>,
}

fn validate_minutes(value: Option<i16>, field: &str) -> Result<Option<i16>, AppError> {
    match value {
        None => Ok(None),
        Some(v) if (1..=600).contains(&v) => Ok(Some(v)),
        Some(_) => Err(AppError::Validation(format!(
            "{field} debe ser un entero entre 1 y 600"
        ))),
    }
}

fn map_workout_db_error(error: sqlx::Error, date_conflict: bool) -> AppError {
    if let sqlx::Error::Database(db) = &error {
        if db.code().as_deref() == Some("23505") {
            if date_conflict {
                return AppError::Conflict(
                    "ya existe una rutina para esa fecha; envía replace=true o elige otra fecha"
                        .into(),
                );
            }
            return AppError::Conflict(
                "ya existe un registro con los mismos datos; revisa la posición o la fecha".into(),
            );
        }
        if matches!(db.code().as_deref(), Some("23503") | Some("23514") | Some("22P02")) {
            return AppError::Validation(
                "los datos de la rutina no son válidos; revisa fechas, rangos y ejercicios".into(),
            );
        }
    }
    AppError::Internal
}

async fn fetch_items(pool: &PgPool, workout_id: Uuid) -> Result<Vec<WorkoutItemRow>, AppError> {
    sqlx::query_as::<_, WorkoutItemRow>(LIST_ITEMS_SQL)
        .bind(workout_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)
}

fn compute_phase_minutes(items: &[WorkoutItemRow]) -> std::collections::BTreeMap<String, f64> {
    let mut seconds = std::collections::BTreeMap::new();
    seconds.insert("warmup".to_string(), 0i64);
    seconds.insert("main".to_string(), 0i64);
    seconds.insert("cooldown".to_string(), 0i64);
    for item in items {
        let work = item
            .duration_seconds
            .map(i64::from)
            .unwrap_or_else(|| i64::from(item.reps.unwrap_or(1)) * 3);
        let sets = i64::from(item.sets);
        let rest = i64::from(item.rest_seconds) * (sets - 1).max(0);
        let total = sets * work + rest;
        *seconds.entry(item.phase.clone()).or_insert(0) += total;
    }
    seconds
        .into_iter()
        .map(|(phase, secs)| {
            let minutes = ((secs as f64 / 60.0) * 10.0).round() / 10.0;
            (phase, minutes)
        })
        .collect()
}

/// Populate `has_media` from media visible to the caller (global curated or
/// caller-owned; never another user's row).
async fn attach_has_media(
    pool: &PgPool,
    user_id: Uuid,
    items: &mut [WorkoutItemWire],
) -> Result<(), AppError> {
    let exercise_ids: Vec<String> = items
        .iter()
        .filter_map(|item| item.exercise_id.clone())
        .collect();
    let with_media = media::exercises_with_media(pool, user_id, &exercise_ids).await?;
    for item in items {
        item.has_media = item
            .exercise_id
            .as_ref()
            .is_some_and(|id| with_media.contains(id));
    }
    Ok(())
}

async fn item_wire_with_media(
    pool: &PgPool,
    user_id: Uuid,
    row: WorkoutItemRow,
) -> Result<WorkoutItemWire, AppError> {
    let mut items = vec![WorkoutItemWire::from(row)];
    attach_has_media(pool, user_id, &mut items).await?;
    Ok(items.pop().expect("one item"))
}

pub async fn build_workout_wire(
    pool: &PgPool,
    user_id: Uuid,
    row: WorkoutRow,
) -> Result<WorkoutWire, AppError> {
    let items = fetch_items(pool, row.id).await?;
    let phase_minutes = compute_phase_minutes(&items);
    let mut items_wire: Vec<WorkoutItemWire> = items.into_iter().map(WorkoutItemWire::from).collect();
    attach_has_media(pool, user_id, &mut items_wire).await?;
    let active_session = match find_open_session_id_for_workout(pool, user_id, row.id).await? {
        Some(session_id) => Some(fetch_session_wire(pool, user_id, session_id).await?),
        None => None,
    };
    Ok(WorkoutWire {
        id: row.id,
        date: row.date,
        title: row.title,
        focus: row.focus,
        planned_minutes: row.planned_minutes,
        estimated_minutes: row.estimated_minutes,
        equipment: row.equipment,
        status: row.status,
        source: row.source,
        coach_notes: row.coach_notes,
        user_notes: row.user_notes,
        is_template: row.is_template,
        completed_at: row.completed_at,
        completed_by: row.completed_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        agent_name: None,
        phase_minutes,
        items: items_wire,
        active_session,
    })
}

async fn fetch_workout_wire(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<WorkoutWire, AppError> {
    let row = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    build_workout_wire(pool, user_id, row).await
}

fn with_warnings(workout: WorkoutWire) -> WorkoutWithWarnings {
    let warnings = estimated_minutes_warnings(workout.planned_minutes, workout.estimated_minutes);
    WorkoutWithWarnings { workout, warnings }
}

async fn build_workout_with_warnings(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<WorkoutWithWarnings, AppError> {
    let wire = fetch_workout_wire(pool, user_id, workout_id).await?;
    Ok(with_warnings(wire))
}

pub async fn get_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<WorkoutWire, AppError> {
    fetch_workout_wire(pool, user_id, workout_id).await
}

pub async fn list_workouts(
    pool: &PgPool,
    user_id: Uuid,
    query: &WorkoutListQuery,
) -> Result<Vec<WorkoutWire>, AppError> {
    if query.template.unwrap_or(false) {
        return list_templates(pool, user_id).await;
    }
    let from = parse_optional_date(query.from.as_deref(), "from")?;
    let to = parse_optional_date(query.to.as_deref(), "to")?;
    if let (Some(from), Some(to)) = (from, to) {
        if from > to {
            return Err(AppError::Validation(
                "from debe ser anterior o igual a to".into(),
            ));
        }
    }
    let status = match query.status.as_deref() {
        Some(raw) => Some(validate_workout_status(raw)?),
        None => None,
    };
    let rows = sqlx::query_as::<_, WorkoutRow>(LIST_WORKOUTS_SQL)
        .bind(user_id)
        .bind(from)
        .bind(to)
        .bind(status.as_deref())
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(build_workout_wire(pool, user_id, row).await?);
    }
    Ok(out)
}

pub async fn list_templates(pool: &PgPool, user_id: Uuid) -> Result<Vec<WorkoutWire>, AppError> {
    let rows = sqlx::query_as::<_, WorkoutRow>(LIST_TEMPLATES_SQL)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(build_workout_wire(pool, user_id, row).await?);
    }
    Ok(out)
}

async fn insert_item_tx(
    tx: &mut Transaction<'_, Postgres>,
    workout_id: Uuid,
    item: &ValidatedWorkoutItem,
) -> Result<Uuid, AppError> {
    sqlx::query_scalar::<_, Uuid>(INSERT_ITEM_SQL)
        .bind(workout_id)
        .bind(item.position)
        .bind(&item.phase)
        .bind(item.exercise_id.as_deref())
        .bind(item.custom_name.as_deref())
        .bind(item.sets)
        .bind(item.reps)
        .bind(item.duration_seconds)
        .bind(item.rest_seconds)
        .bind(item.target_weight)
        .bind(item.notes.as_deref())
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| map_workout_db_error(e, false))
}

async fn insert_items_tx(
    tx: &mut Transaction<'_, Postgres>,
    workout_id: Uuid,
    items: &[ValidatedWorkoutItem],
) -> Result<(), AppError> {
    for item in items {
        insert_item_tx(tx, workout_id, item).await?;
    }
    Ok(())
}

async fn ensure_items_exercises_active(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    items: &[ValidatedWorkoutItem],
) -> Result<(), AppError> {
    let ids: Vec<String> = items
        .iter()
        .filter_map(|item| item.exercise_id.clone())
        .collect();
    ensure_exercises_active(&mut **tx, user_id, &ids).await
}

#[allow(clippy::too_many_arguments)]
async fn insert_workout_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    date: Option<NaiveDate>,
    title: &str,
    focus: Option<&str>,
    planned_minutes: Option<i16>,
    estimated_minutes: Option<i16>,
    equipment: &[String],
    source: &str,
    coach_notes: Option<&str>,
    user_notes: Option<&str>,
    is_template: bool,
) -> Result<WorkoutRow, AppError> {
    sqlx::query_as::<_, WorkoutRow>(INSERT_WORKOUT_SQL)
        .bind(user_id)
        .bind(date)
        .bind(title)
        .bind(focus)
        .bind(planned_minutes)
        .bind(estimated_minutes)
        .bind(equipment)
        .bind(source)
        .bind(coach_notes)
        .bind(user_notes)
        .bind(is_template)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| map_workout_db_error(e, true))
}

pub async fn create_workout(
    pool: &PgPool,
    user_id: Uuid,
    body: &CreateWorkoutRequest,
) -> Result<WorkoutWithWarnings, AppError> {
    let date = parse_date(&body.date, "date")?;
    let title = require_text(&body.title, MAX_TITLE_LEN, "title")?;
    let focus = normalize_optional_text(body.focus.as_deref(), MAX_TITLE_LEN, "focus")?;
    let planned_minutes = validate_minutes(body.planned_minutes, "planned_minutes")?;
    let estimated_minutes = validate_minutes(body.estimated_minutes, "estimated_minutes")?;
    let equipment = normalize_equipment(body.equipment.as_deref().unwrap_or(&[]))?;
    let source = validate_workout_source(body.source.as_deref())?;
    let coach_notes = normalize_optional_text(
        body.coach_notes.as_deref(),
        MAX_NOTES_LEN,
        "coach_notes",
    )?;
    let user_notes =
        normalize_optional_text(body.user_notes.as_deref(), MAX_NOTES_LEN, "user_notes")?;
    let items = validate_items_shape(body.items.as_deref().unwrap_or(&[]))?;
    let replace = body.replace.unwrap_or(false);

    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let existing = sqlx::query_as::<_, WorkoutRow>(FETCH_EXISTING_DATE_SQL)
        .bind(user_id)
        .bind(date)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if let Some(existing) = existing {
        if !replace {
            return Err(AppError::Conflict(
                "ya existe una rutina para esa fecha; envía replace=true para reemplazarla"
                    .into(),
            ));
        }
        let has_session: bool = sqlx::query_scalar(SESSION_EXISTS_SQL)
            .bind(existing.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if has_session
            || matches!(existing.status.as_str(), "done" | "in_progress")
        {
            return Err(AppError::Conflict(
                "la rutina existente en esa fecha ya tiene una sesión; no se puede reemplazar. Elimínala o usa otra fecha"
                    .into(),
            ));
        }
        sqlx::query(DELETE_WORKOUT_SQL)
            .bind(existing.id)
            .bind(user_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    ensure_items_exercises_active(&mut tx, user_id, &items).await?;
    let row = insert_workout_tx(
        &mut tx,
        user_id,
        Some(date),
        &title,
        focus.as_deref(),
        planned_minutes,
        estimated_minutes,
        &equipment,
        &source,
        coach_notes.as_deref(),
        user_notes.as_deref(),
        false,
    )
    .await?;
    insert_items_tx(&mut tx, row.id, &items).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, row.id).await
}

pub async fn update_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &PatchWorkoutRequest,
) -> Result<WorkoutWithWarnings, AppError> {
    let any_field = body.date.is_some()
        || body.title.is_some()
        || body.focus.is_some()
        || body.planned_minutes.is_some()
        || body.estimated_minutes.is_some()
        || body.equipment.is_some()
        || body.source.is_some()
        || body.coach_notes.is_some()
        || body.user_notes.is_some();
    if !any_field {
        return Err(AppError::Validation(
            "no se enviaron campos a actualizar".into(),
        ));
    }
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let current = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let date = match body.date.as_deref() {
        Some(raw) => {
            if current.is_template {
                return Err(AppError::Validation(
                    "una plantilla no tiene fecha; crea una rutina con POST /api/exercise/templates/{id}/create"
                        .into(),
                ));
            }
            let parsed = parse_date(raw, "date")?;
            let conflict: Option<Uuid> = sqlx::query_scalar(CHECK_DATE_CONFLICT_SQL)
                .bind(user_id)
                .bind(parsed)
                .bind(current.id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|_| AppError::Internal)?;
            if conflict.is_some() {
                return Err(AppError::Conflict(
                    "ya existe otra rutina para esa fecha; elige otra fecha".into(),
                ));
            }
            Some(parsed)
        }
        None => current.date,
    };
    let title = match body.title.as_deref() {
        Some(raw) => require_text(raw, MAX_TITLE_LEN, "title")?,
        None => current.title,
    };
    let focus = match body.focus.as_ref() {
        None => current.focus,
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), MAX_TITLE_LEN, "focus")?
        }
    };
    let planned_minutes = match body.planned_minutes {
        None => current.planned_minutes,
        Some(None) => None,
        Some(Some(v)) => validate_minutes(Some(v), "planned_minutes")?,
    };
    let estimated_minutes = match body.estimated_minutes {
        None => current.estimated_minutes,
        Some(None) => None,
        Some(Some(v)) => validate_minutes(Some(v), "estimated_minutes")?,
    };
    let equipment = match body.equipment.as_deref() {
        Some(values) => normalize_equipment(values)?,
        None => current.equipment,
    };
    let source = match body.source.as_deref() {
        Some(raw) => validate_workout_source(Some(raw))?,
        None => current.source,
    };
    let coach_notes = match body.coach_notes.as_ref() {
        None => current.coach_notes,
        Some(None) => None,
        Some(Some(raw)) => normalize_optional_text(
            Some(raw.as_str()),
            MAX_NOTES_LEN,
            "coach_notes",
        )?,
    };
    let user_notes = match body.user_notes.as_ref() {
        None => current.user_notes,
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), MAX_NOTES_LEN, "user_notes")?
        }
    };
    sqlx::query_as::<_, WorkoutRow>(UPDATE_WORKOUT_SQL)
        .bind(workout_id)
        .bind(user_id)
        .bind(date)
        .bind(&title)
        .bind(focus.as_deref())
        .bind(planned_minutes)
        .bind(estimated_minutes)
        .bind(&equipment)
        .bind(&source)
        .bind(coach_notes.as_deref())
        .bind(user_notes.as_deref())
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| map_workout_db_error(e, true))?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, workout_id).await
}

pub async fn delete_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<(), AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let current = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let open: bool = sqlx::query_scalar(OPEN_SESSION_EXISTS_SQL)
        .bind(current.id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if open {
        return Err(AppError::Conflict(
            "no se puede eliminar una rutina con una sesión activa; termina la sesión o elimínala primero"
                .into(),
        ));
    }
    sqlx::query(DELETE_WORKOUT_SQL)
        .bind(current.id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

pub async fn replace_items(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &ReplaceItemsRequest,
) -> Result<WorkoutWithWarnings, AppError> {
    let items = validate_items_shape(&body.items)?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    ensure_items_exercises_active(&mut tx, user_id, &items).await?;
    sqlx::query(DELETE_ALL_ITEMS_SQL)
        .bind(workout_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    insert_items_tx(&mut tx, workout_id, &items).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, workout_id).await
}

pub async fn add_item(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &WorkoutItemInput,
) -> Result<WorkoutItemWire, AppError> {
    let mut item = validate_workout_item_shape(body, body.position.unwrap_or(0))?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if body.position.is_none() {
        let next: i32 = sqlx::query_scalar(MAX_POSITION_SQL)
            .bind(workout_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        item.position = next;
    } else {
        let taken: bool = sqlx::query_scalar(POSITION_TAKEN_SQL)
            .bind(workout_id)
            .bind(item.position)
            .bind(Uuid::nil())
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if taken {
            return Err(AppError::Validation(format!(
                "position {} ya está ocupada en esta rutina",
                item.position
            )));
        }
    }
    ensure_items_exercises_active(&mut tx, user_id, std::slice::from_ref(&item)).await?;
    let item_id = insert_item_tx(&mut tx, workout_id, &item).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    let row = sqlx::query_as::<_, WorkoutItemRow>(GET_ITEM_SQL)
        .bind(item_id)
        .bind(workout_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::Internal)?;
    item_wire_with_media(pool, user_id, row).await
}

pub async fn patch_item(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    item_id: Uuid,
    body: &PatchWorkoutItemRequest,
) -> Result<WorkoutItemWire, AppError> {
    let any_field = body.position.is_some()
        || body.phase.is_some()
        || body.exercise_id.is_some()
        || body.custom_name.is_some()
        || body.sets.is_some()
        || body.reps.is_some()
        || body.duration_seconds.is_some()
        || body.rest_seconds.is_some()
        || body.target_weight.is_some()
        || body.notes.is_some();
    if !any_field {
        return Err(AppError::Validation(
            "no se enviaron campos a actualizar en el item".into(),
        ));
    }
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let current = sqlx::query_as::<_, ItemCoreRow>(LOCK_ITEM_SQL)
        .bind(item_id)
        .bind(workout_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let position = match body.position {
        Some(value) => {
            if !(0..=100_000).contains(&value) {
                return Err(AppError::Validation(
                    "position debe ser un entero >= 0".into(),
                ));
            }
            let taken: bool = sqlx::query_scalar(POSITION_TAKEN_SQL)
                .bind(workout_id)
                .bind(value)
                .bind(item_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(|_| AppError::Internal)?;
            if taken {
                return Err(AppError::Validation(format!(
                    "position {value} ya está ocupada en esta rutina"
                )));
            }
            value
        }
        None => current.position,
    };
    let phase = match body.phase.as_deref() {
        Some(raw) => validate_phase(Some(raw))?,
        None => current.phase,
    };
    let exercise_id = match body.exercise_id.as_ref() {
        None => current.exercise_id,
        Some(None) => None,
        Some(Some(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
    };
    let custom_name = match body.custom_name.as_ref() {
        None => current.custom_name,
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), MAX_TITLE_LEN, "custom_name")?
        }
    };
    if exercise_id.is_none() && custom_name.is_none() {
        return Err(AppError::Validation(
            "el item debe conservar exercise_id o custom_name".into(),
        ));
    }
    let sets = body.sets.unwrap_or(current.sets);
    if !(1..=50).contains(&sets) {
        return Err(AppError::Validation(
            "sets debe ser un entero entre 1 y 50".into(),
        ));
    }
    let reps = match body.reps {
        None => current.reps,
        Some(None) => None,
        Some(Some(value)) => {
            if !(1..=1000).contains(&value) {
                return Err(AppError::Validation(
                    "reps debe ser un entero entre 1 y 1000".into(),
                ));
            }
            Some(value)
        }
    };
    let duration_seconds = match body.duration_seconds {
        None => current.duration_seconds,
        Some(None) => None,
        Some(Some(value)) => {
            if !(1..=36_000).contains(&value) {
                return Err(AppError::Validation(
                    "duration_seconds debe ser un entero entre 1 y 36000".into(),
                ));
            }
            Some(value)
        }
    };
    if reps.is_none() && duration_seconds.is_none() {
        return Err(AppError::Validation(
            "el item debe conservar reps o duration_seconds".into(),
        ));
    }
    let rest_seconds = match body.rest_seconds {
        Some(value) if (0..=3600).contains(&value) => value,
        Some(_) => {
            return Err(AppError::Validation(
                "rest_seconds debe ser un entero entre 0 y 3600".into(),
            ))
        }
        None => current.rest_seconds,
    };
    let target_weight = match body.target_weight.as_ref() {
        None => current.target_weight,
        Some(None) => None,
        Some(Some(input)) => parse_weight(Some(input), "target_weight")?,
    };
    let notes = match body.notes.as_ref() {
        None => current.notes,
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), 2000, "notes")?
        }
    };
    if let Some(id) = exercise_id.as_deref() {
        ensure_exercises_active(&mut *tx, user_id, &[id.to_string()]).await?;
    }
    sqlx::query(UPDATE_ITEM_SQL)
        .bind(item_id)
        .bind(position)
        .bind(&phase)
        .bind(exercise_id.as_deref())
        .bind(custom_name.as_deref())
        .bind(sets)
        .bind(reps)
        .bind(duration_seconds)
        .bind(rest_seconds)
        .bind(target_weight)
        .bind(notes.as_deref())
        .bind(workout_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| map_workout_db_error(e, false))?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    let row = sqlx::query_as::<_, WorkoutItemRow>(GET_ITEM_SQL)
        .bind(item_id)
        .bind(workout_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::Internal)?;
    item_wire_with_media(pool, user_id, row).await
}

async fn compact_positions_tx(
    tx: &mut Transaction<'_, Postgres>,
    workout_id: Uuid,
) -> Result<(), AppError> {
    let ids = sqlx::query_scalar::<_, Uuid>(ITEM_IDS_BY_POSITION_SQL)
        .bind(workout_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    sqlx::query(BUMP_POSITIONS_SQL)
        .bind(workout_id)
        .execute(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    for (index, id) in ids.iter().enumerate() {
        sqlx::query(SET_POSITION_SQL)
            .bind(id)
            .bind(index as i32)
            .bind(workout_id)
            .execute(&mut **tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    Ok(())
}

pub async fn delete_item(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    item_id: Uuid,
) -> Result<(), AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let result = sqlx::query(DELETE_ITEM_SQL)
        .bind(item_id)
        .bind(workout_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    compact_positions_tx(&mut tx, workout_id).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

pub async fn reorder_items(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &ReorderItemsRequest,
) -> Result<WorkoutWithWarnings, AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let current_ids = sqlx::query_scalar::<_, Uuid>(ITEM_IDS_BY_POSITION_SQL)
        .bind(workout_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let ordered = &body.ordered_item_ids;
    let current_set: std::collections::HashSet<Uuid> = current_ids.iter().copied().collect();
    let ordered_set: std::collections::HashSet<Uuid> = ordered.iter().copied().collect();
    if ordered.len() != ordered_set.len()
        || ordered.len() != current_ids.len()
        || ordered_set != current_set
    {
        return Err(AppError::Validation(
            "ordered_item_ids debe contener exactamente los ids de los items de la rutina, sin duplicados ni ids ajenos".into(),
        ));
    }
    sqlx::query(BUMP_POSITIONS_SQL)
        .bind(workout_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    for (index, id) in ordered.iter().enumerate() {
        sqlx::query(SET_POSITION_SQL)
            .bind(id)
            .bind(index as i32)
            .bind(workout_id)
            .execute(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, workout_id).await
}

pub async fn update_status(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &UpdateWorkoutStatusRequest,
) -> Result<WorkoutWire, AppError> {
    let target = validate_set_status_target(&body.status)?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let current = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if current.is_template {
        return Err(AppError::Validation(
            "las plantillas siempre están en estado planned; crea una rutina para cambiar su estado"
                .into(),
        ));
    }
    if current.status == "done" {
        return Err(AppError::Conflict(
            "la rutina ya está terminada; su estado no se puede cambiar".into(),
        ));
    }
    if current.status == "skipped" {
        return Err(AppError::Conflict(
            "la rutina está omitida; su estado no se puede cambiar; crea o duplica una rutina nueva"
                .into(),
        ));
    }
    if target == "planned" {
        let open: bool = sqlx::query_scalar(OPEN_SESSION_EXISTS_SQL)
            .bind(current.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
        if open {
            return Err(AppError::Conflict(
                "hay una sesión activa; termínala o elimínala antes de volver a planned".into(),
            ));
        }
    }
    let row = sqlx::query_as::<_, WorkoutRow>(UPDATE_WORKOUT_STATUS_SQL)
        .bind(workout_id)
        .bind(user_id)
        .bind(&target)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| map_workout_db_error(e, false))?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_wire(pool, user_id, row).await
}

pub async fn complete_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &WorkoutFeedbackRequest,
) -> Result<WorkoutWire, AppError> {
    let feedback: ValidatedFeedback = validate_feedback(body)?;
    let now = Utc::now();
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let current = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if current.is_template {
        return Err(AppError::Validation(
            "una plantilla no se puede completar; crea una rutina con fecha desde la plantilla"
                .into(),
        ));
    }
    if current.status == "done" {
        tx.commit().await.map_err(|_| AppError::Internal)?;
        return fetch_workout_wire(pool, user_id, workout_id).await;
    }
    let existing_session = lock_session_by_workout_tx(&mut tx, current.id, user_id).await?;
    let completed_at = match existing_session {
        Some(session) => {
            if session.ended_at.is_none() {
                finish_session_record(&mut tx, &session, body, &feedback, now).await?;
                now
            } else {
                session.ended_at.unwrap_or(now)
            }
        }
        None => {
            let current_weight = measurements::latest_weight(&mut *tx, user_id).await?;
            let session_id: Uuid = sqlx::query_scalar(INSERT_QUICK_SESSION_SQL)
                .bind(user_id)
                .bind(current.id)
                .bind(now)
                .bind(feedback.rpe)
                .bind(feedback.energy)
                .bind(feedback.discomfort.as_deref())
                .bind(feedback.notes.as_deref())
                .bind(current_weight)
                .fetch_one(&mut *tx)
                .await
                .map_err(|_| AppError::Internal)?;
            snapshot_planned_sets(&mut tx, session_id, current.id).await?;
            now
        }
    };
    sqlx::query(UPDATE_WORKOUT_DONE_SQL)
        .bind(current.id)
        .bind(user_id)
        .bind(completed_at)
        .bind(&feedback.completed_by)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    fetch_workout_wire(pool, user_id, workout_id).await
}

pub async fn skip_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<WorkoutWire, AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let current = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if current.is_template {
        return Err(AppError::Validation(
            "una plantilla no se puede omitir; solo las rutinas con fecha tienen estado".into(),
        ));
    }
    if current.status == "done" {
        return Err(AppError::Conflict(
            "la rutina ya está terminada; no se puede omitir".into(),
        ));
    }
    if current.status == "skipped" {
        tx.commit().await.map_err(|_| AppError::Internal)?;
        return fetch_workout_wire(pool, user_id, workout_id).await;
    }
    if current.status == "in_progress" {
        return Err(AppError::Conflict(
            "la rutina tiene una sesión activa; termínala antes de omitirla".into(),
        ));
    }
    let has_session: bool = sqlx::query_scalar(SESSION_EXISTS_SQL)
        .bind(current.id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if has_session {
        return Err(AppError::Conflict(
            "la rutina ya tiene una sesión registrada; no se puede omitir".into(),
        ));
    }
    let row = sqlx::query_as::<_, WorkoutRow>(UPDATE_WORKOUT_SKIPPED_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| map_workout_db_error(e, false))?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_wire(pool, user_id, row).await
}

async fn copy_items_tx(
    tx: &mut Transaction<'_, Postgres>,
    source_workout_id: Uuid,
    target_workout_id: Uuid,
) -> Result<(), AppError> {
    let items = sqlx::query_as::<_, CopyItemRow>(COPY_ITEMS_SQL)
        .bind(source_workout_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    for item in items {
        sqlx::query(INSERT_ITEM_SQL)
            .bind(target_workout_id)
            .bind(item.position)
            .bind(&item.phase)
            .bind(item.exercise_id.as_deref())
            .bind(item.custom_name.as_deref())
            .bind(item.sets)
            .bind(item.reps)
            .bind(item.duration_seconds)
            .bind(item.rest_seconds)
            .bind(item.target_weight)
            .bind(item.notes.as_deref())
            .execute(&mut **tx)
            .await
            .map_err(|e| map_workout_db_error(e, false))?;
    }
    Ok(())
}

pub async fn duplicate_workout(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
    body: &DuplicateWorkoutRequest,
) -> Result<WorkoutWithWarnings, AppError> {
    let new_date = parse_date(&body.new_date, "new_date")?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let source = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if source.is_template {
        return Err(AppError::Validation(
            "usa POST /api/exercise/templates/{id}/create con una fecha para crear una rutina desde una plantilla"
                .into(),
        ));
    }
    let occupied: Option<Uuid> = sqlx::query_scalar(CHECK_DATE_OCCUPIED_SQL)
        .bind(user_id)
        .bind(new_date)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if occupied.is_some() {
        return Err(AppError::Conflict(
            "ya existe una rutina para esa fecha; elige otra fecha o bórrala primero".into(),
        ));
    }
    let new_row = insert_workout_tx(
        &mut tx,
        user_id,
        Some(new_date),
        &source.title,
        source.focus.as_deref(),
        source.planned_minutes,
        source.estimated_minutes,
        &source.equipment,
        &source.source,
        source.coach_notes.as_deref(),
        source.user_notes.as_deref(),
        false,
    )
    .await?;
    copy_items_tx(&mut tx, source.id, new_row.id).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, new_row.id).await
}

pub async fn save_as_template(
    pool: &PgPool,
    user_id: Uuid,
    workout_id: Uuid,
) -> Result<WorkoutWithWarnings, AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let source = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if source.is_template {
        return Err(AppError::Conflict(
            "esta rutina ya es una plantilla; edítala o crea una rutina desde ella".into(),
        ));
    }
    let template = insert_workout_tx(
        &mut tx,
        user_id,
        None,
        &source.title,
        source.focus.as_deref(),
        source.planned_minutes,
        source.estimated_minutes,
        &source.equipment,
        &source.source,
        source.coach_notes.as_deref(),
        source.user_notes.as_deref(),
        true,
    )
    .await?;
    copy_items_tx(&mut tx, source.id, template.id).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, template.id).await
}

pub async fn create_from_template(
    pool: &PgPool,
    user_id: Uuid,
    template_id: Uuid,
    date_raw: &str,
) -> Result<WorkoutWithWarnings, AppError> {
    let date = parse_date(date_raw, "date")?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let template = sqlx::query_as::<_, WorkoutRow>(FETCH_WORKOUT_FOR_UPDATE_SQL)
        .bind(template_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if !template.is_template {
        return Err(AppError::NotFound);
    }
    let occupied: Option<Uuid> = sqlx::query_scalar(CHECK_DATE_OCCUPIED_SQL)
        .bind(user_id)
        .bind(date)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if occupied.is_some() {
        return Err(AppError::Conflict(
            "ya existe una rutina para esa fecha; elige otra fecha o bórrala primero".into(),
        ));
    }
    let new_row = insert_workout_tx(
        &mut tx,
        user_id,
        Some(date),
        &template.title,
        template.focus.as_deref(),
        template.planned_minutes,
        template.estimated_minutes,
        &template.equipment,
        "template",
        template.coach_notes.as_deref(),
        template.user_notes.as_deref(),
        false,
    )
    .await?;
    copy_items_tx(&mut tx, template.id, new_row.id).await?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    build_workout_with_warnings(pool, user_id, new_row.id).await
}

// ---------------------------------------------------------------------------
// Context helpers
// ---------------------------------------------------------------------------

pub async fn planned_workouts_between(
    pool: &PgPool,
    user_id: Uuid,
    from_date: NaiveDate,
    to_date: NaiveDate,
) -> Result<Vec<WorkoutWire>, AppError> {
    let rows = sqlx::query_as::<_, WorkoutRow>(CONTEXT_PLANNED_SQL)
        .bind(user_id)
        .bind(from_date)
        .bind(to_date)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(build_workout_wire(pool, user_id, row).await?);
    }
    Ok(out)
}

pub async fn unconfirmed_past(
    pool: &PgPool,
    user_id: Uuid,
    today: NaiveDate,
) -> Result<Vec<WorkoutWire>, AppError> {
    let rows = sqlx::query_as::<_, WorkoutRow>(CONTEXT_UNCONFIRMED_SQL)
        .bind(user_id)
        .bind(today)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(build_workout_wire(pool, user_id, row).await?);
    }
    Ok(out)
}

pub async fn user_notes(
    pool: &PgPool,
    user_id: Uuid,
) -> Result<Vec<ExerciseUserNoteWire>, AppError> {
    let rows = sqlx::query_as::<_, (Uuid, Option<NaiveDate>, String)>(CONTEXT_USER_NOTES_SQL)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(rows
        .into_iter()
        .map(|(workout_id, date, text)| ExerciseUserNoteWire {
            workout_id,
            date,
            text,
        })
        .collect())
}
