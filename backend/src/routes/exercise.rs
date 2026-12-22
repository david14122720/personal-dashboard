//! Exercise module REST API handlers (thin wrappers over `exercise::*`
//! services). Every handler authenticates first via `require_user_id`
//! (cookie session or bearer session/API token) and is strictly user-scoped.
//!
//! Body parsing notes:
//! * Mutating JSON bodies use `deny_unknown_fields` DTOs (422 on typos).
//! * Completion/finish/skip accept an absent or empty body as well as `{}`:
//!   they read raw bytes and parse an optional feedback DTO, so one-tap
//!   completion from any client works.
//! * Error shapes follow `AppError`: 401 auth, 404 missing/foreign resource,
//!   409 conflict/state, 422 validation.

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    auth::helper::require_user_id,
    error::AppError,
    exercise::{
        body, catalog, context, measurements, media, models, profile, sessions, stats, workouts,
    },
    state::AppState,
};

fn parse_optional_body<T: DeserializeOwned + Default>(bytes: &Bytes) -> Result<T, AppError> {
    if bytes.is_empty() {
        return Ok(T::default());
    }
    if std::str::from_utf8(bytes)
        .map(str::trim)
        .is_ok_and(str::is_empty)
    {
        return Ok(T::default());
    }
    serde_json::from_slice(bytes)
        .map_err(|error| AppError::Validation(format!("cuerpo JSON inválido: {error}")))
}

pub async fn get_context_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::ContextQuery>,
) -> Result<Json<models::ContextResponse>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = context::build_context(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn get_profile_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Option<models::ProfileResponse>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = profile::get_profile(&state.pool, user_id).await?;
    Ok(Json(response))
}

pub async fn put_profile_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<models::UpdateProfileRequest>,
) -> Result<Json<models::ProfileResponse>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = profile::upsert_profile(&state.pool, user_id, &body).await?;
    Ok(Json(response))
}

pub async fn list_catalog_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::CatalogQuery>,
) -> Result<Json<Vec<models::CatalogExerciseResponse>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = catalog::list_catalog(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn get_catalog_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(exercise_id): Path<String>,
) -> Result<Json<models::CatalogExerciseResponse>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = catalog::get_catalog_exercise(&state.pool, user_id, &exercise_id).await?;
    Ok(Json(response))
}

pub async fn create_catalog_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<models::CreateExerciseRequest>,
) -> Result<(StatusCode, Json<models::CatalogExerciseResponse>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = catalog::create_custom_exercise(&state.pool, user_id, &body).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn patch_catalog_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(exercise_id): Path<String>,
    Json(body): Json<models::PatchExerciseRequest>,
) -> Result<Json<models::CatalogExerciseResponse>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response =
        catalog::patch_catalog_exercise(&state.pool, user_id, &exercise_id, &body).await?;
    Ok(Json(response))
}

pub async fn delete_catalog_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(exercise_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    catalog::delete_custom_exercise(&state.pool, user_id, &exercise_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_workouts_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::WorkoutListQuery>,
) -> Result<Json<Vec<models::WorkoutWire>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::list_workouts(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn create_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<models::CreateWorkoutRequest>,
) -> Result<(StatusCode, Json<models::WorkoutWithWarnings>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::create_workout(&state.pool, user_id, &body).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn get_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
) -> Result<Json<models::WorkoutWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::get_workout(&state.pool, user_id, workout_id).await?;
    Ok(Json(response))
}

pub async fn patch_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::PatchWorkoutRequest>,
) -> Result<Json<models::WorkoutWithWarnings>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::update_workout(&state.pool, user_id, workout_id, &body).await?;
    Ok(Json(response))
}

pub async fn delete_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    workouts::delete_workout(&state.pool, user_id, workout_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn replace_items_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::ReplaceItemsRequest>,
) -> Result<Json<models::WorkoutWithWarnings>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::replace_items(&state.pool, user_id, workout_id, &body).await?;
    Ok(Json(response))
}

pub async fn add_item_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::WorkoutItemInput>,
) -> Result<(StatusCode, Json<models::WorkoutItemWire>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::add_item(&state.pool, user_id, workout_id, &body).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn reorder_items_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::ReorderItemsRequest>,
) -> Result<Json<models::WorkoutWithWarnings>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::reorder_items(&state.pool, user_id, workout_id, &body).await?;
    Ok(Json(response))
}

pub async fn patch_item_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workout_id, item_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<models::PatchWorkoutItemRequest>,
) -> Result<Json<models::WorkoutItemWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response =
        workouts::patch_item(&state.pool, user_id, workout_id, item_id, &body).await?;
    Ok(Json(response))
}

pub async fn delete_item_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workout_id, item_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    workouts::delete_item(&state.pool, user_id, workout_id, item_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn update_workout_status_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::UpdateWorkoutStatusRequest>,
) -> Result<Json<models::WorkoutWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::update_status(&state.pool, user_id, workout_id, &body).await?;
    Ok(Json(response))
}

pub async fn complete_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    body: Bytes,
) -> Result<Json<models::WorkoutWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let feedback: models::WorkoutFeedbackRequest = parse_optional_body(&body)?;
    let response = workouts::complete_workout(&state.pool, user_id, workout_id, &feedback).await?;
    Ok(Json(response))
}

pub async fn skip_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    body: Bytes,
) -> Result<Json<models::WorkoutWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let _: models::EmptyRequest = parse_optional_body(&body)?;
    let response = workouts::skip_workout(&state.pool, user_id, workout_id).await?;
    Ok(Json(response))
}

pub async fn duplicate_workout_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
    Json(body): Json<models::DuplicateWorkoutRequest>,
) -> Result<(StatusCode, Json<models::WorkoutWithWarnings>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::duplicate_workout(&state.pool, user_id, workout_id, &body).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn save_as_template_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workout_id): Path<Uuid>,
) -> Result<(StatusCode, Json<models::WorkoutWithWarnings>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::save_as_template(&state.pool, user_id, workout_id).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn list_templates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<models::WorkoutWire>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = workouts::list_templates(&state.pool, user_id).await?;
    Ok(Json(response))
}

pub async fn create_from_template_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(template_id): Path<Uuid>,
    Json(body): Json<models::CreateFromTemplateRequest>,
) -> Result<(StatusCode, Json<models::WorkoutWithWarnings>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response =
        workouts::create_from_template(&state.pool, user_id, template_id, &body.date).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn create_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<models::CreateSessionRequest>,
) -> Result<(StatusCode, Json<models::SessionWire>), AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::start_session(&state.pool, user_id, &body).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

pub async fn list_sessions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::SessionListQuery>,
) -> Result<Json<Vec<models::SessionWire>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::list_sessions(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn get_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<Json<models::SessionWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::get_session(&state.pool, user_id, session_id).await?;
    Ok(Json(response))
}

pub async fn log_set_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
    Json(body): Json<models::SessionSetLogRequest>,
) -> Result<Json<models::SetLogWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::log_set(&state.pool, user_id, session_id, &body).await?;
    Ok(Json(response))
}

pub async fn unlog_set_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((session_id, workout_item_id, set_number)): Path<(Uuid, Uuid, i16)>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    sessions::unlog_set(
        &state.pool,
        user_id,
        session_id,
        workout_item_id,
        set_number,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn finish_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
    body: Bytes,
) -> Result<Json<models::SessionWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let feedback: models::WorkoutFeedbackRequest = parse_optional_body(&body)?;
    let response = sessions::finish_session(&state.pool, user_id, session_id, &feedback).await?;
    Ok(Json(response))
}

pub async fn patch_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
    Json(body): Json<models::PatchSessionRequest>,
) -> Result<Json<models::SessionWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::patch_session(&state.pool, user_id, session_id, &body).await?;
    Ok(Json(response))
}

pub async fn delete_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    sessions::delete_session(&state.pool, user_id, session_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn history_by_exercise_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(exercise_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::history_by_exercise(&state.pool, user_id, &exercise_id).await?;
    Ok(Json(response))
}

pub async fn history_by_muscle_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(muscle): Path<String>,
) -> Result<Json<Value>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = sessions::history_by_muscle(&state.pool, user_id, &muscle).await?;
    Ok(Json(response))
}

pub async fn get_stats_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::StatsQuery>,
) -> Result<Json<Value>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = stats::get_stats(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn get_body_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::BodyQuery>,
) -> Result<Json<models::BodyResponse>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = body::get_body(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn list_measurements_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<models::MeasurementListQuery>,
) -> Result<Json<Vec<models::MeasurementWire>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = measurements::list_measurements(&state.pool, user_id, &query).await?;
    Ok(Json(response))
}

pub async fn put_measurement_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<models::PutMeasurementRequest>,
) -> Result<Json<models::MeasurementWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = measurements::upsert_measurement(&state.pool, user_id, &body).await?;
    Ok(Json(response))
}

pub async fn patch_measurement_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(date): Path<String>,
    Json(body): Json<models::PatchMeasurementRequest>,
) -> Result<Json<models::MeasurementWire>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = measurements::patch_measurement(&state.pool, user_id, &date, &body).await?;
    Ok(Json(response))
}

pub async fn delete_measurement_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(date): Path<String>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    measurements::delete_measurement(&state.pool, user_id, &date).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn put_catalog_media_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(exercise_id): Path<String>,
    Json(body): Json<models::SetExerciseMediaRequest>,
) -> Result<Json<Vec<models::ExerciseMediaWire>>, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    let response = media::set_exercise_media(&state.pool, user_id, &exercise_id, &body).await?;
    Ok(Json(response))
}

pub async fn delete_catalog_media_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((exercise_id, media_id)): Path<(String, Uuid)>,
) -> Result<StatusCode, AppError> {
    let user_id = require_user_id(&headers, &state.pool).await?;
    media::delete_exercise_media(&state.pool, user_id, &exercise_id, media_id).await?;
    Ok(StatusCode::NO_CONTENT)
}
