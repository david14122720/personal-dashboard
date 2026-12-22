//! Exercise sessions and history service.
//!
//! S13: every session belongs to a workout (`workout_id` required on create);
//! there are no ad-hoc sessions. `workout_sessions.workout_id` stays nullable
//! only so deleting a routine preserves finished history via `ON DELETE SET
//! NULL`.
//!
//! Lifecycle:
//! * `start_session` requires an owned, non-template routine in `planned` or
//!   `in_progress` (not `done`/`skipped`), refuses a second session for the same
//!   routine (409), creates an open session (`ended_at IS NULL`) and moves the
//!   routine to `in_progress`.
//! * `log_set` requires an open session and a `workout_item_id` belonging to
//!   the session's routine. It is idempotent per (item, set_number) thanks to
//!   the partial unique index in migration 0026: the mutable performance
//!   columns are updated while the exercise/muscle snapshot columns written on
//!   first log stay immutable.
//! * `unlog_set` deletes one logged set only from an owned open session and is
//!   idempotent when the set is already absent; closed sessions are rejected
//!   (409) without deleting anything.
//! * `finish_session` rejects an already finished session (409), closes the
//!   open session with a real duration, snapshots planned sets + flags
//!   `quick_complete = true` when no set was logged, and marks the linked
//!   routine `done` with `completed_at`/`completed_by`.
//! * `update_session` corrects feedback and set-log mutable values (reps,
//!   duration, weight, notes) without ever touching snapshot columns.
//! * `delete_session` is the only path that deletes a session (set_logs
//!   cascade); deleting a workout never deletes its sessions.

use std::collections::HashMap;

use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::dates::bogota_date_of;
use crate::exercise::measurements;
use crate::exercise::metrics;
use crate::exercise::models::{
    CreateSessionRequest, PatchSessionRequest, SessionListQuery, SessionRow, SessionSetLogRequest,
    SessionWire, SetLogPatch, SetLogRow, SetLogWire, WorkoutFeedbackRequest,
};
use crate::exercise::snapshots::snapshot_planned_sets;
use crate::exercise::validation::{
    normalize_optional_text, parse_optional_date, parse_weight, validate_energy, validate_feedback,
    validate_optional_weight, validate_rpe, ValidatedFeedback, MAX_DISCOMFORT_LEN,
    MAX_ITEM_NOTES_LEN, MAX_NOTES_LEN,
};

const FETCH_SESSION_SQL: &str = "SELECT s.id, s.user_id, s.workout_id, s.started_at, s.ended_at, s.duration_seconds, s.rpe, s.energy, s.discomfort, s.notes, s.quick_complete, s.weight_kg::float8 AS weight_kg, s.created_at, s.updated_at, w.title AS workout_title, w.focus AS workout_focus, w.date AS workout_date FROM workout_sessions s LEFT JOIN workouts w ON w.id = s.workout_id WHERE s.id=$1 AND s.user_id=$2";

const LOCK_SESSION_SQL: &str = "SELECT id, user_id, workout_id, started_at, ended_at, duration_seconds, rpe, energy, discomfort, notes, quick_complete FROM workout_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE";
const LOCK_SESSION_BY_WORKOUT_SQL: &str = "SELECT id, user_id, workout_id, started_at, ended_at, duration_seconds, rpe, energy, discomfort, notes, quick_complete FROM workout_sessions WHERE workout_id=$1 AND user_id=$2 FOR UPDATE";
const EXISTING_SESSION_FOR_WORKOUT_SQL: &str =
    "SELECT id FROM workout_sessions WHERE workout_id=$1 LIMIT 1";
const LOCK_WORKOUT_FOR_START_SQL: &str =
    "SELECT id, status::text AS status, is_template FROM workouts WHERE id=$1 AND user_id=$2 FOR UPDATE";
const CREATE_SESSION_SQL: &str = "INSERT INTO workout_sessions (user_id, workout_id, started_at, quick_complete) VALUES ($1,$2,now(),FALSE) RETURNING id";
const MARK_WORKOUT_IN_PROGRESS_SQL: &str =
    "UPDATE workouts SET status='in_progress', updated_at=now() WHERE id=$1 AND user_id=$2 AND status='planned'";
const RESET_WORKOUT_PLANNED_SQL: &str =
    "UPDATE workouts SET status='planned', updated_at=now() WHERE id=$1 AND user_id=$2 AND status='in_progress'";
const MARK_WORKOUT_DONE_SQL: &str = "UPDATE workouts SET status='done', completed_at=$3, completed_by=$4::workout_completed_by, updated_at=now() WHERE id=$1 AND user_id=$2";
const LIST_SESSION_LOGS_SQL: &str = "SELECT id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at FROM set_logs WHERE session_id=$1 ORDER BY CASE phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, exercise_name ASC, set_number ASC, created_at ASC";
const LIST_SESSION_LOGS_FOR_SESSIONS_SQL: &str = "SELECT id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at FROM set_logs WHERE session_id = ANY($1::uuid[]) ORDER BY session_id ASC, CASE phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, exercise_name ASC, set_number ASC, created_at ASC";
const LOG_ITEM_SQL: &str = "SELECT wi.id, wi.exercise_id, wi.custom_name, wi.phase::text AS phase, c.name, c.name_es, c.primary_muscles, c.secondary_muscles FROM workout_items wi JOIN workouts w ON w.id=wi.workout_id AND w.user_id=$2 LEFT JOIN exercise_catalog c ON c.id=wi.exercise_id WHERE wi.id=$1 AND wi.workout_id=$3";
const UPSERT_SET_LOG_SQL: &str = "INSERT INTO set_logs (session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, duration_seconds, weight, notes) VALUES ($1,$2,$3,$4,$5,$6,$7::workout_phase,$8,$9,$10,$11,NULL) ON CONFLICT (session_id, workout_item_id, set_number) WHERE workout_item_id IS NOT NULL DO UPDATE SET reps=EXCLUDED.reps, duration_seconds=EXCLUDED.duration_seconds, weight=EXCLUDED.weight, updated_at=now() RETURNING id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at";
const DELETE_SET_LOG_SQL: &str = "DELETE FROM set_logs WHERE session_id=$1 AND workout_item_id=$2 AND set_number=$3";
const COUNT_SESSION_LOGS_SQL: &str = "SELECT COUNT(*) FROM set_logs WHERE session_id=$1";
const UPDATE_SESSION_FINISH_SQL: &str = "UPDATE workout_sessions SET ended_at=$3, duration_seconds=$4, quick_complete=$5, rpe=$6, energy=$7, discomfort=$8, notes=$9, weight_kg=$10, updated_at=now() WHERE id=$1 AND user_id=$2";
const UPDATE_SESSION_FEEDBACK_SQL: &str =
    "UPDATE workout_sessions SET rpe=$3, energy=$4, discomfort=$5, notes=$6, updated_at=now() WHERE id=$1 AND user_id=$2";
const LIST_SESSIONS_SQL: &str = "SELECT s.id, s.user_id, s.workout_id, s.started_at, s.ended_at, s.duration_seconds, s.rpe, s.energy, s.discomfort, s.notes, s.quick_complete, s.weight_kg::float8 AS weight_kg, s.created_at, s.updated_at, w.title AS workout_title, w.focus AS workout_focus, w.date AS workout_date FROM workout_sessions s LEFT JOIN workouts w ON w.id = s.workout_id WHERE s.user_id=$1 AND s.ended_at IS NOT NULL AND ($2::date IS NULL OR (((s.started_at AT TIME ZONE 'UTC') - interval '5 hours')::date) >= $2) AND ($3::date IS NULL OR (((s.started_at AT TIME ZONE 'UTC') - interval '5 hours')::date) <= $3) ORDER BY s.ended_at DESC, s.id DESC";
const RECENT_SESSIONS_SQL: &str = "SELECT s.id, s.user_id, s.workout_id, s.started_at, s.ended_at, s.duration_seconds, s.rpe, s.energy, s.discomfort, s.notes, s.quick_complete, s.weight_kg::float8 AS weight_kg, s.created_at, s.updated_at, w.title AS workout_title, w.focus AS workout_focus, w.date AS workout_date FROM workout_sessions s LEFT JOIN workouts w ON w.id = s.workout_id WHERE s.user_id=$1 AND s.ended_at IS NOT NULL AND (((s.started_at AT TIME ZONE 'UTC') - interval '5 hours')::date) >= $2 ORDER BY s.ended_at DESC, s.id DESC LIMIT 50";
const ALL_FINISHED_SESSIONS_SQL: &str = "SELECT s.id, s.user_id, s.workout_id, s.started_at, s.ended_at, s.duration_seconds, s.rpe, s.energy, s.discomfort, s.notes, s.quick_complete, s.weight_kg::float8 AS weight_kg, s.created_at, s.updated_at, w.title AS workout_title, w.focus AS workout_focus, w.date AS workout_date FROM workout_sessions s LEFT JOIN workouts w ON w.id = s.workout_id WHERE s.user_id=$1 AND s.ended_at IS NOT NULL ORDER BY s.ended_at DESC, s.id DESC";
const LOCK_SET_LOG_BY_ID_SQL: &str = "SELECT id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at FROM set_logs WHERE id=$1 AND session_id=$2 FOR UPDATE";
const LOCK_SET_LOG_BY_KEY_SQL: &str = "SELECT id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at FROM set_logs WHERE session_id=$1 AND workout_item_id=$2 AND set_number=$3 FOR UPDATE";
const UPDATE_SET_LOG_MUTABLE_SQL: &str = "UPDATE set_logs SET reps=$2, duration_seconds=$3, weight=$4, notes=$5, updated_at=now() WHERE id=$1 AND session_id=$6 RETURNING id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at";
const UPSERT_CORRECTION_LOG_SQL: &str = "INSERT INTO set_logs (session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, duration_seconds, weight, notes) VALUES ($1,$2,$3,$4,$5,$6,$7::workout_phase,$8,$9,$10,$11,$12) ON CONFLICT (session_id, workout_item_id, set_number) WHERE workout_item_id IS NOT NULL DO UPDATE SET reps=EXCLUDED.reps, duration_seconds=EXCLUDED.duration_seconds, weight=EXCLUDED.weight, notes=EXCLUDED.notes, updated_at=now() RETURNING id, session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text AS phase, set_number, reps, duration_seconds, weight, notes, created_at, updated_at";
const DELETE_SESSION_SQL: &str = "DELETE FROM workout_sessions WHERE id=$1 AND user_id=$2";
const HISTORY_EXERCISE_LOGS_SQL: &str = "SELECT sl.id, sl.session_id, sl.workout_item_id, sl.exercise_id, sl.exercise_name, sl.primary_muscles, sl.secondary_muscles, sl.phase::text AS phase, sl.set_number, sl.reps, sl.duration_seconds, sl.weight, sl.notes, sl.created_at, sl.updated_at FROM set_logs sl JOIN workout_sessions s ON s.id=sl.session_id WHERE s.user_id=$1 AND s.ended_at IS NOT NULL AND sl.exercise_id=$2 ORDER BY s.ended_at DESC, s.id DESC, CASE sl.phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, sl.exercise_name ASC, sl.set_number ASC";
const HISTORY_MUSCLE_LOGS_SQL: &str = "SELECT sl.id, sl.session_id, sl.workout_item_id, sl.exercise_id, sl.exercise_name, sl.primary_muscles, sl.secondary_muscles, sl.phase::text AS phase, sl.set_number, sl.reps, sl.duration_seconds, sl.weight, sl.notes, sl.created_at, sl.updated_at FROM set_logs sl JOIN workout_sessions s ON s.id=sl.session_id WHERE s.user_id=$1 AND s.ended_at IS NOT NULL AND ($2 = ANY(sl.primary_muscles) OR $2 = ANY(sl.secondary_muscles)) ORDER BY s.ended_at DESC, s.id DESC, CASE sl.phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, sl.exercise_name ASC, sl.set_number ASC";

#[derive(Debug, sqlx::FromRow)]
pub struct LockedSessionRow {
    pub id: Uuid,
    pub user_id: Uuid,
    pub workout_id: Option<Uuid>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub notes: Option<String>,
    pub quick_complete: bool,
}

#[derive(Debug, sqlx::FromRow)]
struct LogItemRow {
    id: Uuid,
    exercise_id: Option<String>,
    custom_name: Option<String>,
    phase: String,
    name: Option<String>,
    name_es: Option<String>,
    primary_muscles: Option<Vec<String>>,
    secondary_muscles: Option<Vec<String>>,
}

#[derive(Debug, sqlx::FromRow)]
struct WorkoutStartRow {
    id: Uuid,
    status: String,
    is_template: bool,
}

pub fn clamp_duration_seconds(started_at: DateTime<Utc>, now: DateTime<Utc>) -> i32 {
    let seconds = (now - started_at).num_seconds();
    seconds.clamp(0, 86_400) as i32
}

fn session_date(rows: &SessionRow) -> NaiveDate {
    bogota_date_of(rows.started_at)
}

async fn fetch_logs(pool: &PgPool, session_id: Uuid) -> Result<Vec<SetLogWire>, AppError> {
    let rows = sqlx::query_as::<_, SetLogRow>(LIST_SESSION_LOGS_SQL)
        .bind(session_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(rows.into_iter().map(SetLogWire::from).collect())
}

/// Batch-load set logs for every session in one query, preserving each
/// session's phase/exercise/set ordering. Missing sessions simply have no key.
pub(crate) async fn fetch_logs_for_sessions(
    pool: &PgPool,
    session_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<SetLogWire>>, AppError> {
    if session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query_as::<_, SetLogRow>(LIST_SESSION_LOGS_FOR_SESSIONS_SQL)
        .bind(session_ids)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut grouped: HashMap<Uuid, Vec<SetLogWire>> = HashMap::new();
    for row in rows {
        let session_id = row.session_id;
        grouped
            .entry(session_id)
            .or_default()
            .push(SetLogWire::from(row));
    }
    Ok(grouped)
}

pub fn session_wire_from_row(row: SessionRow, set_logs: Vec<SetLogWire>) -> SessionWire {
    let total_sets = set_logs.len() as i64;
    SessionWire {
        id: row.id,
        user_id: row.user_id,
        workout_id: row.workout_id,
        started_at: row.started_at,
        ended_at: row.ended_at,
        duration_seconds: row.duration_seconds,
        quick_complete: row.quick_complete,
        rpe: row.rpe,
        energy: row.energy,
        discomfort: row.discomfort,
        notes: row.notes,
        weight_kg: row.weight_kg,
        created_at: row.created_at,
        updated_at: row.updated_at,
        workout_title: row.workout_title,
        workout_focus: row.workout_focus,
        workout_date: row.workout_date,
        set_logs,
        total_sets,
    }
}

pub async fn fetch_session_wire(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<SessionWire, AppError> {
    let row = sqlx::query_as::<_, SessionRow>(FETCH_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let logs = fetch_logs(pool, session_id).await?;
    Ok(session_wire_from_row(row, logs))
}

pub async fn lock_session_by_workout_tx(
    tx: &mut Transaction<'_, Postgres>,
    workout_id: Uuid,
    user_id: Uuid,
) -> Result<Option<LockedSessionRow>, AppError> {
    sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_BY_WORKOUT_SQL)
        .bind(workout_id)
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)
}

pub async fn recent_sessions(
    pool: &PgPool,
    user_id: Uuid,
    from_date: NaiveDate,
) -> Result<Vec<SessionWire>, AppError> {
    let rows = sqlx::query_as::<_, SessionRow>(RECENT_SESSIONS_SQL)
        .bind(user_id)
        .bind(from_date)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let session_ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    let mut logs_by_session = fetch_logs_for_sessions(pool, &session_ids).await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let logs = logs_by_session.remove(&row.id).unwrap_or_default();
        out.push(session_wire_from_row(row, logs));
    }
    Ok(out)
}

pub async fn start_session(
    pool: &PgPool,
    user_id: Uuid,
    body: &CreateSessionRequest,
) -> Result<SessionWire, AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let workout = sqlx::query_as::<_, WorkoutStartRow>(LOCK_WORKOUT_FOR_START_SQL)
        .bind(body.workout_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if workout.is_template {
        return Err(AppError::Validation(
            "una plantilla no admite sesión; crea primero una rutina con fecha desde la plantilla"
                .into(),
        ));
    }
    if workout.status == "done" || workout.status == "skipped" {
        return Err(AppError::Conflict(format!(
            "no se puede iniciar una sesión en una rutina {}; usa una rutina planned o crea una nueva",
            workout.status
        )));
    }
    let existing: Option<Uuid> = sqlx::query_scalar(EXISTING_SESSION_FOR_WORKOUT_SQL)
        .bind(workout.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if existing.is_some() {
        return Err(AppError::Conflict(
            "ya existe una sesión para esta rutina; una rutina solo admite una sesión".into(),
        ));
    }
    let session_id: Uuid = sqlx::query_scalar(CREATE_SESSION_SQL)
        .bind(user_id)
        .bind(workout.id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    sqlx::query(MARK_WORKOUT_IN_PROGRESS_SQL)
        .bind(workout.id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    fetch_session_wire(pool, user_id, session_id).await
}

pub async fn log_set(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
    body: &SessionSetLogRequest,
) -> Result<SetLogWire, AppError> {
    if body.set_number < 1 || body.set_number > 100 {
        return Err(AppError::Validation(
            "set_number debe ser un entero entre 1 y 100".into(),
        ));
    }
    if let Some(reps) = body.reps {
        if !(1..=1000).contains(&reps) {
            return Err(AppError::Validation(
                "reps debe ser un entero entre 1 y 1000".into(),
            ));
        }
    }
    if let Some(duration) = body.duration_seconds {
        if !(1..=36_000).contains(&duration) {
            return Err(AppError::Validation(
                "duration_seconds debe ser un entero entre 1 y 36000".into(),
            ));
        }
    }
    if body.reps.is_none() && body.duration_seconds.is_none() {
        return Err(AppError::Validation(
            "debes indicar reps o duration_seconds para registrar una serie".into(),
        ));
    }
    let weight = parse_weight(body.weight.as_ref(), "weight")?;

    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let session = sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if session.ended_at.is_some() {
        return Err(AppError::Conflict(
            "la sesión ya está terminada; usa PATCH /api/exercise/sessions/{id} para corregir series"
                .into(),
        ));
    }
    let workout_id = session.workout_id.ok_or_else(|| {
        AppError::Conflict(
            "la sesión no está vinculada a una rutina; no se pueden registrar series".into(),
        )
    })?;
    let item = sqlx::query_as::<_, LogItemRow>(LOG_ITEM_SQL)
        .bind(body.workout_item_id)
        .bind(user_id)
        .bind(workout_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or_else(|| {
            AppError::Validation(
                "workout_item_id no pertenece a la rutina de esta sesión".into(),
            )
        })?;
    let snapshot_name = item
        .name_es
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or(item.name)
        .or(item.custom_name)
        .unwrap_or_else(|| "Ejercicio".to_string());
    let primary = item.primary_muscles.unwrap_or_default();
    let secondary = item.secondary_muscles.unwrap_or_default();
    let row = sqlx::query_as::<_, SetLogRow>(UPSERT_SET_LOG_SQL)
        .bind(session_id)
        .bind(item.id)
        .bind(item.exercise_id.as_deref())
        .bind(&snapshot_name)
        .bind(&primary)
        .bind(&secondary)
        .bind(&item.phase)
        .bind(body.set_number)
        .bind(body.reps)
        .bind(body.duration_seconds)
        .bind(weight)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| map_db_error(e, "no se pudo registrar la serie"))?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(SetLogWire::from(row))
}

pub async fn unlog_set(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
    workout_item_id: Uuid,
    set_number: i16,
) -> Result<(), AppError> {
    if !(1..=100).contains(&set_number) {
        return Err(AppError::Validation(
            "set_number debe ser un entero entre 1 y 100".into(),
        ));
    }
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let session = sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if session.ended_at.is_some() {
        return Err(AppError::Conflict(
            "la sesión ya está terminada; no se pueden desmarcar series".into(),
        ));
    }
    sqlx::query(DELETE_SET_LOG_SQL)
        .bind(session_id)
        .bind(workout_item_id)
        .bind(set_number)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

/// Close and update a locked session (shared by `finish_session` and
/// `workout_complete`). Snapshots planned sets + sets quick_complete when no
/// set_log exists. Returns `(duration_seconds, quick_complete)`.
#[allow(clippy::too_many_arguments)]
pub async fn finish_session_record(
    tx: &mut Transaction<'_, Postgres>,
    session: &LockedSessionRow,
    body: &WorkoutFeedbackRequest,
    feedback: &ValidatedFeedback,
    now: DateTime<Utc>,
) -> Result<(i32, bool), AppError> {
    let logged: i64 = sqlx::query_scalar(COUNT_SESSION_LOGS_SQL)
        .bind(session.id)
        .fetch_one(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut quick = session.quick_complete;
    if logged == 0 {
        if let Some(workout_id) = session.workout_id {
            snapshot_planned_sets(tx, session.id, workout_id).await?;
        }
        quick = true;
    }
    let duration = clamp_duration_seconds(session.started_at, now);
    let current_weight = measurements::latest_weight(&mut **tx, session.user_id).await?;
    let rpe = if body.rpe.is_some() {
        feedback.rpe
    } else {
        session.rpe
    };
    let energy = if body.energy.is_some() {
        feedback.energy
    } else {
        session.energy
    };
    let discomfort = if body.discomfort.is_some() {
        feedback.discomfort.clone()
    } else {
        session.discomfort.clone()
    };
    let notes = if body.notes.is_some() {
        feedback.notes.clone()
    } else {
        session.notes.clone()
    };
    sqlx::query(UPDATE_SESSION_FINISH_SQL)
        .bind(session.id)
        .bind(session.user_id)
        .bind(now)
        .bind(duration)
        .bind(quick)
        .bind(rpe)
        .bind(energy)
        .bind(discomfort.as_deref())
        .bind(notes.as_deref())
        .bind(current_weight)
        .execute(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok((duration, quick))
}

pub async fn finish_session(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
    body: &WorkoutFeedbackRequest,
) -> Result<SessionWire, AppError> {
    let feedback = validate_feedback(body)?;
    let now = Utc::now();
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let session = sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if session.ended_at.is_some() {
        return Err(AppError::Conflict(
            "la sesión ya está terminada; usa PATCH /api/exercise/sessions/{id} para corregirla"
                .into(),
        ));
    }
    finish_session_record(&mut tx, &session, body, &feedback, now).await?;
    if let Some(workout_id) = session.workout_id {
        sqlx::query(MARK_WORKOUT_DONE_SQL)
            .bind(workout_id)
            .bind(user_id)
            .bind(now)
            .bind(&feedback.completed_by)
            .execute(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    fetch_session_wire(pool, user_id, session_id).await
}

pub async fn list_sessions(
    pool: &PgPool,
    user_id: Uuid,
    query: &SessionListQuery,
) -> Result<Vec<SessionWire>, AppError> {
    let from = parse_optional_date(query.from.as_deref(), "from")?;
    let to = parse_optional_date(query.to.as_deref(), "to")?;
    if let (Some(from), Some(to)) = (from, to) {
        if from > to {
            return Err(AppError::Validation(
                "from debe ser anterior o igual a to".into(),
            ));
        }
    }
    let rows = sqlx::query_as::<_, SessionRow>(LIST_SESSIONS_SQL)
        .bind(user_id)
        .bind(from)
        .bind(to)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let session_ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    let mut logs_by_session = fetch_logs_for_sessions(pool, &session_ids).await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let logs = logs_by_session.remove(&row.id).unwrap_or_default();
        out.push(session_wire_from_row(row, logs));
    }
    Ok(out)
}

pub async fn get_session(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<SessionWire, AppError> {
    fetch_session_wire(pool, user_id, session_id).await
}

fn patch_has_fields(body: &PatchSessionRequest) -> bool {
    body.rpe.is_some()
        || body.energy.is_some()
        || body.discomfort.is_some()
        || body.notes.is_some()
        || body
            .set_logs
            .as_ref()
            .is_some_and(|logs| !logs.is_empty())
}

async fn apply_feedback_patch(
    tx: &mut Transaction<'_, Postgres>,
    session: &LockedSessionRow,
    body: &PatchSessionRequest,
) -> Result<(Option<i16>, Option<i16>, Option<String>, Option<String>), AppError> {
    let rpe = match body.rpe {
        None => session.rpe,
        Some(None) => None,
        Some(Some(value)) => Some(validate_rpe(Some(value))?.unwrap()),
    };
    let energy = match body.energy {
        None => session.energy,
        Some(None) => None,
        Some(Some(value)) => Some(validate_energy(Some(value))?.unwrap()),
    };
    let discomfort = match body.discomfort.as_ref() {
        None => session.discomfort.clone(),
        Some(None) => None,
        Some(Some(raw)) => normalize_optional_text(
            Some(raw.as_str()),
            MAX_DISCOMFORT_LEN,
            "discomfort",
        )?,
    };
    let notes = match body.notes.as_ref() {
        None => session.notes.clone(),
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), MAX_NOTES_LEN, "notes")?
        }
    };
    sqlx::query(UPDATE_SESSION_FEEDBACK_SQL)
        .bind(session.id)
        .bind(session.user_id)
        .bind(rpe)
        .bind(energy)
        .bind(discomfort.as_deref())
        .bind(notes.as_deref())
        .execute(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok((rpe, energy, discomfort, notes))
}

async fn apply_set_log_correction(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    session: &LockedSessionRow,
    patch: &SetLogPatch,
) -> Result<(), AppError> {
    if let Some(Some(value)) = patch.reps {
        if !(1..=1000).contains(&value) {
            return Err(AppError::Validation(
                "reps debe ser un entero entre 1 y 1000".into(),
            ));
        }
    }
    if let Some(Some(value)) = patch.duration_seconds {
        if !(1..=36_000).contains(&value) {
            return Err(AppError::Validation(
                "duration_seconds debe ser un entero entre 1 y 36000".into(),
            ));
        }
    }
    let patch_weight = match patch.weight.as_ref() {
        None => None,
        Some(None) => Some(None),
        Some(Some(input)) => Some(validate_optional_weight(Some(input.clone()), "weight")?),
    };
    let patch_notes: Option<Option<String>> = match patch.notes.as_ref() {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => Some(normalize_optional_text(
            Some(raw.as_str()),
            MAX_ITEM_NOTES_LEN,
            "notes",
        )?),
    };

    if let Some(id) = patch.id {
        let existing = sqlx::query_as::<_, SetLogRow>(LOCK_SET_LOG_BY_ID_SQL)
            .bind(id)
            .bind(session.id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|_| AppError::Internal)?
            .ok_or_else(|| {
                AppError::Validation(
                    "set_logs[].id no pertenece a esta sesión".into(),
                )
            })?;
        let reps = match patch.reps {
            None => existing.reps,
            Some(None) => None,
            Some(Some(v)) => Some(v),
        };
        let duration_seconds = match patch.duration_seconds {
            None => existing.duration_seconds,
            Some(None) => None,
            Some(Some(v)) => Some(v),
        };
        let weight = match patch_weight {
            None => existing.weight,
            Some(v) => v,
        };
        let notes = match patch_notes {
            None => existing.notes,
            Some(v) => v,
        };
        if reps.is_none() && duration_seconds.is_none() {
            return Err(AppError::Validation(
                "cada serie debe conservar reps o duration_seconds".into(),
            ));
        }
        sqlx::query(UPDATE_SET_LOG_MUTABLE_SQL)
            .bind(existing.id)
            .bind(reps)
            .bind(duration_seconds)
            .bind(weight)
            .bind(notes.as_deref())
            .bind(session.id)
            .execute(&mut **tx)
            .await
            .map_err(|_| AppError::Internal)?;
        return Ok(());
    }

    let workout_item_id = patch.workout_item_id.ok_or_else(|| {
        AppError::Validation(
            "cada corrección de set_logs debe indicar id, o workout_item_id + set_number"
                .into(),
        )
    })?;
    let set_number = patch.set_number.ok_or_else(|| {
        AppError::Validation("set_number es obligatorio cuando no se envía set_logs[].id".into())
    })?;
    if !(1..=100).contains(&set_number) {
        return Err(AppError::Validation(
            "set_number debe ser un entero entre 1 y 100".into(),
        ));
    }
    let existing = sqlx::query_as::<_, SetLogRow>(LOCK_SET_LOG_BY_KEY_SQL)
        .bind(session.id)
        .bind(workout_item_id)
        .bind(set_number)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if let Some(existing) = existing {
        let reps = match patch.reps {
            None => existing.reps,
            Some(None) => None,
            Some(Some(v)) => Some(v),
        };
        let duration_seconds = match patch.duration_seconds {
            None => existing.duration_seconds,
            Some(None) => None,
            Some(Some(v)) => Some(v),
        };
        let weight = match patch_weight {
            None => existing.weight,
            Some(v) => v,
        };
        let notes = match patch_notes {
            None => existing.notes,
            Some(v) => v,
        };
        if reps.is_none() && duration_seconds.is_none() {
            return Err(AppError::Validation(
                "cada serie debe conservar reps o duration_seconds".into(),
            ));
        }
        sqlx::query(UPDATE_SET_LOG_MUTABLE_SQL)
            .bind(existing.id)
            .bind(reps)
            .bind(duration_seconds)
            .bind(weight)
            .bind(notes.as_deref())
            .bind(session.id)
            .execute(&mut **tx)
            .await
            .map_err(|_| AppError::Internal)?;
        return Ok(());
    }

    let workout_id = session.workout_id.ok_or_else(|| {
        AppError::Conflict(
            "la sesión no está vinculada a una rutina; no se pueden añadir series".into(),
        )
    })?;
    let item = sqlx::query_as::<_, LogItemRow>(LOG_ITEM_SQL)
        .bind(workout_item_id)
        .bind(user_id)
        .bind(workout_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or_else(|| {
            AppError::Validation(
                "workout_item_id no pertenece a la rutina de esta sesión".into(),
            )
        })?;
    let reps = match patch.reps {
        None => None,
        Some(None) => None,
        Some(Some(v)) => Some(v),
    };
    let duration_seconds = match patch.duration_seconds {
        None => None,
        Some(None) => None,
        Some(Some(v)) => Some(v),
    };
    if reps.is_none() && duration_seconds.is_none() {
        return Err(AppError::Validation(
            "una serie nueva debe indicar reps o duration_seconds".into(),
        ));
    }
    let weight = patch_weight.unwrap_or_default();
    let notes = patch_notes.unwrap_or_default();
    let snapshot_name = item
        .name_es
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or(item.name)
        .or(item.custom_name)
        .unwrap_or_else(|| "Ejercicio".to_string());
    let primary = item.primary_muscles.unwrap_or_default();
    let secondary = item.secondary_muscles.unwrap_or_default();
    sqlx::query(UPSERT_CORRECTION_LOG_SQL)
        .bind(session.id)
        .bind(item.id)
        .bind(item.exercise_id.as_deref())
        .bind(&snapshot_name)
        .bind(&primary)
        .bind(&secondary)
        .bind(&item.phase)
        .bind(set_number)
        .bind(reps)
        .bind(duration_seconds)
        .bind(weight)
        .bind(notes.as_deref())
        .execute(&mut **tx)
        .await
        .map_err(|e| map_db_error(e, "no se pudo añadir la serie corregida"))?;
    Ok(())
}

pub async fn patch_session(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
    body: &PatchSessionRequest,
) -> Result<SessionWire, AppError> {
    if !patch_has_fields(body) {
        return Err(AppError::Validation(
            "envía al menos un campo a corregir (rpe, energy, discomfort, notes o set_logs)"
                .into(),
        ));
    }
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let session = sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    apply_feedback_patch(&mut tx, &session, body).await?;
    if let Some(patches) = body.set_logs.as_ref() {
        for patch in patches {
            apply_set_log_correction(&mut tx, user_id, &session, patch).await?;
        }
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    fetch_session_wire(pool, user_id, session_id).await
}

pub async fn delete_session(
    pool: &PgPool,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<(), AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let session = sqlx::query_as::<_, LockedSessionRow>(LOCK_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    if session.ended_at.is_none() {
        if let Some(workout_id) = session.workout_id {
            sqlx::query(RESET_WORKOUT_PLANNED_SQL)
                .bind(workout_id)
                .bind(user_id)
                .execute(&mut *tx)
                .await
                .map_err(|_| AppError::Internal)?;
        }
    }
    sqlx::query(DELETE_SESSION_SQL)
        .bind(session_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

fn map_db_error(error: sqlx::Error, context: &str) -> AppError {
    if let sqlx::Error::Database(db) = &error {
        match db.code().as_deref() {
            Some("23505") => {
                return AppError::Conflict(format!("{context}: ya existe un registro con esos datos"));
            }
            Some("23503") | Some("23514") | Some("22P02") => {
                return AppError::Validation(format!("{context}: datos inválidos"));
            }
            _ => {}
        }
    }
    AppError::Internal
}

// ---------------------------------------------------------------------------
// History (snapshot-based; includes quick_complete sessions)
// ---------------------------------------------------------------------------

fn history_entry(
    session: &SessionRow,
    logs: Vec<SetLogRow>,
) -> Value {
    let best = metrics::best_set_snapshot(
        logs.iter()
            .map(|row| (row.reps, row.duration_seconds, row.weight)),
    );
    let total_sets = logs.len() as i64;
    let date = session_date(session);
    let set_logs: Vec<SetLogWire> = logs.into_iter().map(SetLogWire::from).collect();
    json!({
        "session_id": session.id,
        "workout_id": session.workout_id,
        "date": date,
        "started_at": session.started_at,
        "ended_at": session.ended_at,
        "quick_complete": session.quick_complete,
        "rpe": session.rpe,
        "energy": session.energy,
        "discomfort": session.discomfort,
        "notes": session.notes,
        "weight_kg": session.weight_kg,
        "workout_title": session.workout_title,
        "workout_focus": session.workout_focus,
        "sets": set_logs,
        "best_set": best,
        "total_sets": total_sets,
    })
}

async fn history_sessions_map(
    pool: &PgPool,
    user_id: Uuid,
) -> Result<HashMap<Uuid, SessionRow>, AppError> {
    let rows = sqlx::query_as::<_, SessionRow>(ALL_FINISHED_SESSIONS_SQL)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(rows.into_iter().map(|row| (row.id, row)).collect())
}

pub async fn history_by_exercise(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
) -> Result<Value, AppError> {
    let id = exercise_id.trim();
    if id.is_empty() || id.chars().count() > 200 || id.contains('\0') {
        return Err(AppError::Validation(
            "exercise_id debe ser un id de catálogo válido".into(),
        ));
    }
    let logs = sqlx::query_as::<_, SetLogRow>(HISTORY_EXERCISE_LOGS_SQL)
        .bind(user_id)
        .bind(id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let sessions = history_sessions_map(pool, user_id).await?;
    let mut order: Vec<Uuid> = Vec::new();
    let mut grouped: HashMap<Uuid, Vec<SetLogRow>> = HashMap::new();
    for row in logs {
        if !grouped.contains_key(&row.session_id) {
            order.push(row.session_id);
        }
        grouped.entry(row.session_id).or_default().push(row);
    }
    let mut entries = Vec::new();
    let mut last_done: Option<NaiveDate> = None;
    let mut exercise_name: Option<String> = None;
    let mut total_sets = 0i64;
    for session_id in order {
        let Some(session) = sessions.get(&session_id) else {
            continue;
        };
        let rows = grouped.remove(&session_id).unwrap_or_default();
        if exercise_name.is_none() {
            exercise_name = rows.first().map(|row| row.exercise_name.clone());
        }
        let date = session_date(session);
        if last_done.is_none() {
            last_done = Some(date);
        }
        total_sets += rows.len() as i64;
        entries.push(history_entry(session, rows));
    }
    Ok(json!({
        "exercise_id": id,
        "exercise_name": exercise_name,
        "last_done": last_done,
        "count": entries.len(),
        "total_sets": total_sets,
        "sessions": entries,
    }))
}

pub async fn history_by_muscle(
    pool: &PgPool,
    user_id: Uuid,
    muscle: &str,
) -> Result<Value, AppError> {
    let token = muscle.trim().to_lowercase();
    if token.is_empty() || token.len() > 64 || token.contains('\0') {
        return Err(AppError::Validation(
            "muscle debe ser un token de músculo válido".into(),
        ));
    }
    let logs = sqlx::query_as::<_, SetLogRow>(HISTORY_MUSCLE_LOGS_SQL)
        .bind(user_id)
        .bind(&token)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let sessions = history_sessions_map(pool, user_id).await?;
    let mut order: Vec<Uuid> = Vec::new();
    let mut grouped: HashMap<Uuid, Vec<SetLogRow>> = HashMap::new();
    for row in logs {
        if !grouped.contains_key(&row.session_id) {
            order.push(row.session_id);
        }
        grouped.entry(row.session_id).or_default().push(row);
    }
    let mut entries = Vec::new();
    let mut last_done: Option<NaiveDate> = None;
    let mut total_sets = 0i64;
    for session_id in order {
        let Some(session) = sessions.get(&session_id) else {
            continue;
        };
        let rows = grouped.remove(&session_id).unwrap_or_default();
        let date = session_date(session);
        if last_done.is_none() {
            last_done = Some(date);
        }
        total_sets += rows.len() as i64;
        entries.push(history_entry(session, rows));
    }
    Ok(json!({
        "muscle": token,
        "last_done": last_done,
        "count": entries.len(),
        "total_sets": total_sets,
        "sessions": entries,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Duration;

    use axum::{
        body::Body,
        http::{Method, Request, StatusCode},
        Router,
    };
    use tower::ServiceExt;

    use crate::api_rate_limit::ApiRateLimiter;
    use crate::auth::rate_limit::LoginRateLimiter;
    use crate::exercise::dates::{add_days, today_bogota};
    use crate::state::AppState;

    fn day(offset: i64) -> String {
        add_days(today_bogota(), offset)
            .format("%Y-%m-%d")
            .to_string()
    }

    fn test_pool() -> Option<PgPool> {
        let url = std::env::var("DATABASE_URL").ok()?;
        Some(PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    fn test_app(pool: &PgPool) -> Router {
        let state = AppState {
            pool: pool.clone(),
            session_ttl_hours: 24,
            rate_limiter: Arc::new(LoginRateLimiter::new()),
        };
        crate::assemble(
            state,
            None,
            crate::api_routes(),
            Duration::from_secs(15),
            ApiRateLimiter::for_tests(
                100_000,
                crate::api_rate_limit::WINDOW,
                Arc::new(std::time::Instant::now),
            ),
        )
    }

    async fn seed_user(pool: &PgPool) -> (Uuid, String) {
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("sessions-test-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("sessions test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let token = crate::auth::tokens::generate_token();
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(crate::auth::tokens::hash_token(&token))
        .execute(pool)
        .await
        .expect("seed session");
        (user_id, token)
    }

    async fn cleanup_user(pool: &PgPool, user_id: Uuid) {
        let _ = sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(user_id)
            .execute(pool)
            .await;
    }

    async fn call(
        app: &Router,
        token: Option<&str>,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method.clone())
            .uri(format!("/api{path}"));
        if let Some(token) = token {
            builder = builder.header("authorization", format!("Bearer {token}"));
        }
        let body = match body {
            Some(value) => {
                builder = builder.header("content-type", "application/json");
                Body::from(value.to_string())
            }
            None => {
                if matches!(method, Method::POST | Method::PATCH | Method::PUT) {
                    builder = builder.header("content-type", "application/json");
                    Body::from("{}")
                } else {
                    Body::empty()
                }
            }
        };
        let response = app
            .clone()
            .oneshot(builder.body(body).expect("request builds"))
            .await
            .expect("router answers");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .expect("read body");
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, value)
    }

    async fn seed_open_session(app: &Router, token: &str) -> (String, String, String) {
        let (status, exercise) = call(
            app,
            Some(token),
            Method::POST,
            "/exercise/catalog",
            Some(json!({
                "name": "Press",
                "level": "beginner",
                "equipment": [],
                "primary_muscles": ["Chest"],
                "secondary_muscles": ["Triceps"],
                "instructions": ["Paso 1"]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "create exercise: {exercise}");
        let exercise_id = exercise["id"].as_str().unwrap().to_string();
        let (status, workout) = call(
            app,
            Some(token),
            Method::POST,
            "/exercise/workouts",
            Some(json!({
                "date": day(0),
                "title": "Press day",
                "items": [{
                    "position": 0,
                    "phase": "main",
                    "exercise_id": exercise_id,
                    "sets": 2,
                    "reps": 8,
                    "target_weight": "10"
                }]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "create workout: {workout}");
        let workout_id = workout["id"].as_str().unwrap().to_string();
        let item_id = workout["items"][0]["id"].as_str().unwrap().to_string();
        let (status, session) = call(
            app,
            Some(token),
            Method::POST,
            "/exercise/sessions",
            Some(json!({"workout_id": workout_id})),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "start session: {session}");
        let session_id = session["id"].as_str().unwrap().to_string();
        (exercise_id, item_id, session_id)
    }

    async fn log_set(
        app: &Router,
        token: &str,
        session_id: &str,
        item_id: &str,
        set_number: i16,
    ) {
        let (status, log) = call(
            app,
            Some(token),
            Method::PUT,
            &format!("/exercise/sessions/{session_id}/sets"),
            Some(json!({
                "workout_item_id": item_id,
                "set_number": set_number,
                "reps": 8
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "log set {set_number}: {log}");
    }

    #[tokio::test]
    async fn unlog_set_removes_open_set_is_idempotent_and_persists_into_history() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP unlog_set_removes_open_set_is_idempotent_and_persists_into_history: no DATABASE_URL"
            );
            return;
        };
        let (user_id, token) = seed_user(&pool).await;
        let app = test_app(&pool);
        let (exercise_id, item_id, session_id) = seed_open_session(&app, &token).await;
        log_set(&app, &token, &session_id, &item_id, 1).await;
        log_set(&app, &token, &session_id, &item_id, 2).await;

        let delete_path = format!("/exercise/sessions/{session_id}/sets/{item_id}/1");
        let (status, body) = call(&app, Some(&token), Method::DELETE, &delete_path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "unlog set: {body}");
        assert!(body.is_null());

        let (status, session) = call(
            &app,
            Some(&token),
            Method::GET,
            &format!("/exercise/sessions/{session_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{session}");
        let logs = session["set_logs"].as_array().unwrap();
        assert_eq!(logs.len(), 1, "deleted set must leave GET session: {session}");
        assert_eq!(logs[0]["set_number"], 2);
        assert_eq!(session["total_sets"], 1);

        // Repeating the unlog is idempotent (204) and changes nothing else.
        let (status, body) = call(&app, Some(&token), Method::DELETE, &delete_path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "repeat unlog: {body}");
        let (_, session_again) = call(
            &app,
            Some(&token),
            Method::GET,
            &format!("/exercise/sessions/{session_id}"),
            None,
        )
        .await;
        assert_eq!(session_again["set_logs"].as_array().unwrap().len(), 1);

        // The removed set must not come back when the session is finished.
        let (status, _) = call(
            &app,
            Some(&token),
            Method::POST,
            &format!("/exercise/sessions/{session_id}/finish"),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, history) = call(
            &app,
            Some(&token),
            Method::GET,
            &format!("/exercise/history/by-exercise/{exercise_id}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{history}");
        assert_eq!(history["total_sets"], 1, "{history}");
        let history_sets = history["sessions"][0]["sets"].as_array().unwrap();
        assert_eq!(history_sets.len(), 1);
        assert_eq!(history_sets[0]["set_number"], 2);

        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn unlog_set_rejects_closed_session_without_deleting() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP unlog_set_rejects_closed_session_without_deleting: no DATABASE_URL");
            return;
        };
        let (user_id, token) = seed_user(&pool).await;
        let app = test_app(&pool);
        let (_, item_id, session_id) = seed_open_session(&app, &token).await;
        log_set(&app, &token, &session_id, &item_id, 1).await;
        let (status, _) = call(
            &app,
            Some(&token),
            Method::POST,
            &format!("/exercise/sessions/{session_id}/finish"),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, err) = call(
            &app,
            Some(&token),
            Method::DELETE,
            &format!("/exercise/sessions/{session_id}/sets/{item_id}/1"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{err}");
        assert_eq!(err["error"]["code"], "CONFLICT");

        let (_, session) = call(
            &app,
            Some(&token),
            Method::GET,
            &format!("/exercise/sessions/{session_id}"),
            None,
        )
        .await;
        assert_eq!(
            session["set_logs"].as_array().unwrap().len(),
            1,
            "finished session must keep its set: {session}"
        );
        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn unlog_set_foreign_user_cannot_delete_and_validation_preserves_row() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP unlog_set_foreign_user_cannot_delete_and_validation_preserves_row: no DATABASE_URL"
            );
            return;
        };
        let (owner_id, owner_token) = seed_user(&pool).await;
        let (other_id, other_token) = seed_user(&pool).await;
        let app = test_app(&pool);
        let (_, item_id, session_id) = seed_open_session(&app, &owner_token).await;
        log_set(&app, &owner_token, &session_id, &item_id, 1).await;

        let path = format!("/exercise/sessions/{session_id}/sets/{item_id}/1");

        // Unauthenticated delete is rejected before the handler touches the DB.
        let (status, err) = call(&app, None, Method::DELETE, &path, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{err}");

        // A different user gets 404 (never leaks existence) and cannot delete.
        let (status, err) = call(&app, Some(&other_token), Method::DELETE, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{err}");
        assert_eq!(err["error"]["code"], "NOT_FOUND");

        // Out-of-range set numbers are 422 and leave the row intact.
        for set_number in [0, 101] {
            let invalid = format!(
                "/exercise/sessions/{session_id}/sets/{item_id}/{set_number}"
            );
            let (status, err) = call(&app, Some(&owner_token), Method::DELETE, &invalid, None).await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
            assert_eq!(err["error"]["code"], "VALIDATION_ERROR");
        }

        // Non-UUID path segments are rejected by the Path extractor.
        let (status, _) = call(
            &app,
            Some(&owner_token),
            Method::DELETE,
            &format!("/exercise/sessions/not-a-uuid/sets/{item_id}/1"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // The owner's row is still present after all the rejected attempts.
        let (_, session) = call(
            &app,
            Some(&owner_token),
            Method::GET,
            &format!("/exercise/sessions/{session_id}"),
            None,
        )
        .await;
        assert_eq!(
            session["set_logs"].as_array().unwrap().len(),
            1,
            "foreign/validation failures must not delete the owner's set: {session}"
        );

        cleanup_user(&pool, owner_id).await;
        cleanup_user(&pool, other_id).await;
    }
    async fn insert_test_workout(
        pool: &PgPool,
        user_id: Uuid,
        id: Uuid,
        date: NaiveDate,
        title: &str,
        status: &str,
    ) {
        sqlx::query(
            "INSERT INTO workouts (id, user_id, date, title, status, source) VALUES ($1,$2,$3,$4,$5::workout_status,'manual')",
        )
        .bind(id)
        .bind(user_id)
        .bind(date)
        .bind(title)
        .bind(status)
        .execute(pool)
        .await
        .expect("insert session test workout");
    }

    async fn insert_test_session(
        pool: &PgPool,
        user_id: Uuid,
        id: Uuid,
        workout_id: Uuid,
        started_at: DateTime<Utc>,
        ended_at: Option<DateTime<Utc>>,
    ) {
        sqlx::query(
            "INSERT INTO workout_sessions (id, user_id, workout_id, started_at, ended_at, duration_seconds, quick_complete) VALUES ($1,$2,$3,$4,$5,$6,false)",
        )
        .bind(id)
        .bind(user_id)
        .bind(workout_id)
        .bind(started_at)
        .bind(ended_at)
        .bind(ended_at.map(|_| 3600))
        .execute(pool)
        .await
        .expect("insert session test session");
    }

    async fn insert_test_log(
        pool: &PgPool,
        session_id: Uuid,
        name: &str,
        phase: &str,
        set_number: i16,
        notes: Option<&str>,
    ) {
        sqlx::query(
            "INSERT INTO set_logs (session_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, weight, notes) VALUES ($1,$2,ARRAY['Chest'],ARRAY['Triceps'],$3::workout_phase,$4,8,20.00,$5)",
        )
        .bind(session_id)
        .bind(name)
        .bind(phase)
        .bind(set_number)
        .bind(notes)
        .execute(pool)
        .await
        .expect("insert session test set log");
    }

    #[tokio::test]
    async fn batched_logs_preserve_session_and_set_order_for_recent_and_list() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP batched_logs_preserve_session_and_set_order_for_recent_and_list: no DATABASE_URL");
            return;
        };
        let (user_id, _) = seed_user(&pool).await;
        let (other_id, _) = seed_user(&pool).await;
        let today = today_bogota();

        let w1 = Uuid::new_v4();
        let w2 = Uuid::new_v4();
        let w3 = Uuid::new_v4();
        let w_open = Uuid::new_v4();
        insert_test_workout(&pool, user_id, w1, add_days(today, -1), "Workout 1", "planned").await;
        insert_test_workout(&pool, user_id, w2, add_days(today, -2), "Workout 2", "planned").await;
        insert_test_workout(&pool, user_id, w3, add_days(today, -3), "Workout 3", "planned").await;
        insert_test_workout(&pool, user_id, w_open, today, "Open workout", "in_progress").await;

        let s1 = Uuid::new_v4();
        let s2 = Uuid::new_v4();
        let s3 = Uuid::new_v4();
        let s_open = Uuid::new_v4();
        let mut started = Vec::new();
        for (index, (date_offset, sid, wid)) in [
            (-1, s1, w1),
            (-2, s2, w2),
            (-3, s3, w3),
        ]
        .into_iter()
        .enumerate()
        {
            let start = add_days(today, date_offset)
                .and_hms_opt(12, 0, 0)
                .expect("valid time")
                .and_utc();
            started.push(start);
            insert_test_session(
                &pool,
                user_id,
                sid,
                wid,
                start,
                Some(start + chrono::Duration::hours(1)),
            )
            .await;
            for (name, phase, set_number, note) in [
                ("Zeta", "main", 2i16, Some(format!("z{index}"))),
                ("Alpha", "warmup", 1i16, None),
                ("Beta", "main", 1i16, Some(format!("b{index}"))),
            ] {
                let note_ref = note.as_deref();
                insert_test_log(&pool, sid, name, phase, set_number, note_ref).await;
            }
        }
        insert_test_session(&pool, user_id, s_open, w_open, started[0], None).await;
        insert_test_log(&pool, s_open, "Open", "main", 1, Some("open")).await;

        let w_other = Uuid::new_v4();
        insert_test_workout(&pool, other_id, w_other, add_days(today, -1), "Other", "planned").await;
        let s_other = Uuid::new_v4();
        let other_start = add_days(today, -1)
            .and_hms_opt(13, 0, 0)
            .expect("valid time")
            .and_utc();
        insert_test_session(
            &pool,
            other_id,
            s_other,
            w_other,
            other_start,
            Some(other_start + chrono::Duration::hours(1)),
        )
        .await;
        insert_test_log(&pool, s_other, "Foreign", "main", 1, Some("foreign")).await;

        let from = add_days(today, -2);
        let recent = recent_sessions(&pool, user_id, from)
            .await
            .expect("recent sessions");
        assert_eq!(
            recent.iter().map(|session| session.id).collect::<Vec<_>>(),
            vec![s1, s2]
        );
        for session in &recent {
            assert_eq!(
                session
                    .set_logs
                    .iter()
                    .map(|log| (log.phase.as_str(), log.exercise_name.as_str(), log.set_number))
                    .collect::<Vec<_>>(),
                vec![("warmup", "Alpha", 1), ("main", "Beta", 1), ("main", "Zeta", 2)]
            );
            assert_eq!(session.total_sets, 3);
            let expected_title = if session.id == s1 { "Workout 1" } else { "Workout 2" };
            assert_eq!(session.workout_title.as_deref(), Some(expected_title));
            let single = get_session(&pool, user_id, session.id)
                .await
                .expect("get session");
            assert_eq!(
                serde_json::to_value(&single).unwrap(),
                serde_json::to_value(session).unwrap()
            );
        }
        assert_eq!(recent[0].set_logs[0].notes, None);
        assert_eq!(recent[0].set_logs[1].notes.as_deref(), Some("b0"));
        assert_eq!(recent[0].set_logs[2].notes.as_deref(), Some("z0"));

        let all = list_sessions(&pool, user_id, &SessionListQuery::default())
            .await
            .expect("list sessions");
        assert_eq!(
            all.iter().map(|session| session.id).collect::<Vec<_>>(),
            vec![s1, s2, s3]
        );
        assert!(all.iter().all(|session| session.id != s_open && session.id != s_other));
        for session in &all {
            let single = get_session(&pool, user_id, session.id)
                .await
                .expect("get listed session");
            assert_eq!(
                serde_json::to_value(&single).unwrap(),
                serde_json::to_value(session).unwrap()
            );
        }

        let filtered = list_sessions(
            &pool,
            user_id,
            &SessionListQuery {
                from: Some(from.to_string()),
                to: Some(today.to_string()),
            },
        )
        .await
        .expect("filtered list sessions");
        assert_eq!(
            filtered.iter().map(|session| session.id).collect::<Vec<_>>(),
            vec![s1, s2]
        );

        let empty_recent = recent_sessions(&pool, user_id, add_days(today, 1))
            .await
            .expect("empty recent sessions");
        assert!(empty_recent.is_empty());
        let empty_list = list_sessions(
            &pool,
            user_id,
            &SessionListQuery {
                from: Some(add_days(today, 1).to_string()),
                to: Some(add_days(today, 2).to_string()),
            },
        )
        .await
        .expect("empty list sessions");
        assert!(empty_list.is_empty());

        cleanup_user(&pool, user_id).await;
        cleanup_user(&pool, other_id).await;
    }

}
