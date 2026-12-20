//! Wire DTOs, request bodies and database row shapes for the exercise module.
//!
//! Request DTOs use `#[serde(deny_unknown_fields)]` so a typo is a 422 with a
//! clear message instead of a silently ignored field. Nullable PATCH fields use
//! [`crate::exercise::validation::double_option`]: absent keeps the stored value,
//! explicit `null` clears it (or sets the nullable column to NULL).
//!
//! The wire names of profile/workout/item/session/set-log/context/adherence
//! match `frontend/lib/api/exercise.ts` exactly; the extra fields are additive
//! and consumed by the MCP layer (phase 2b).

use std::collections::BTreeMap;

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::exercise::validation::double_option;

/// Weight input accepted as either a JSON number (`12.5`) or a decimal string
/// (`"12.50"`), matching the frontend `number | string` wire contract.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum DecimalInput {
    Number(serde_json::Number),
    String(String),
}

// ---------------------------------------------------------------------------
// Request DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextQuery {
    pub days_back: Option<i64>,
    pub days_ahead: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateProfileRequest {
    pub equipment: Option<Vec<String>>,
    pub level: Option<String>,
    pub goals: Option<String>,
    pub limitations: Option<String>,
    pub days_per_week: Option<i16>,
    pub default_minutes: Option<i16>,
    pub notes: Option<String>,
    // Body-profile fields (S1). PUT is a full replace: an omitted field is
    // stored as NULL.
    pub height_cm: Option<DecimalInput>,
    pub birth_date: Option<String>,
    pub sex_for_formula: Option<String>,
    pub activity_level: Option<String>,
    pub target_weight_kg: Option<DecimalInput>,
    pub bmr_override_kcal: Option<i32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BodyQuery {
    pub range: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MeasurementListQuery {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// `PUT /api/exercise/measurements` upsert by `(user, date)`. `date` defaults
/// to today in America/Bogota; omitting the optional fields replaces them with
/// NULL (PUT semantics) and `source` defaults to `manual`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PutMeasurementRequest {
    pub date: Option<String>,
    pub weight_kg: DecimalInput,
    pub body_fat_pct: Option<DecimalInput>,
    pub waist_cm: Option<DecimalInput>,
    pub notes: Option<String>,
    pub source: Option<String>,
}

/// `PATCH /api/exercise/measurements/{date}` partial update. Absent keeps the
/// stored value; explicit `null` clears a nullable field.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchMeasurementRequest {
    #[serde(default, deserialize_with = "double_option")]
    pub weight_kg: Option<Option<DecimalInput>>,
    #[serde(default, deserialize_with = "double_option")]
    pub body_fat_pct: Option<Option<DecimalInput>>,
    #[serde(default, deserialize_with = "double_option")]
    pub waist_cm: Option<Option<DecimalInput>>,
    #[serde(default, deserialize_with = "double_option")]
    pub notes: Option<Option<String>>,
    pub source: Option<String>,
}

/// `PUT /api/exercise/catalog/{id}/media` body (replaces the caller's manual
/// media list; curated global rows are preserved).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetExerciseMediaRequest {
    pub media: Vec<ExerciseMediaInput>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExerciseMediaInput {
    #[serde(rename = "type")]
    pub media_type: Option<String>,
    pub url: String,
    pub source: Option<String>,
    pub license: Option<String>,
    pub attribution_text: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogQuery {
    /// Free-text search over `name` and `name_es` (case-insensitive substring).
    /// `search` is accepted as an alias for convenience; do not combine with
    /// `text`.
    #[serde(alias = "search")]
    pub q: Option<String>,
    /// Alias accepted by MCP clients for `q`; the two cannot be combined.
    pub text: Option<String>,
    pub muscle: Option<String>,
    pub equipment: Option<String>,
    pub level: Option<String>,
    pub category: Option<String>,
    pub home_only: Option<bool>,
    pub limit: Option<i64>,
    pub include_inactive: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateExerciseRequest {
    pub id: Option<String>,
    pub name: String,
    pub force: Option<String>,
    pub level: Option<String>,
    pub mechanic: Option<String>,
    pub equipment: Option<Vec<String>>,
    pub primary_muscles: Option<Vec<String>>,
    pub secondary_muscles: Option<Vec<String>>,
    pub instructions: Option<Vec<String>>,
    pub category: Option<String>,
    pub images: Option<Vec<String>>,
    pub name_es: Option<String>,
    pub instructions_es: Option<Vec<String>>,
    pub active: Option<bool>,
}

/// Catalog PATCH body. Dataset (`free-exercise-db`) rows are shared: only the
/// instance owner may edit `name_es`, `instructions_es` and `active`; custom
/// rows accept every field below. Strings/enums use double-option semantics:
/// absent keeps, explicit `null` (or blank string) clears a nullable column.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchExerciseRequest {
    pub name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub force: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub level: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub mechanic: Option<Option<String>>,
    pub equipment: Option<Vec<String>>,
    pub primary_muscles: Option<Vec<String>>,
    pub secondary_muscles: Option<Vec<String>>,
    pub instructions: Option<Vec<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub category: Option<Option<String>>,
    pub images: Option<Vec<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub name_es: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub instructions_es: Option<Option<Vec<String>>>,
    pub active: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkoutItemInput {
    pub position: Option<i32>,
    pub phase: Option<String>,
    pub exercise_id: Option<String>,
    pub custom_name: Option<String>,
    pub sets: Option<i16>,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub rest_seconds: Option<i32>,
    pub target_weight: Option<DecimalInput>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateWorkoutRequest {
    pub date: String,
    pub title: String,
    pub focus: Option<String>,
    pub planned_minutes: Option<i16>,
    pub estimated_minutes: Option<i16>,
    pub equipment: Option<Vec<String>>,
    pub source: Option<String>,
    pub coach_notes: Option<String>,
    pub user_notes: Option<String>,
    pub items: Option<Vec<WorkoutItemInput>>,
    pub replace: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchWorkoutRequest {
    pub date: Option<String>,
    pub title: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub focus: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub planned_minutes: Option<Option<i16>>,
    #[serde(default, deserialize_with = "double_option")]
    pub estimated_minutes: Option<Option<i16>>,
    pub equipment: Option<Vec<String>>,
    pub source: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub coach_notes: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub user_notes: Option<Option<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplaceItemsRequest {
    pub items: Vec<WorkoutItemInput>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReorderItemsRequest {
    #[serde(alias = "item_ids")]
    pub ordered_item_ids: Vec<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateWorkoutStatusRequest {
    pub status: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DuplicateWorkoutRequest {
    pub new_date: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateFromTemplateRequest {
    pub date: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchWorkoutItemRequest {
    pub position: Option<i32>,
    pub phase: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub exercise_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub custom_name: Option<Option<String>>,
    pub sets: Option<i16>,
    #[serde(default, deserialize_with = "double_option")]
    pub reps: Option<Option<i16>>,
    #[serde(default, deserialize_with = "double_option")]
    pub duration_seconds: Option<Option<i32>>,
    pub rest_seconds: Option<i32>,
    #[serde(default, deserialize_with = "double_option")]
    pub target_weight: Option<Option<DecimalInput>>,
    #[serde(default, deserialize_with = "double_option")]
    pub notes: Option<Option<String>>,
}

/// Optional feedback for complete/finish. Every field is optional (S4 one-tap
/// completion); `completed_by` accepts `ui` (default) or
/// `agent_on_user_request`.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkoutFeedbackRequest {
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub notes: Option<String>,
    pub completed_by: Option<String>,
}

/// Empty body shape for skip; `{}` or an absent body are both accepted.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmptyRequest {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateSessionRequest {
    pub workout_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionSetLogRequest {
    pub workout_item_id: Uuid,
    pub set_number: i16,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub weight: Option<DecimalInput>,
}

/// `PATCH /api/exercise/sessions/{id}` correction body (`session_update`).
///
/// Absent feedback fields keep their stored value; explicit `null` clears a
/// nullable field (`rpe`, `energy`, `discomfort`, `notes`). `set_logs` accepts
/// corrections for existing rows by `id` (only mutable `reps`,
/// `duration_seconds`, `weight`, `notes` change; the exercise/muscle snapshot
/// columns are never written), or an upsert keyed by
/// `workout_item_id` + `set_number` (new rows snapshot the item's current
/// exercise/muscle values). Every corrected/inserted row must keep at least
/// one of `reps` or `duration_seconds`.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchSessionRequest {
    #[serde(default, deserialize_with = "double_option")]
    pub rpe: Option<Option<i16>>,
    #[serde(default, deserialize_with = "double_option")]
    pub energy: Option<Option<i16>>,
    #[serde(default, deserialize_with = "double_option")]
    pub discomfort: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub notes: Option<Option<String>>,
    pub set_logs: Option<Vec<SetLogPatch>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetLogPatch {
    pub id: Option<Uuid>,
    pub workout_item_id: Option<Uuid>,
    pub set_number: Option<i16>,
    #[serde(default, deserialize_with = "double_option")]
    pub reps: Option<Option<i16>>,
    #[serde(default, deserialize_with = "double_option")]
    pub duration_seconds: Option<Option<i32>>,
    #[serde(default, deserialize_with = "double_option")]
    pub weight: Option<Option<DecimalInput>>,
    #[serde(default, deserialize_with = "double_option")]
    pub notes: Option<Option<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkoutListQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub status: Option<String>,
    pub template: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionListQuery {
    pub from: Option<String>,
    pub to: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatsQuery {
    pub range: Option<String>,
}

// ---------------------------------------------------------------------------
// Wire responses
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct ProfileResponse {
    pub user_id: Uuid,
    pub equipment: Vec<String>,
    pub level: Option<String>,
    pub goals: Option<String>,
    pub limitations: Option<String>,
    pub days_per_week: Option<i16>,
    pub default_minutes: Option<i16>,
    pub notes: Option<String>,
    pub height_cm: Option<f64>,
    pub birth_date: Option<NaiveDate>,
    pub sex_for_formula: Option<String>,
    pub activity_level: Option<String>,
    pub target_weight_kg: Option<f64>,
    pub bmr_override_kcal: Option<i32>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Plain body-profile input for the pure calculation service (extracted from
/// [`ProfileResponse`] so calculations need no database types).
#[derive(Debug, Clone, Default)]
pub struct BodyProfileInput {
    pub height_cm: Option<f64>,
    pub birth_date: Option<NaiveDate>,
    pub sex_for_formula: Option<String>,
    pub activity_level: Option<String>,
    pub target_weight_kg: Option<f64>,
    pub bmr_override_kcal: Option<i32>,
}

impl BodyProfileInput {
    pub fn from_profile(profile: Option<&ProfileResponse>) -> Self {
        match profile {
            Some(profile) => Self {
                height_cm: profile.height_cm,
                birth_date: profile.birth_date,
                sex_for_formula: profile.sex_for_formula.clone(),
                activity_level: profile.activity_level.clone(),
                target_weight_kg: profile.target_weight_kg,
                bmr_override_kcal: profile.bmr_override_kcal,
            },
            None => Self::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct ExerciseMediaWire {
    pub id: Uuid,
    pub exercise_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub url: String,
    pub position: i32,
    pub source: String,
    pub license: Option<String>,
    pub attribution_text: Option<String>,
    pub match_confidence: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogExerciseResponse {
    pub id: String,
    pub name: String,
    pub force: Option<String>,
    pub level: Option<String>,
    pub mechanic: Option<String>,
    pub equipment: Vec<String>,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub instructions: Vec<String>,
    pub category: Option<String>,
    pub images: Vec<String>,
    pub source: String,
    pub name_es: Option<String>,
    pub instructions_es: Option<Vec<String>>,
    pub active: bool,
    pub user_id: Option<Uuid>,
    /// Computed at query time: every required equipment token is available in
    /// the caller's profile (empty equipment is always home-eligible).
    pub home_only: bool,
    /// Visible visual media sorted by position/id (global curated rows plus
    /// rows owned by the caller; foreign user rows are never included).
    pub media: Vec<ExerciseMediaWire>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct MeasurementWire {
    pub date: NaiveDate,
    pub weight_kg: f64,
    pub body_fat_pct: Option<f64>,
    pub waist_cm: Option<f64>,
    pub notes: Option<String>,
    pub source: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Measurement point inside `GET /api/exercise/body` history.
#[derive(Debug, Clone, Serialize)]
pub struct BodyMeasurementPoint {
    pub date: NaiveDate,
    pub weight: f64,
    pub body_fat: Option<f64>,
    pub waist: Option<f64>,
    pub notes: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MovingAveragePoint {
    pub date: NaiveDate,
    /// Trailing 7-calendar-day average of recorded weights ending on `date`.
    pub weight: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct WeightTrend {
    pub change_7d: Option<f64>,
    pub change_30d: Option<f64>,
    pub change_90d: Option<f64>,
    /// Recent rate of change in kg/week, computed over at least 7 days
    /// (preferring a >=14-day reference) for the rapid-change hint.
    pub weekly_rate_kg: Option<f64>,
    pub moving_average_7d: Vec<MovingAveragePoint>,
    pub target_weight: Option<f64>,
    /// Signed `target_weight - current_weight`: negative means the user is
    /// above the target and needs to lose weight.
    pub distance_to_target: Option<f64>,
    pub latest_date: Option<NaiveDate>,
    pub days_since_last: Option<i64>,
}

/// Shared body summary used by `GET /api/exercise/body`, the context `body`
/// block, stats and (through HTTP) MCP. All numbers come from the single pure
/// calculation service in `exercise::body`.
#[derive(Debug, Clone, Serialize)]
pub struct BodySummary {
    pub today: NaiveDate,
    pub height_cm: Option<f64>,
    /// Alias of `height_cm` matching the documented `get_body` contract.
    pub height: Option<f64>,
    pub age: Option<i64>,
    pub current_weight: Option<f64>,
    pub bmi: Option<f64>,
    pub bmi_category: Option<String>,
    pub bmi_note: Option<String>,
    pub bmr_kcal: Option<i32>,
    /// `"estimation"`, `"manual"` or `null`.
    pub bmr_source: Option<String>,
    /// Human label: `"estimación"`, `"manual"` or `null`.
    pub bmr_label: Option<String>,
    pub tdee_kcal: Option<i32>,
    pub tdee_label: Option<String>,
    pub activity_factor: Option<f64>,
    pub target_weight: Option<f64>,
    pub distance_to_target: Option<f64>,
    pub trend: WeightTrend,
    pub missing_fields: Vec<String>,
    pub hints: Vec<String>,
    pub profile_complete: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BodyRange {
    pub days: i64,
    pub from: NaiveDate,
    pub to: NaiveDate,
}

#[derive(Debug, Clone, Serialize)]
pub struct BodyResponse {
    #[serde(flatten)]
    pub summary: BodySummary,
    pub range: BodyRange,
    pub measurements: Vec<BodyMeasurementPoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkoutItemWire {
    pub id: Uuid,
    pub position: i32,
    pub phase: String,
    pub exercise_id: Option<String>,
    pub exercise_name: Option<String>,
    pub name_es: Option<String>,
    pub custom_name: Option<String>,
    pub equipment: Option<Vec<String>>,
    pub sets: i16,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub rest_seconds: i32,
    pub target_weight: Option<Decimal>,
    pub notes: Option<String>,
    /// Whether the caller can see at least one media row for this item's
    /// exercise (global curated rows or caller-owned rows only). False for
    /// free-form `custom_name` items and exercises without visible media.
    pub has_media: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkoutWire {
    pub id: Uuid,
    /// `None` only for templates (dateless); routines always carry `YYYY-MM-DD`.
    pub date: Option<NaiveDate>,
    pub title: String,
    pub focus: Option<String>,
    pub planned_minutes: Option<i16>,
    pub estimated_minutes: Option<i16>,
    pub equipment: Vec<String>,
    pub status: String,
    pub source: String,
    pub coach_notes: Option<String>,
    pub user_notes: Option<String>,
    pub is_template: bool,
    pub completed_at: Option<DateTime<Utc>>,
    pub completed_by: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Reserved for future agent provenance; serialized as `null` today.
    pub agent_name: Option<String>,
    /// Estimated minutes per phase (warmup/main/cooldown), computed from the
    /// routine items' sets, work duration/reps and rest.
    pub phase_minutes: BTreeMap<String, f64>,
    pub items: Vec<WorkoutItemWire>,
    pub active_session: Option<SessionWire>,
}

/// Create/update response carrying the workout plus non-blocking warnings
/// (`estimated_minutes` deviating more than 15% from `planned_minutes`).
#[derive(Debug, Clone, Serialize)]
pub struct WorkoutWithWarnings {
    #[serde(flatten)]
    pub workout: WorkoutWire,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SetLogWire {
    pub id: Uuid,
    pub session_id: Uuid,
    pub workout_item_id: Option<Uuid>,
    pub exercise_id: Option<String>,
    pub exercise_name: String,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub phase: String,
    pub set_number: i16,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub weight: Option<Decimal>,
    pub notes: Option<String>,
    /// Alias of `created_at` expected by `ExerciseSetLogWire`.
    pub completed_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionWire {
    pub id: Uuid,
    pub user_id: Uuid,
    /// Nullable only after an explicit routine deletion (history preserved).
    pub workout_id: Option<Uuid>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_seconds: Option<i32>,
    pub quick_complete: bool,
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub notes: Option<String>,
    /// Body-weight snapshot (kg) captured when the session finished.
    pub weight_kg: Option<f64>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub workout_title: Option<String>,
    pub workout_focus: Option<String>,
    pub workout_date: Option<NaiveDate>,
    pub set_logs: Vec<SetLogWire>,
    pub total_sets: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExerciseUserNoteWire {
    pub workout_id: Uuid,
    pub date: Option<NaiveDate>,
    pub text: String,
}

/// `GET /api/exercise/context` response. Contains the exact frontend contract
/// keys plus the MCP S6 extras (`recent_sessions`, `last_done_by_exercise`,
/// `muscle_status`, `today`).
#[derive(Debug, Serialize)]
pub struct ContextResponse {
    pub planned_workouts: Vec<WorkoutWire>,
    pub unconfirmed_past: Vec<WorkoutWire>,
    pub profile: Option<ProfileResponse>,
    pub profile_complete: bool,
    pub adherence: crate::exercise::metrics::AdherenceSummary,
    pub hints: Vec<String>,
    pub user_notes: Vec<ExerciseUserNoteWire>,
    pub recent_sessions: Vec<SessionWire>,
    pub last_done_by_exercise: Vec<crate::exercise::metrics::LastDoneByExercise>,
    pub muscle_status: BTreeMap<String, crate::exercise::metrics::MuscleStatusEntry>,
    /// Body summary from the shared body service (same numbers as
    /// `GET /api/exercise/body`).
    pub body: BodySummary,
    pub today: NaiveDate,
    pub days_back: i64,
    pub days_ahead: i64,
}

// ---------------------------------------------------------------------------
// Database rows
// ---------------------------------------------------------------------------

#[derive(Debug, sqlx::FromRow)]
pub struct ProfileRow {
    pub user_id: Uuid,
    pub equipment: Vec<String>,
    pub level: Option<String>,
    pub goals: Option<String>,
    pub limitations: Option<String>,
    pub days_per_week: Option<i16>,
    pub default_minutes: Option<i16>,
    pub notes: Option<String>,
    pub height_cm: Option<f64>,
    pub birth_date: Option<NaiveDate>,
    pub sex_for_formula: Option<String>,
    pub activity_level: Option<String>,
    pub target_weight_kg: Option<f64>,
    pub bmr_override_kcal: Option<i32>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<ProfileRow> for ProfileResponse {
    fn from(row: ProfileRow) -> Self {
        Self {
            user_id: row.user_id,
            equipment: row.equipment,
            level: row.level,
            goals: row.goals,
            limitations: row.limitations,
            days_per_week: row.days_per_week,
            default_minutes: row.default_minutes,
            notes: row.notes,
            height_cm: row.height_cm,
            birth_date: row.birth_date,
            sex_for_formula: row.sex_for_formula,
            activity_level: row.activity_level,
            target_weight_kg: row.target_weight_kg,
            bmr_override_kcal: row.bmr_override_kcal,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Debug, sqlx::FromRow)]
pub struct CatalogRow {
    pub id: String,
    pub name: String,
    pub force: Option<String>,
    pub level: Option<String>,
    pub mechanic: Option<String>,
    pub equipment: Vec<String>,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub instructions: Vec<String>,
    pub category: Option<String>,
    pub images: Vec<String>,
    pub source: String,
    pub name_es: Option<String>,
    pub instructions_es: Option<Vec<String>>,
    pub active: bool,
    pub user_id: Option<Uuid>,
    pub home_only: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<CatalogRow> for CatalogExerciseResponse {
    fn from(row: CatalogRow) -> Self {
        Self {
            id: row.id,
            name: row.name,
            force: row.force,
            level: row.level,
            mechanic: row.mechanic,
            equipment: row.equipment,
            primary_muscles: row.primary_muscles,
            secondary_muscles: row.secondary_muscles,
            instructions: row.instructions,
            category: row.category,
            images: row.images,
            source: row.source,
            name_es: row.name_es,
            instructions_es: row.instructions_es,
            active: row.active,
            user_id: row.user_id,
            home_only: row.home_only,
            media: Vec::new(),
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Debug, sqlx::FromRow)]
pub struct WorkoutRow {
    pub id: Uuid,
    pub date: Option<NaiveDate>,
    pub title: String,
    pub focus: Option<String>,
    pub planned_minutes: Option<i16>,
    pub estimated_minutes: Option<i16>,
    pub equipment: Vec<String>,
    pub status: String,
    pub source: String,
    pub coach_notes: Option<String>,
    pub user_notes: Option<String>,
    pub is_template: bool,
    pub completed_at: Option<DateTime<Utc>>,
    pub completed_by: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct WorkoutItemRow {
    pub id: Uuid,
    pub position: i32,
    pub phase: String,
    pub exercise_id: Option<String>,
    pub custom_name: Option<String>,
    pub sets: i16,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub rest_seconds: i32,
    pub target_weight: Option<Decimal>,
    pub notes: Option<String>,
    pub exercise_name: Option<String>,
    pub name_es: Option<String>,
    pub equipment: Option<Vec<String>>,
}

impl From<WorkoutItemRow> for WorkoutItemWire {
    fn from(row: WorkoutItemRow) -> Self {
        Self {
            id: row.id,
            position: row.position,
            phase: row.phase,
            exercise_id: row.exercise_id,
            exercise_name: row.exercise_name,
            name_es: row.name_es,
            custom_name: row.custom_name,
            equipment: row.equipment,
            sets: row.sets,
            reps: row.reps,
            duration_seconds: row.duration_seconds,
            rest_seconds: row.rest_seconds,
            target_weight: row.target_weight,
            notes: row.notes,
            has_media: false,
        }
    }
}

#[derive(Debug, sqlx::FromRow)]
pub struct SessionRow {
    pub id: Uuid,
    pub user_id: Uuid,
    pub workout_id: Option<Uuid>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_seconds: Option<i32>,
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub notes: Option<String>,
    pub quick_complete: bool,
    pub weight_kg: Option<f64>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub workout_title: Option<String>,
    pub workout_focus: Option<String>,
    pub workout_date: Option<NaiveDate>,
}

#[derive(Debug, sqlx::FromRow)]
pub struct SetLogRow {
    pub id: Uuid,
    pub session_id: Uuid,
    pub workout_item_id: Option<Uuid>,
    pub exercise_id: Option<String>,
    pub exercise_name: String,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub phase: String,
    pub set_number: i16,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub weight: Option<Decimal>,
    pub notes: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<SetLogRow> for SetLogWire {
    fn from(row: SetLogRow) -> Self {
        Self {
            id: row.id,
            session_id: row.session_id,
            workout_item_id: row.workout_item_id,
            exercise_id: row.exercise_id,
            exercise_name: row.exercise_name,
            primary_muscles: row.primary_muscles,
            secondary_muscles: row.secondary_muscles,
            phase: row.phase,
            set_number: row.set_number,
            reps: row.reps,
            duration_seconds: row.duration_seconds,
            weight: row.weight,
            notes: row.notes,
            completed_at: row.created_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}
