//! Shared immutable set_log snapshot writer.
//!
//! Used by both explicit completion paths (`workout_complete` and
//! `session_finish`) when a session has no logged sets: every planned set of
//! every workout item becomes one `set_logs` row with the exercise name and
//! muscle arrays snapshotted at that moment. The session is flagged
//! `quick_complete = true` by the caller (S4: "count the plan as done, flagged
//! so the agent knows there is no real detail").
//!
//! Snapshot name priority: `name_es` (if set) -> catalog `name` -> item
//! `custom_name`. Muscles come from the catalog row when the item references a
//! catalog exercise; a free-form `custom_name` item has no catalog, so its
//! muscle arrays are empty and it is excluded from muscle history.

use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::error::AppError;

const SNAPSHOT_ITEMS_SQL: &str = "SELECT wi.id, wi.phase::text AS phase, wi.exercise_id, wi.custom_name, wi.sets, wi.reps, wi.duration_seconds, wi.target_weight, c.name, c.name_es, c.primary_muscles, c.secondary_muscles FROM workout_items wi LEFT JOIN exercise_catalog c ON c.id = wi.exercise_id WHERE wi.workout_id=$1 ORDER BY CASE wi.phase WHEN 'warmup' THEN 0 WHEN 'main' THEN 1 ELSE 2 END, wi.position ASC";

const INSERT_SNAPSHOT_SET_SQL: &str = "INSERT INTO set_logs (session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, duration_seconds, weight, notes) VALUES ($1,$2,$3,$4,$5,$6,$7::workout_phase,$8,$9,$10,$11,NULL)";

#[derive(Debug, sqlx::FromRow)]
struct SnapshotItemRow {
    id: Uuid,
    phase: String,
    exercise_id: Option<String>,
    custom_name: Option<String>,
    sets: i16,
    reps: Option<i16>,
    duration_seconds: Option<i32>,
    target_weight: Option<rust_decimal::Decimal>,
    name: Option<String>,
    name_es: Option<String>,
    primary_muscles: Option<Vec<String>>,
    secondary_muscles: Option<Vec<String>>,
}

/// Snapshot every planned set of `workout_id` into `session_id`.
/// Returns the number of rows inserted (0 for an empty routine).
pub async fn snapshot_planned_sets(
    tx: &mut Transaction<'_, Postgres>,
    session_id: Uuid,
    workout_id: Uuid,
) -> Result<i64, AppError> {
    let rows = sqlx::query_as::<_, SnapshotItemRow>(SNAPSHOT_ITEMS_SQL)
        .bind(workout_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut inserted = 0i64;
    for row in rows {
        let name = row
            .name_es
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .or(row.name)
            .or(row.custom_name)
            .unwrap_or_else(|| "Ejercicio".to_string());
        let primary = row.primary_muscles.unwrap_or_default();
        let secondary = row.secondary_muscles.unwrap_or_default();
        let sets = row.sets.clamp(1, 50);
        for set_number in 1..=sets {
            sqlx::query(INSERT_SNAPSHOT_SET_SQL)
                .bind(session_id)
                .bind(row.id)
                .bind(row.exercise_id.as_deref())
                .bind(&name)
                .bind(&primary)
                .bind(&secondary)
                .bind(&row.phase)
                .bind(set_number)
                .bind(row.reps)
                .bind(row.duration_seconds)
                .bind(row.target_weight)
                .execute(&mut **tx)
                .await
                .map_err(|_| AppError::Internal)?;
            inserted += 1;
        }
    }
    Ok(inserted)
}
