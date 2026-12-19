//! Exercise profile service (one row per user, strict user scope).
//!
//! `PUT /api/exercise/profile` is a full replace upsert: omitted fields become
//! empty/NULL, matching HTTP PUT semantics. Validation rejects bad enums and
//! out-of-range numbers with actionable Spanish 422 messages.
//!
//! Completeness contract (S6/S7/S12): `profile_complete` is true only when
//! BOTH `level` and `limitations` are set (non-null and non-blank). An empty
//! limitations string means "unset"; an agent that wants to say there are no
//! limitations saves the literal `"Ninguna"`.

use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::models::{ProfileResponse, ProfileRow, UpdateProfileRequest};
use crate::exercise::validation::{profile_complete, validate_profile_request};

const GET_PROFILE_SQL: &str = "SELECT user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes, created_at, updated_at FROM exercise_profile WHERE user_id=$1";
const UPSERT_PROFILE_SQL: &str = "INSERT INTO exercise_profile (user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (user_id) DO UPDATE SET equipment=EXCLUDED.equipment, level=EXCLUDED.level, goals=EXCLUDED.goals, limitations=EXCLUDED.limitations, days_per_week=EXCLUDED.days_per_week, default_minutes=EXCLUDED.default_minutes, notes=EXCLUDED.notes, updated_at=now() RETURNING user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes, created_at, updated_at";

pub async fn get_profile(
    pool: &PgPool,
    user_id: Uuid,
) -> Result<Option<ProfileResponse>, AppError> {
    let row = sqlx::query_as::<_, ProfileRow>(GET_PROFILE_SQL)
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(row.map(ProfileResponse::from))
}

pub async fn upsert_profile(
    pool: &PgPool,
    user_id: Uuid,
    body: &UpdateProfileRequest,
) -> Result<ProfileResponse, AppError> {
    let validated = validate_profile_request(body)?;
    let row = sqlx::query_as::<_, ProfileRow>(UPSERT_PROFILE_SQL)
        .bind(user_id)
        .bind(&validated.equipment)
        .bind(validated.level.as_deref())
        .bind(validated.goals.as_deref())
        .bind(validated.limitations.as_deref())
        .bind(validated.days_per_week)
        .bind(validated.default_minutes)
        .bind(validated.notes.as_deref())
        .fetch_one(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(ProfileResponse::from(row))
}

pub fn is_profile_complete(profile: Option<&ProfileResponse>) -> bool {
    profile.is_some_and(|p| profile_complete(p.level.as_deref(), p.limitations.as_deref()))
}
