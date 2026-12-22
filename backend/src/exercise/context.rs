//! `GET /api/exercise/context` assembly.
//!
//! One response serves both the frontend contract (`planned_workouts`,
//! `unconfirmed_past`, `profile`, `profile_complete`, `adherence`, `hints`,
//! `user_notes`) and the MCP `get_context` contract (recent sessions with full
//! detail, `last_done_by_exercise`, `muscle_status`). Every derived number is
//! computed by the shared `exercise::metrics` service so context/stats/history
//! always agree.
//!
//! Semantics:
//! * `planned_workouts`: every non-template routine with date in
//!   `[today, today + days_ahead]` (today included), ordered by date, with
//!   items ordered by phase/position, `phase_minutes`, and `active_session`.
//! * `unconfirmed_past`: non-template routines dated before today still in
//!   `planned` status (newest first). They are never auto-completed; the agent
//!   asks the user.
//! * `recent_sessions`: finished sessions whose Bogota session date falls in
//!   the `days_back`-day window ending today (inclusive), newest first, limited
//!   to 50, with full snapshot set_logs.
//! * `user_notes`: non-empty routine `user_notes` (my feedback for the coach),
//!   newest first.
//! * `muscle_status`: all known catalog muscles + logged muscles, with days
//!   since last finished-session work and 7/30-day set volume.

use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::body;
use crate::exercise::dates::{add_days, today_bogota, window_from};
use crate::exercise::metrics;
use crate::exercise::models::{ContextQuery, ContextResponse};
use crate::exercise::profile;
use crate::exercise::sessions;
use crate::exercise::validation::validate_context_days;
use crate::exercise::workouts;

pub async fn build_context(
    pool: &PgPool,
    user_id: Uuid,
    query: &ContextQuery,
) -> Result<ContextResponse, AppError> {
    let (days_back, days_ahead) = validate_context_days(query.days_back, query.days_ahead)?;
    let today = today_bogota();
    let (
        (profile, body_summary),
        metrics_data,
        planned_workouts,
        unconfirmed_past,
        recent_sessions,
        user_notes,
    ) = tokio::try_join!(
        async {
            let profile = profile::get_profile(pool, user_id).await?;
            let body_summary =
                body::load_body_summary_for(pool, user_id, profile.as_ref(), today).await?;
            Ok::<_, AppError>((profile, body_summary))
        },
        metrics::load_metrics_data(pool, user_id),
        workouts::planned_workouts_between(pool, user_id, today, add_days(today, days_ahead)),
        workouts::unconfirmed_past(pool, user_id, today),
        sessions::recent_sessions(pool, user_id, window_from(today, days_back)),
        workouts::user_notes(pool, user_id),
    )?;
    let profile_complete = body_summary.profile_complete;

    let adherence = metrics::compute_adherence_summary(&metrics_data, today);
    let hints = metrics::compute_hints(&metrics_data, today, profile_complete);
    let last_done_by_exercise = metrics::compute_last_done_by_exercise(&metrics_data, today);
    let muscle_status = metrics::compute_muscle_status(&metrics_data, today);

    Ok(ContextResponse {
        planned_workouts,
        unconfirmed_past,
        profile,
        profile_complete,
        adherence,
        hints,
        user_notes,
        recent_sessions,
        last_done_by_exercise,
        muscle_status,
        body: body_summary,
        today,
        days_back,
        days_ahead,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDate, Utc};
    use sqlx::PgPool;

    use crate::exercise::dates::{add_days, today_bogota};

    fn test_pool() -> Option<PgPool> {
        let url = std::env::var("DATABASE_URL").ok()?;
        Some(PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL"))
    }

    #[tokio::test]
    async fn build_context_validates_days_before_loading() {
        let pool = PgPool::connect_lazy("postgres://user:pass@127.0.0.1:1/none")
            .expect("lazy pool");
        let user_id = Uuid::new_v4();
        for (days_back, days_ahead, expected) in [
            (Some(0), None, "days_back debe ser un entero entre 1 y 365"),
            (None, Some(31), "days_ahead debe ser un entero entre 0 y 30"),
        ] {
            let err = build_context(
                &pool,
                user_id,
                &ContextQuery {
                    days_back,
                    days_ahead,
                },
            )
            .await
            .expect_err("invalid days must be rejected");
            match err {
                AppError::Validation(message) => assert_eq!(message, expected),
                other => panic!("unexpected error: {other:?}"),
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_ctx_workout(
        pool: &PgPool,
        user_id: Uuid,
        id: Uuid,
        date: Option<NaiveDate>,
        title: &str,
        status: &str,
        is_template: bool,
        user_notes: Option<&str>,
        completed: bool,
    ) {
        let completed_at = completed.then(Utc::now);
        let completed_by = completed.then_some("ui");
        sqlx::query(
            "INSERT INTO workouts (id, user_id, date, title, status, source, is_template, user_notes, completed_at, completed_by) VALUES ($1,$2,$3,$4,$5::workout_status,'manual',$6,$7,$8,$9::workout_completed_by)",
        )
        .bind(id)
        .bind(user_id)
        .bind(date)
        .bind(title)
        .bind(status)
        .bind(is_template)
        .bind(user_notes)
        .bind(completed_at)
        .bind(completed_by)
        .execute(pool)
        .await
        .expect("insert context workout");
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_ctx_item(
        pool: &PgPool,
        id: Uuid,
        workout_id: Uuid,
        position: i32,
        phase: &str,
        exercise_id: &str,
    ) {
        sqlx::query(
            "INSERT INTO workout_items (id, workout_id, position, phase, exercise_id, sets, reps, rest_seconds) VALUES ($1,$2,$3,$4::workout_phase,$5,3,10,60)",
        )
        .bind(id)
        .bind(workout_id)
        .bind(position)
        .bind(phase)
        .bind(exercise_id)
        .execute(pool)
        .await
        .expect("insert context item");
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_ctx_session(
        pool: &PgPool,
        user_id: Uuid,
        id: Uuid,
        workout_id: Uuid,
        started_at: chrono::DateTime<Utc>,
        ended_at: Option<chrono::DateTime<Utc>>,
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
        .expect("insert context session");
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_ctx_log(
        pool: &PgPool,
        session_id: Uuid,
        exercise_id: &str,
        name: &str,
        phase: &str,
        set_number: i16,
    ) {
        sqlx::query(
            "INSERT INTO set_logs (session_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, weight) VALUES ($1,$2,$3,ARRAY['Chest'],ARRAY['Triceps'],$4::workout_phase,$5,10,20.00)",
        )
        .bind(session_id)
        .bind(exercise_id)
        .bind(name)
        .bind(phase)
        .bind(set_number)
        .execute(pool)
        .await
        .expect("insert context set log");
    }

    #[tokio::test]
    async fn build_context_keeps_loader_output_order_and_values() {
        let Some(pool) = test_pool() else {
            eprintln!("SKIP build_context_keeps_loader_output_order_and_values: no DATABASE_URL");
            return;
        };
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("context-batch-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("context batch test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let today = today_bogota();
        let ex1 = format!("ctx-ex1-{}", Uuid::new_v4());
        let ex2 = format!("ctx-ex2-{}", Uuid::new_v4());
        for (id, name, primary, secondary) in [
            (&ex1, "Press", "Chest", "Triceps"),
            (&ex2, "Row", "Back", "Biceps"),
        ] {
            sqlx::query(
                "INSERT INTO exercise_catalog (id, name, equipment, primary_muscles, secondary_muscles, instructions, source, user_id, active) VALUES ($1,$2,ARRAY[]::text[],ARRAY[$3],ARRAY[$4],ARRAY[]::text[],'custom',$5,true)",
            )
            .bind(id)
            .bind(name)
            .bind(primary)
            .bind(secondary)
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("seed context exercise");
        }
        sqlx::query(
            "INSERT INTO exercise_media (exercise_id, user_id, type, url, position, source) VALUES ($1,$2,'image','https://cdn.jsdelivr.net/gh/r12/context.png',0,'manual')",
        )
        .bind(&ex1)
        .bind(user_id)
        .execute(&pool)
        .await
        .expect("seed context media");
        sqlx::query(
            "INSERT INTO exercise_profile (user_id, equipment, level, goals, days_per_week, default_minutes, notes, height_cm, birth_date, sex_for_formula, activity_level, target_weight_kg) VALUES ($1,ARRAY['barbell'],'beginner','strength',4,45,'ctx',180.00,DATE '1990-01-01','male','moderate',80.00)",
        )
        .bind(user_id)
        .execute(&pool)
        .await
        .expect("seed context profile");
        for (date, weight) in [(add_days(today, -7), 82.0f64), (today, 80.0f64)] {
            sqlx::query(
                "INSERT INTO body_measurement (user_id, date, weight_kg, source) VALUES ($1,$2,$3,'manual')",
            )
            .bind(user_id)
            .bind(date)
            .bind(weight)
            .execute(&pool)
            .await
            .expect("seed context measurement");
        }

        let done_id = Uuid::new_v4();
        let past_id = Uuid::new_v4();
        let today_id = Uuid::new_v4();
        let future_id = Uuid::new_v4();
        let template_id = Uuid::new_v4();
        insert_ctx_workout(&pool, user_id, done_id, Some(add_days(today, -2)), "Done", "done", false, None, true).await;
        insert_ctx_workout(&pool, user_id, past_id, Some(add_days(today, -1)), "Past", "planned", false, Some("nota ayer"), false).await;
        insert_ctx_workout(&pool, user_id, today_id, Some(today), "Today", "planned", false, Some("nota hoy"), false).await;
        insert_ctx_workout(&pool, user_id, future_id, Some(add_days(today, 1)), "Future", "in_progress", false, None, false).await;
        insert_ctx_workout(&pool, user_id, template_id, None, "Template", "planned", true, Some("nota plantilla"), false).await;

        insert_ctx_item(&pool, Uuid::new_v4(), done_id, 0, "main", &ex2).await;
        insert_ctx_item(&pool, Uuid::new_v4(), past_id, 0, "main", &ex2).await;
        insert_ctx_item(&pool, Uuid::new_v4(), past_id, 1, "warmup", &ex1).await;
        insert_ctx_item(&pool, Uuid::new_v4(), today_id, 0, "main", &ex1).await;
        insert_ctx_item(&pool, Uuid::new_v4(), today_id, 1, "warmup", &ex2).await;
        insert_ctx_item(&pool, Uuid::new_v4(), future_id, 0, "main", &ex1).await;
        insert_ctx_item(&pool, Uuid::new_v4(), template_id, 0, "main", &ex1).await;

        let done_session = Uuid::new_v4();
        let started = add_days(today, -2)
            .and_hms_opt(12, 0, 0)
            .expect("valid time")
            .and_utc();
        insert_ctx_session(
            &pool,
            user_id,
            done_session,
            done_id,
            started,
            Some(started + chrono::Duration::hours(1)),
        )
        .await;
        insert_ctx_log(&pool, done_session, &ex2, "Beta", "main", 1).await;
        insert_ctx_log(&pool, done_session, &ex2, "Alpha", "warmup", 1).await;

        let open_session = Uuid::new_v4();
        insert_ctx_session(
            &pool,
            user_id,
            open_session,
            future_id,
            Utc::now() - chrono::Duration::minutes(10),
            None,
        )
        .await;
        insert_ctx_log(&pool, open_session, &ex1, "Press", "main", 1).await;

        let context = build_context(
            &pool,
            user_id,
            &ContextQuery {
                days_back: Some(7),
                days_ahead: Some(2),
            },
        )
        .await
        .expect("build context");

        assert_eq!(context.today, today);
        assert_eq!(context.days_back, 7);
        assert_eq!(context.days_ahead, 2);
        let profile = context.profile.as_ref().expect("profile");
        assert_eq!(profile.goals.as_deref(), Some("strength"));
        assert_eq!(profile.height_cm, Some(180.0));
        assert!(context.profile_complete);
        assert!(context.body.profile_complete);
        assert_eq!(context.body.today, today);
        assert_eq!(context.body.height_cm, Some(180.0));
        assert_eq!(context.body.current_weight, Some(80.0));

        assert_eq!(
            context
                .planned_workouts
                .iter()
                .map(|workout| workout.id)
                .collect::<Vec<_>>(),
            vec![today_id, future_id]
        );
        assert_eq!(
            context.planned_workouts[0]
                .items
                .iter()
                .map(|item| (item.phase.as_str(), item.exercise_id.as_deref(), item.has_media))
                .collect::<Vec<_>>(),
            vec![
                ("warmup", Some(ex2.as_str()), false),
                ("main", Some(ex1.as_str()), true),
            ]
        );
        let active = context.planned_workouts[1]
            .active_session
            .as_ref()
            .expect("active session");
        assert_eq!(active.id, open_session);
        assert_eq!(active.total_sets, 1);
        assert_eq!(active.set_logs[0].exercise_name, "Press");
        for workout in &context.planned_workouts {
            let single = workouts::get_workout(&pool, user_id, workout.id)
                .await
                .expect("get planned workout");
            assert_eq!(
                serde_json::to_value(&single).unwrap(),
                serde_json::to_value(workout).unwrap()
            );
        }

        assert_eq!(context.unconfirmed_past.len(), 1);
        assert_eq!(context.unconfirmed_past[0].id, past_id);
        assert_eq!(
            serde_json::to_value(&context.unconfirmed_past[0]).unwrap(),
            serde_json::to_value(
                workouts::get_workout(&pool, user_id, past_id)
                    .await
                    .expect("get past workout")
            )
            .unwrap()
        );

        assert_eq!(
            context
                .user_notes
                .iter()
                .map(|note| (note.workout_id, note.text.as_str()))
                .collect::<Vec<_>>(),
            vec![(today_id, "nota hoy"), (past_id, "nota ayer")]
        );
        assert!(context.user_notes.iter().all(|note| note.workout_id != template_id));

        assert_eq!(context.recent_sessions.len(), 1);
        assert_eq!(context.recent_sessions[0].id, done_session);
        assert_eq!(
            context.recent_sessions[0]
                .set_logs
                .iter()
                .map(|log| (log.phase.as_str(), log.exercise_name.as_str()))
                .collect::<Vec<_>>(),
            vec![("warmup", "Alpha"), ("main", "Beta")]
        );
        let single_session = sessions::get_session(&pool, user_id, done_session)
            .await
            .expect("get recent session");
        assert_eq!(
            serde_json::to_value(&single_session).unwrap(),
            serde_json::to_value(&context.recent_sessions[0]).unwrap()
        );

        assert_eq!(context.adherence.days_7.planned, 3);
        assert_eq!(context.adherence.days_7.completed, 1);
        assert_eq!(context.adherence.days_7.percent, 33);
        assert!(context
            .last_done_by_exercise
            .iter()
            .any(|entry| entry.exercise_id.as_deref() == Some(ex2.as_str())));
        assert!(context
            .muscle_status
            .keys()
            .any(|muscle| muscle.eq_ignore_ascii_case("chest")));

        let validation = build_context(
            &pool,
            user_id,
            &ContextQuery {
                days_back: Some(0),
                days_ahead: Some(0),
            },
        )
        .await
        .expect_err("invalid days_back must be rejected");
        assert!(matches!(validation, AppError::Validation(_)));

        let _ = sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(user_id)
            .execute(&pool)
            .await;
    }
}
