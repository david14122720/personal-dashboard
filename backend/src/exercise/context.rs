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
    let profile = profile::get_profile(pool, user_id).await?;
    let body_summary =
        body::load_body_summary_for(pool, user_id, profile.as_ref(), today).await?;
    let profile_complete = body_summary.profile_complete;

    let metrics_data = metrics::load_metrics_data(pool, user_id).await?;
    let adherence = metrics::compute_adherence_summary(&metrics_data, today);
    let hints = metrics::compute_hints(&metrics_data, today, profile_complete);
    let last_done_by_exercise = metrics::compute_last_done_by_exercise(&metrics_data, today);
    let muscle_status = metrics::compute_muscle_status(&metrics_data, today);

    let planned_workouts = workouts::planned_workouts_between(
        pool,
        user_id,
        today,
        add_days(today, days_ahead),
    )
    .await?;
    let unconfirmed_past = workouts::unconfirmed_past(pool, user_id, today).await?;
    let recent_sessions =
        sessions::recent_sessions(pool, user_id, window_from(today, days_back)).await?;
    let user_notes = workouts::user_notes(pool, user_id).await?;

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
