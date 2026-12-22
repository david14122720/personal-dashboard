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

/// Each row binds 11 parameters (the 12th column, `notes`, is literal NULL),
/// so 500 rows stay far below PostgreSQL's 65,535 bind-parameter limit while
/// keeping a max-size routine (100 items x 50 sets) to a bounded number of
/// statements inside the caller's transaction.
const SNAPSHOT_INSERT_CHUNK_ROWS: usize = 500;
const INSERT_SNAPSHOT_SET_PREFIX: &str = "INSERT INTO set_logs (session_id, workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, duration_seconds, weight, notes) ";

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

struct SnapshotSetRow {
    workout_item_id: Uuid,
    exercise_id: Option<String>,
    exercise_name: String,
    primary_muscles: Vec<String>,
    secondary_muscles: Vec<String>,
    phase: String,
    set_number: i16,
    reps: Option<i16>,
    duration_seconds: Option<i32>,
    weight: Option<rust_decimal::Decimal>,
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
    let mut insert_rows = Vec::new();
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
            insert_rows.push(SnapshotSetRow {
                workout_item_id: row.id,
                exercise_id: row.exercise_id.clone(),
                exercise_name: name.clone(),
                primary_muscles: primary.clone(),
                secondary_muscles: secondary.clone(),
                phase: row.phase.clone(),
                set_number,
                reps: row.reps,
                duration_seconds: row.duration_seconds,
                weight: row.target_weight,
            });
        }
    }
    let inserted = insert_rows.len() as i64;
    for chunk in insert_rows.chunks(SNAPSHOT_INSERT_CHUNK_ROWS) {
        let mut qb = sqlx::QueryBuilder::<Postgres>::new(INSERT_SNAPSHOT_SET_PREFIX);
        qb.push_values(chunk, |mut b, row| {
            b.push_bind(session_id)
                .push_bind(row.workout_item_id)
                .push_bind(row.exercise_id.as_deref())
                .push_bind(row.exercise_name.as_str())
                .push_bind(&row.primary_muscles)
                .push_bind(&row.secondary_muscles)
                .push_bind(row.phase.as_str())
                .push_unseparated("::workout_phase")
                .push_bind(row.set_number)
                .push_bind(row.reps)
                .push_bind(row.duration_seconds)
                .push_bind(row.weight)
                .push_unseparated(", NULL");
        });
        qb.build()
            .execute(&mut **tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rust_decimal::Decimal;
    use sqlx::PgPool;

    fn test_pool() -> Option<PgPool> {
        std::env::var("DATABASE_URL")
            .ok()
            .map(|url| PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    async fn seed_workout_session(pool: &PgPool, title: &str) -> (Uuid, Uuid, Uuid) {
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("snapshot-test-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("snapshot test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let workout_id: Uuid = sqlx::query_scalar(
            "INSERT INTO workouts (user_id, date, title, status, source) VALUES ($1, CURRENT_DATE, $2, 'planned', 'manual') RETURNING id",
        )
        .bind(user_id)
        .bind(title)
        .fetch_one(pool)
        .await
        .expect("seed workout");
        let session_id: Uuid = sqlx::query_scalar(
            "INSERT INTO workout_sessions (user_id, workout_id, started_at) VALUES ($1,$2,now()) RETURNING id",
        )
        .bind(user_id)
        .bind(workout_id)
        .fetch_one(pool)
        .await
        .expect("seed session");
        (user_id, workout_id, session_id)
    }

    async fn cleanup_user(pool: &PgPool, user_id: Uuid) {
        // Exercise rows cascade on user delete, but a raw catalog delete would
        // try to SET NULL on workout_items first and trip its exercise/custom
        // check; remove the session/workout tree explicitly before the user.
        sqlx::query("DELETE FROM workout_sessions WHERE user_id=$1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup workout sessions");
        sqlx::query("DELETE FROM workouts WHERE user_id=$1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup workouts");
        sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    async fn seed_exercise(
        pool: &PgPool,
        user_id: Uuid,
        name: &str,
        name_es: Option<&str>,
        primary: &[&str],
        secondary: &[&str],
    ) -> String {
        let primary: Vec<String> = primary.iter().map(|value| (*value).to_string()).collect();
        let secondary: Vec<String> =
            secondary.iter().map(|value| (*value).to_string()).collect();
        sqlx::query_scalar(
            "INSERT INTO exercise_catalog (name, name_es, primary_muscles, secondary_muscles, source, user_id) VALUES ($1,$2,$3,$4,'custom',$5) RETURNING id",
        )
        .bind(name)
        .bind(name_es)
        .bind(&primary)
        .bind(&secondary)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .expect("seed exercise")
    }

    #[allow(clippy::too_many_arguments)]
    async fn seed_item(
        pool: &PgPool,
        workout_id: Uuid,
        position: i32,
        phase: &str,
        exercise_id: Option<&str>,
        custom_name: Option<&str>,
        sets: i16,
        reps: Option<i16>,
        duration_seconds: Option<i32>,
        weight: Option<&str>,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO workout_items (workout_id, position, phase, exercise_id, custom_name, sets, reps, duration_seconds, target_weight) VALUES ($1,$2,$3::workout_phase,$4,$5,$6,$7,$8,$9::numeric) RETURNING id",
        )
        .bind(workout_id)
        .bind(position)
        .bind(phase)
        .bind(exercise_id)
        .bind(custom_name)
        .bind(sets)
        .bind(reps)
        .bind(duration_seconds)
        .bind(weight)
        .fetch_one(pool)
        .await
        .expect("seed workout item")
    }

    type SetLogRow = (
        Uuid,
        Option<String>,
        String,
        Vec<String>,
        Vec<String>,
        String,
        i16,
        Option<i16>,
        Option<i32>,
        Option<Decimal>,
        Option<String>,
    );

    #[tokio::test]
    async fn snapshot_planned_sets_preserves_contract_fields_and_names() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP snapshot_planned_sets_preserves_contract_fields_and_names: no DATABASE_URL");
            return;
        };
        let (user_id, workout_id, session_id) =
            seed_workout_session(&pool, "Snapshot fields").await;
        let translated = seed_exercise(
            &pool,
            user_id,
            "Catalog Push",
            Some("  Empuje  "),
            &["chest"],
            &["triceps"],
        )
        .await;
        let catalog = seed_exercise(&pool, user_id, "Catalog Pull", None, &["back"], &[]).await;
        let timed_item = seed_item(
            &pool,
            workout_id,
            1,
            "main",
            Some(&translated),
            None,
            2,
            Some(8),
            None,
            Some("12.50"),
        )
        .await;
        let duration_item = seed_item(
            &pool,
            workout_id,
            2,
            "main",
            Some(&catalog),
            Some("Ignored custom"),
            1,
            None,
            Some(45),
            None,
        )
        .await;
        let custom_item = seed_item(
            &pool,
            workout_id,
            3,
            "warmup",
            None,
            Some("Plancha"),
            3,
            Some(20),
            None,
            None,
        )
        .await;
        // Out-of-position phase ordering must not change any snapshot field.
        let cooldown_item = seed_item(
            &pool,
            workout_id,
            0,
            "cooldown",
            Some(&catalog),
            None,
            1,
            Some(5),
            None,
            Some("0.00"),
        )
        .await;

        let mut tx = pool.begin().await.expect("begin tx");
        let inserted = snapshot_planned_sets(&mut tx, session_id, workout_id)
            .await
            .expect("snapshot inserts");
        tx.commit().await.expect("commit tx");
        assert_eq!(inserted, 7);

        let rows: Vec<SetLogRow> = sqlx::query_as(
            "SELECT workout_item_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase::text, set_number, reps, duration_seconds, weight, notes FROM set_logs WHERE session_id=$1 ORDER BY workout_item_id, set_number",
        )
        .bind(session_id)
        .fetch_all(&pool)
        .await
        .expect("read set_logs");
        assert_eq!(rows.len(), 7);

        let timed_rows: Vec<&SetLogRow> =
            rows.iter().filter(|row| row.0 == timed_item).collect();
        assert_eq!(timed_rows.len(), 2);
        assert_eq!(
            timed_rows.iter().map(|row| row.6).collect::<Vec<_>>(),
            vec![1, 2]
        );
        for row in &timed_rows {
            assert_eq!(row.1.as_deref(), Some(translated.as_str()));
            assert_eq!(row.2, "Empuje");
            assert_eq!(row.3, vec!["chest".to_string()]);
            assert_eq!(row.4, vec!["triceps".to_string()]);
            assert_eq!(row.5, "main");
            assert_eq!(row.7, Some(8));
            assert_eq!(row.8, None);
            assert_eq!(row.9, Some(Decimal::new(1250, 2)));
            assert_eq!(row.10, None);
        }

        let duration_rows: Vec<&SetLogRow> =
            rows.iter().filter(|row| row.0 == duration_item).collect();
        assert_eq!(duration_rows.len(), 1);
        let duration_row = duration_rows[0];
        assert_eq!(duration_row.1.as_deref(), Some(catalog.as_str()));
        assert_eq!(duration_row.2, "Catalog Pull");
        assert_eq!(duration_row.3, vec!["back".to_string()]);
        assert!(duration_row.4.is_empty());
        assert_eq!(duration_row.5, "main");
        assert_eq!(duration_row.6, 1);
        assert_eq!(duration_row.7, None);
        assert_eq!(duration_row.8, Some(45));
        assert_eq!(duration_row.9, None);

        let custom_rows: Vec<&SetLogRow> =
            rows.iter().filter(|row| row.0 == custom_item).collect();
        assert_eq!(custom_rows.len(), 3);
        assert_eq!(
            custom_rows.iter().map(|row| row.6).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        for row in &custom_rows {
            assert_eq!(row.1, None);
            assert_eq!(row.2, "Plancha");
            assert!(row.3.is_empty());
            assert!(row.4.is_empty());
            assert_eq!(row.5, "warmup");
            assert_eq!(row.7, Some(20));
            assert_eq!(row.8, None);
            assert_eq!(row.9, None);
        }

        let cooldown_rows: Vec<&SetLogRow> =
            rows.iter().filter(|row| row.0 == cooldown_item).collect();
        assert_eq!(cooldown_rows.len(), 1);
        assert_eq!(cooldown_rows[0].2, "Catalog Pull");
        assert_eq!(cooldown_rows[0].5, "cooldown");
        assert_eq!(cooldown_rows[0].9, Some(Decimal::ZERO));

        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn snapshot_planned_sets_handles_max_size_routine_in_chunks() {
        let Some(pool) = test_pool() else {
            eprintln!(
                "SKIP snapshot_planned_sets_handles_max_size_routine_in_chunks: no DATABASE_URL"
            );
            return;
        };
        let (user_id, workout_id, session_id) =
            seed_workout_session(&pool, "Max snapshot").await;
        let exercise_id = seed_exercise(
            &pool,
            user_id,
            "Sentadilla",
            None,
            &["quadriceps"],
            &["glutes"],
        )
        .await;
        sqlx::query(
            "INSERT INTO workout_items (workout_id, position, phase, exercise_id, sets, reps, target_weight) SELECT $1, pos, CASE WHEN pos < 10 THEN 'warmup'::workout_phase WHEN pos >= 95 THEN 'cooldown'::workout_phase ELSE 'main'::workout_phase END, $2, 50, 10, 12.50 FROM generate_series(0, 99) AS pos",
        )
        .bind(workout_id)
        .bind(&exercise_id)
        .execute(&pool)
        .await
        .expect("seed max routine items");

        let mut tx = pool.begin().await.expect("begin tx");
        let inserted = snapshot_planned_sets(&mut tx, session_id, workout_id)
            .await
            .expect("max snapshot inserts");
        tx.commit().await.expect("commit tx");
        assert_eq!(inserted, 5000);

        let counts: (i64, i64, Option<i16>, Option<i16>, i64, i64, i64) = sqlx::query_as(
            "SELECT count(*), count(DISTINCT workout_item_id), min(set_number), max(set_number), count(*) FILTER (WHERE phase='warmup'), count(*) FILTER (WHERE phase='main'), count(*) FILTER (WHERE phase='cooldown') FROM set_logs WHERE session_id=$1",
        )
        .bind(session_id)
        .fetch_one(&pool)
        .await
        .expect("count set_logs");
        assert_eq!(counts, (5000, 100, Some(1), Some(50), 500, 4250, 250));

        let mismatches: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM set_logs l JOIN workout_items wi ON wi.id=l.workout_item_id WHERE l.session_id=$1 AND (l.phase <> wi.phase OR l.exercise_name <> 'Sentadilla' OR l.exercise_id IS DISTINCT FROM wi.exercise_id OR l.primary_muscles <> ARRAY['quadriceps']::text[] OR l.secondary_muscles <> ARRAY['glutes']::text[] OR l.reps <> 10 OR l.weight <> 12.50 OR l.notes IS NOT NULL)",
        )
        .bind(session_id)
        .fetch_one(&pool)
        .await
        .expect("check snapshot fields");
        assert_eq!(mismatches, 0);

        cleanup_user(&pool, user_id).await;
    }

    #[tokio::test]
    async fn snapshot_planned_sets_empty_routine_and_rollback_semantics() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP snapshot_planned_sets_empty_routine_and_rollback_semantics: no DATABASE_URL");
            return;
        };
        let (user_id, workout_id, session_id) =
            seed_workout_session(&pool, "Empty snapshot").await;

        let mut tx = pool.begin().await.expect("begin empty tx");
        assert_eq!(
            snapshot_planned_sets(&mut tx, session_id, workout_id)
                .await
                .expect("empty snapshot"),
            0,
            "an empty routine inserts nothing"
        );
        tx.commit().await.expect("commit empty tx");
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM set_logs WHERE session_id=$1")
            .bind(session_id)
            .fetch_one(&pool)
            .await
            .expect("count empty");
        assert_eq!(count, 0);

        let _item = seed_item(
            &pool,
            workout_id,
            0,
            "main",
            None,
            Some("Plancha"),
            2,
            Some(30),
            None,
            None,
        )
        .await;
        let mut tx = pool.begin().await.expect("begin rollback tx");
        assert_eq!(
            snapshot_planned_sets(&mut tx, session_id, workout_id)
                .await
                .expect("rollback snapshot"),
            2
        );
        tx.rollback().await.expect("rollback tx");
        let count_after_rollback: i64 =
            sqlx::query_scalar("SELECT count(*) FROM set_logs WHERE session_id=$1")
                .bind(session_id)
                .fetch_one(&pool)
                .await
                .expect("count after rollback");
        assert_eq!(
            count_after_rollback, 0,
            "snapshot writes must stay inside the caller's transaction"
        );

        cleanup_user(&pool, user_id).await;
    }
}
