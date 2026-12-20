//! Exercise profile service (one row per user, strict user scope).
//!
//! `PUT /api/exercise/profile` is a full replace upsert: omitted fields become
//! empty/NULL, matching HTTP PUT semantics. Validation rejects bad enums and
//! out-of-range numbers with actionable Spanish 422 messages.
//!
//! Completeness contract (S1): `profile_complete` requires `height_cm`, a
//! current weight measurement, `birth_date`, and (`sex_for_formula` OR
//! `bmr_override_kcal`). Existing profile fields (`level`, `limitations`, ...)
//! remain stored and validated; they no longer gate completeness. The pure
//! predicate lives in [`crate::exercise::validation::profile_complete`] and is
//! shared by the profile, body, context and stats services.

use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::models::{ProfileResponse, ProfileRow, UpdateProfileRequest};
use crate::exercise::validation::validate_profile_request;

const GET_PROFILE_SQL: &str = "SELECT user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes, height_cm::float8 AS height_cm, birth_date, sex_for_formula, activity_level, target_weight_kg::float8 AS target_weight_kg, bmr_override_kcal, created_at, updated_at FROM exercise_profile WHERE user_id=$1";
const UPSERT_PROFILE_SQL: &str = "INSERT INTO exercise_profile (user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes, height_cm, birth_date, sex_for_formula, activity_level, target_weight_kg, bmr_override_kcal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (user_id) DO UPDATE SET equipment=EXCLUDED.equipment, level=EXCLUDED.level, goals=EXCLUDED.goals, limitations=EXCLUDED.limitations, days_per_week=EXCLUDED.days_per_week, default_minutes=EXCLUDED.default_minutes, notes=EXCLUDED.notes, height_cm=EXCLUDED.height_cm, birth_date=EXCLUDED.birth_date, sex_for_formula=EXCLUDED.sex_for_formula, activity_level=EXCLUDED.activity_level, target_weight_kg=EXCLUDED.target_weight_kg, bmr_override_kcal=EXCLUDED.bmr_override_kcal, updated_at=now() RETURNING user_id, equipment, level, goals, limitations, days_per_week, default_minutes, notes, height_cm::float8 AS height_cm, birth_date, sex_for_formula, activity_level, target_weight_kg::float8 AS target_weight_kg, bmr_override_kcal, created_at, updated_at";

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
        .bind(validated.height_cm)
        .bind(validated.birth_date)
        .bind(validated.sex_for_formula.as_deref())
        .bind(validated.activity_level.as_deref())
        .bind(validated.target_weight_kg)
        .bind(validated.bmr_override_kcal)
        .fetch_one(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(ProfileResponse::from(row))
}
