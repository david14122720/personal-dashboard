//! Pure validation and normalization for the exercise module.
//!
//! Everything here takes plain values (no database, no `PgPool`) so the rules
//! can be unit-tested directly and reused by every route. Messages are concise,
//! actionable Spanish because `VALIDATION_ERROR` / `CONFLICT` messages are
//! surfaced verbatim through the frontend `serverMessage` helper.

use std::collections::HashSet;
use std::str::FromStr;

use chrono::NaiveDate;
use rust_decimal::Decimal;
use serde::Deserialize;

use crate::error::AppError;
use crate::exercise::dates::today_bogota;
use crate::exercise::models::{
    CatalogQuery, DecimalInput, UpdateProfileRequest, WorkoutFeedbackRequest, WorkoutItemInput,
};

pub const MAX_TITLE_LEN: usize = 200;
pub const MAX_TEXT_LEN: usize = 4000;
pub const MAX_NOTES_LEN: usize = 4000;
pub const MAX_DISCOMFORT_LEN: usize = 2000;
pub const MAX_ITEM_NOTES_LEN: usize = 2000;
pub const MAX_TOKEN_LEN: usize = 64;
pub const MAX_TOKEN_COUNT: usize = 32;
pub const MAX_INSTRUCTIONS: usize = 100;
pub const MAX_INSTRUCTION_LEN: usize = 2000;
pub const MAX_IMAGES: usize = 20;
pub const MAX_IMAGE_URL_LEN: usize = 500;
pub const MAX_ITEMS_PER_WORKOUT: usize = 100;
pub const DEFAULT_CATALOG_LIMIT: i64 = 50;
pub const MAX_CATALOG_LIMIT: i64 = 200;
pub const MAX_WEIGHT: Decimal = Decimal::from_parts(10_000, 0, 0, false, 0);

/// Serde helper: missing field -> `None`, explicit `null` -> `Some(None)`,
/// value -> `Some(Some(value))`. Used by PATCH DTOs so a caller can clear a
/// nullable field without overloading blank strings.
pub fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Parse a strict `YYYY-MM-DD` calendar date.
pub fn parse_date(raw: &str, field: &str) -> Result<NaiveDate, AppError> {
    let trimmed = raw.trim();
    let well_formed =
        trimmed.len() == 10 && trimmed.as_bytes()[4] == b'-' && trimmed.as_bytes()[7] == b'-';
    if !well_formed {
        return Err(AppError::Validation(format!(
            "la fecha ({field}) debe tener el formato YYYY-MM-DD"
        )));
    }
    NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").map_err(|_| {
        AppError::Validation(format!(
            "la fecha ({field}) debe ser una fecha de calendario válida YYYY-MM-DD"
        ))
    })
}

pub fn parse_optional_date(
    raw: Option<&str>,
    field: &str,
) -> Result<Option<NaiveDate>, AppError> {
    match raw {
        Some(value) => parse_date(value, field).map(Some),
        None => Ok(None),
    }
}

/// Required text: trimmed, 1..max chars, no NUL bytes.
pub fn require_text(raw: &str, max: usize, field: &str) -> Result<String, AppError> {
    let value = raw.trim();
    if value.is_empty() {
        return Err(AppError::Validation(format!(
            "{field} es obligatorio y no puede estar vacío"
        )));
    }
    if value.chars().count() > max || value.contains('\0') {
        return Err(AppError::Validation(format!(
            "{field} debe tener entre 1 y {max} caracteres"
        )));
    }
    Ok(value.to_string())
}

/// Optional text: trim, blank -> `None`, validate length and NUL bytes.
pub fn normalize_optional_text(
    value: Option<&str>,
    max: usize,
    field: &str,
) -> Result<Option<String>, AppError> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max || trimmed.contains('\0') {
        return Err(AppError::Validation(format!(
            "{field} debe tener como máximo {max} caracteres"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

/// Normalize equipment tokens: lowercase, trim, dedupe, drop `body only`
/// (no equipment required), reject NUL/overlong tokens.
///
/// The stored representation is the same as the catalog: an empty array means
/// "no equipment needed". Returning a deduplicated ordered list keeps query
/// behavior deterministic.
pub fn normalize_equipment(values: &[String]) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in values {
        let token = raw.trim().to_lowercase();
        if token.is_empty() || token == "body only" {
            continue;
        }
        if token.len() > MAX_TOKEN_LEN || token.contains('\0') {
            return Err(AppError::Validation(format!(
                "cada equipo debe ser un token de hasta {MAX_TOKEN_LEN} caracteres"
            )));
        }
        if seen.insert(token.clone()) {
            out.push(token);
        }
        if out.len() > MAX_TOKEN_COUNT {
            return Err(AppError::Validation(format!(
                "no se pueden indicar más de {MAX_TOKEN_COUNT} equipos"
            )));
        }
    }
    Ok(out)
}

/// Normalize a single equipment filter token.
pub fn normalize_equipment_token(raw: &str, field: &str) -> Result<String, AppError> {
    let token = raw.trim().to_lowercase();
    if token.is_empty() {
        return Err(AppError::Validation(format!(
            "{field} no puede estar vacío"
        )));
    }
    if token.len() > MAX_TOKEN_LEN || token.contains('\0') {
        return Err(AppError::Validation(format!(
            "{field} debe ser un token de hasta {MAX_TOKEN_LEN} caracteres"
        )));
    }
    Ok(token)
}

/// Normalize muscle tokens: lowercase, trim, dedupe, max 32.
pub fn normalize_muscles(values: &[String]) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in values {
        let token = raw.trim().to_lowercase();
        if token.is_empty() {
            continue;
        }
        if token.len() > MAX_TOKEN_LEN || token.contains('\0') {
            return Err(AppError::Validation(format!(
                "cada músculo debe ser un token de hasta {MAX_TOKEN_LEN} caracteres"
            )));
        }
        if seen.insert(token.clone()) {
            out.push(token);
        }
        if out.len() > MAX_TOKEN_COUNT {
            return Err(AppError::Validation(format!(
                "no se pueden indicar más de {MAX_TOKEN_COUNT} músculos"
            )));
        }
    }
    Ok(out)
}

/// Normalize instruction lines: trim, drop blanks, validate count and length.
pub fn normalize_instructions(values: &[String]) -> Result<Vec<String>, AppError> {
    let mut out = Vec::new();
    for raw in values {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.chars().count() > MAX_INSTRUCTION_LEN || line.contains('\0') {
            return Err(AppError::Validation(format!(
                "cada instrucción debe tener como máximo {MAX_INSTRUCTION_LEN} caracteres"
            )));
        }
        out.push(line.to_string());
        if out.len() > MAX_INSTRUCTIONS {
            return Err(AppError::Validation(format!(
                "no se pueden indicar más de {MAX_INSTRUCTIONS} instrucciones"
            )));
        }
    }
    Ok(out)
}

/// Images are remote URLs only (never local/vendored paths): exact `https://`
/// URLs on the shared image-host allowlist from `exercise::media`.
pub fn normalize_images(values: &[String]) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in values {
        let url = raw.trim();
        if url.is_empty() {
            continue;
        }
        if url.len() > MAX_IMAGE_URL_LEN {
            return Err(AppError::Validation(format!(
                "images solo acepta URLs https:// de hasta {MAX_IMAGE_URL_LEN} caracteres"
            )));
        }
        let url = crate::exercise::media::normalize_image_url(url)?;
        if seen.insert(url.clone()) {
            out.push(url);
        }
        if out.len() > MAX_IMAGES {
            return Err(AppError::Validation(format!(
                "no se pueden indicar más de {MAX_IMAGES} imágenes"
            )));
        }
    }
    Ok(out)
}

/// Normalize an optional catalog exercise id (generated when omitted).
pub fn validate_custom_exercise_id(raw: Option<&str>) -> Result<Option<String>, AppError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let id = raw.trim();
    if id.is_empty() {
        return Ok(None);
    }
    if id.len() > 128
        || id.contains('\0')
        || id.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(AppError::Validation(
            "id debe ser un identificador sin espacios de hasta 128 caracteres".into(),
        ));
    }
    Ok(Some(id.to_string()))
}

pub fn validate_level(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None => Ok(None),
        Some("") => Ok(None),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "beginner" | "intermediate" | "expert") {
                Ok(Some(value))
            } else {
                Err(AppError::Validation(
                    "level debe ser beginner, intermediate o expert".into(),
                ))
            }
        }
    }
}

pub fn validate_force(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None => Ok(None),
        Some("") => Ok(None),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "push" | "pull" | "static") {
                Ok(Some(value))
            } else {
                Err(AppError::Validation(
                    "force debe ser push, pull o static".into(),
                ))
            }
        }
    }
}

pub fn validate_mechanic(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None => Ok(None),
        Some("") => Ok(None),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "compound" | "isolation") {
                Ok(Some(value))
            } else {
                Err(AppError::Validation(
                    "mechanic debe ser compound o isolation".into(),
                ))
            }
        }
    }
}

pub fn validate_phase(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim) {
        None => Ok("main".to_string()),
        Some("") => Ok("main".to_string()),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "warmup" | "main" | "cooldown") {
                Ok(value)
            } else {
                Err(AppError::Validation(
                    "phase debe ser warmup, main o cooldown".into(),
                ))
            }
        }
    }
}

pub fn validate_workout_source(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim) {
        None => Ok("manual".to_string()),
        Some("") => Ok("manual".to_string()),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "agent" | "manual" | "template") {
                Ok(value)
            } else {
                Err(AppError::Validation(
                    "source debe ser agent, manual o template".into(),
                ))
            }
        }
    }
}

pub fn validate_workout_status(raw: &str) -> Result<String, AppError> {
    let value = raw.trim().to_lowercase();
    if matches!(value.as_str(), "planned" | "in_progress" | "done" | "skipped") {
        Ok(value)
    } else {
        Err(AppError::Validation(
            "status debe ser planned, in_progress, done o skipped".into(),
        ))
    }
}

/// `workout_set_status` only accepts planned/in_progress targets. `done` and
/// `skipped` point the caller to the explicit completion/skip paths.
pub fn validate_set_status_target(raw: &str) -> Result<String, AppError> {
    let value = raw.trim().to_lowercase();
    match value.as_str() {
        "planned" | "in_progress" => Ok(value),
        "done" => Err(AppError::Validation(
            "no se puede marcar una rutina como done por este endpoint: usa POST /api/exercise/workouts/{id}/complete o POST /api/exercise/sessions/{session_id}/finish".into(),
        )),
        "skipped" => Err(AppError::Validation(
            "no se puede omitir una rutina por este endpoint: usa POST /api/exercise/workouts/{id}/skip".into(),
        )),
        _ => Err(AppError::Validation(
            "status solo acepta planned o in_progress; una rutina nunca se marca done automáticamente".into(),
        )),
    }
}

pub fn validate_completed_by(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim) {
        None => Ok("ui".to_string()),
        Some("") => Ok("ui".to_string()),
        Some(v) => {
            let value = v.to_lowercase();
            if matches!(value.as_str(), "ui" | "agent_on_user_request") {
                Ok(value)
            } else {
                Err(AppError::Validation(
                    "completed_by debe ser ui o agent_on_user_request".into(),
                ))
            }
        }
    }
}

pub fn validate_rpe(raw: Option<i16>) -> Result<Option<i16>, AppError> {
    match raw {
        None => Ok(None),
        Some(v) if (1..=10).contains(&v) => Ok(Some(v)),
        Some(_) => Err(AppError::Validation(
            "rpe debe ser un entero entre 1 y 10".into(),
        )),
    }
}

pub fn validate_energy(raw: Option<i16>) -> Result<Option<i16>, AppError> {
    match raw {
        None => Ok(None),
        Some(v) if (1..=5).contains(&v) => Ok(Some(v)),
        Some(_) => Err(AppError::Validation(
            "energy debe ser un entero entre 1 y 5".into(),
        )),
    }
}

/// Parse an optional weight (`number | string | null`) into `NUMERIC(8,2)`
/// bounds: `0 <= w <= 10000` and at most 2 decimal places.
pub fn parse_weight(
    input: Option<&DecimalInput>,
    field: &str,
) -> Result<Option<Decimal>, AppError> {
    let Some(input) = input else {
        return Ok(None);
    };
    let raw = match input {
        DecimalInput::Number(n) => n.to_string(),
        DecimalInput::String(s) => s.trim().to_string(),
    };
    let value = Decimal::from_str(&raw).map_err(|_| {
        AppError::Validation(format!(
            "{field} debe ser un número no negativo con máximo 2 decimales (<= 10000)"
        ))
    })?;
    if value < Decimal::ZERO || value > MAX_WEIGHT || value.scale() > 2 {
        return Err(AppError::Validation(format!(
            "{field} debe ser un número no negativo con máximo 2 decimales (<= 10000)"
        )));
    }
    Ok(Some(value))
}

pub fn validate_optional_weight(
    raw: Option<DecimalInput>,
    field: &str,
) -> Result<Option<Decimal>, AppError> {
    parse_weight(raw.as_ref(), field)
}

/// Parse a JSON number or decimal string into a bounded NUMERIC with at most
/// `max_scale` decimal places. Used by body profile and measurement inputs.
pub fn parse_decimal_bounded(
    input: &DecimalInput,
    field: &str,
    min: Decimal,
    max: Decimal,
    max_scale: u32,
) -> Result<Decimal, AppError> {
    let raw = match input {
        DecimalInput::Number(n) => n.to_string(),
        DecimalInput::String(s) => s.trim().to_string(),
    };
    let value = Decimal::from_str(&raw).map_err(|_| {
        AppError::Validation(format!(
            "{field} debe ser un número entre {min} y {max} con máximo {max_scale} decimales"
        ))
    })?;
    if value < min || value > max || value.scale() > max_scale {
        return Err(AppError::Validation(format!(
            "{field} debe ser un número entre {min} y {max} con máximo {max_scale} decimales"
        )));
    }
    Ok(value)
}

pub fn validate_sex_for_formula(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(value) => {
            let normalized = value.to_lowercase();
            if matches!(normalized.as_str(), "male" | "female") {
                Ok(Some(normalized))
            } else {
                Err(AppError::Validation(
                    "sex_for_formula debe ser male o female".into(),
                ))
            }
        }
    }
}

pub fn validate_activity_level(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(value) => {
            let normalized = value.to_lowercase();
            if matches!(
                normalized.as_str(),
                "sedentary" | "light" | "moderate" | "high" | "very_high"
            ) {
                Ok(Some(normalized))
            } else {
                Err(AppError::Validation(
                    "activity_level debe ser sedentary, light, moderate, high o very_high".into(),
                ))
            }
        }
    }
}

/// Validate a birth date: strict YYYY-MM-DD, not in the future (America/Bogota)
/// and not before a plausible adult lifespan bound (1900-01-01).
pub fn validate_birth_date(raw: Option<&str>) -> Result<Option<NaiveDate>, AppError> {
    let Some(raw) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let date = parse_date(raw, "birth_date")?;
    let min = NaiveDate::from_ymd_opt(1900, 1, 1).expect("valid date");
    if date < min {
        return Err(AppError::Validation(
            "birth_date debe ser una fecha posterior a 1900-01-01".into(),
        ));
    }
    if date > today_bogota() {
        return Err(AppError::Validation(
            "birth_date no puede ser una fecha futura".into(),
        ));
    }
    Ok(Some(date))
}

/// Validate an optional measurement date (`YYYY-MM-DD`, not future, not before
/// 1900-01-01) in America/Bogota.
pub fn validate_measurement_date(raw: &str, field: &str) -> Result<NaiveDate, AppError> {
    let date = parse_date(raw, field)?;
    let min = NaiveDate::from_ymd_opt(1900, 1, 1).expect("valid date");
    if date < min {
        return Err(AppError::Validation(format!(
            "{field} debe ser una fecha posterior a 1900-01-01"
        )));
    }
    if date > today_bogota() {
        return Err(AppError::Validation(format!(
            "{field} no puede ser una fecha futura (hoy en Bogotá es {})",
            today_bogota().format("%Y-%m-%d")
        )));
    }
    Ok(date)
}

pub fn validate_measurement_source(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok("manual".to_string()),
        Some(value) => {
            let normalized = value.to_lowercase();
            if matches!(normalized.as_str(), "manual" | "agent" | "import") {
                Ok(normalized)
            } else {
                Err(AppError::Validation(
                    "source debe ser manual, agent o import".into(),
                ))
            }
        }
    }
}

/// `GET /api/exercise/body?range=` accepts `Nd` with `1 <= N <= 365`;
/// default `90d` (the documented 7d/30d/90d/180d/365d presets are all `Nd`).
pub fn parse_body_range(raw: Option<&str>) -> Result<i64, AppError> {
    let Some(raw) = raw else {
        return Ok(90);
    };
    let value = raw.trim().to_lowercase();
    let Some(days_raw) = value.strip_suffix('d') else {
        return Err(AppError::Validation(
            "range debe tener el formato Nd (por ejemplo 7d, 30d, 90d, 180d, 365d), con 1 <= N <= 365"
                .into(),
        ));
    };
    let days: i64 = days_raw.parse().map_err(|_| {
        AppError::Validation(
            "range debe tener el formato Nd (por ejemplo 7d, 30d, 90d, 180d, 365d), con 1 <= N <= 365"
                .into(),
        )
    })?;
    if !(1..=365).contains(&days) {
        return Err(AppError::Validation(
            "range debe ser Nd con 1 <= N <= 365 (por ejemplo 7d, 30d, 90d, 180d)".into(),
        ));
    }
    Ok(days)
}

/// Profile completeness contract (S1): `height_cm`, a current weight
/// measurement, `birth_date`, and (`sex_for_formula` OR `bmr_override_kcal`)
/// must all be present. Existing profile fields (`level`, `limitations`, ...)
/// remain stored and editable but no longer gate completeness.
pub fn profile_complete(
    height_cm: Option<f64>,
    birth_date: Option<NaiveDate>,
    sex_for_formula: Option<&str>,
    bmr_override_kcal: Option<i32>,
    has_current_weight: bool,
) -> bool {
    let height = height_cm.is_some_and(|value| value > 0.0);
    let sex = sex_for_formula.is_some_and(|value| matches!(value.trim(), "male" | "female"));
    height && birth_date.is_some() && has_current_weight && (sex || bmr_override_kcal.is_some())
}

#[derive(Debug, Clone)]
pub struct ValidatedProfile {
    pub equipment: Vec<String>,
    pub level: Option<String>,
    pub goals: Option<String>,
    pub limitations: Option<String>,
    pub days_per_week: Option<i16>,
    pub default_minutes: Option<i16>,
    pub notes: Option<String>,
    pub height_cm: Option<Decimal>,
    pub birth_date: Option<NaiveDate>,
    pub sex_for_formula: Option<String>,
    pub activity_level: Option<String>,
    pub target_weight_kg: Option<Decimal>,
    pub bmr_override_kcal: Option<i32>,
}

/// Validate a full PUT profile body. Omitted fields replace with empty/null
/// (PUT semantics); agents can fetch `GET /profile` first to merge.
pub fn validate_profile_request(
    body: &UpdateProfileRequest,
) -> Result<ValidatedProfile, AppError> {
    let equipment = normalize_equipment(body.equipment.as_deref().unwrap_or(&[]))?;
    let level = validate_level(body.level.as_deref())?;
    let goals = normalize_optional_text(body.goals.as_deref(), MAX_TEXT_LEN, "goals")?;
    let limitations = normalize_optional_text(
        body.limitations.as_deref(),
        MAX_TEXT_LEN,
        "limitations",
    )?;
    let days_per_week = match body.days_per_week {
        None => None,
        Some(v) if (1..=7).contains(&v) => Some(v),
        Some(_) => {
            return Err(AppError::Validation(
                "days_per_week debe ser un entero entre 1 y 7".into(),
            ))
        }
    };
    let default_minutes = match body.default_minutes {
        None => None,
        Some(v) if (1..=600).contains(&v) => Some(v),
        Some(_) => {
            return Err(AppError::Validation(
                "default_minutes debe ser un entero entre 1 y 600".into(),
            ))
        }
    };
    let notes = normalize_optional_text(body.notes.as_deref(), MAX_TEXT_LEN, "notes")?;
    let height_cm = body
        .height_cm
        .as_ref()
        .map(|input| {
            parse_decimal_bounded(
                input,
                "height_cm",
                Decimal::from(50),
                Decimal::from(250),
                2,
            )
        })
        .transpose()?;
    let birth_date = validate_birth_date(body.birth_date.as_deref())?;
    let sex_for_formula = validate_sex_for_formula(body.sex_for_formula.as_deref())?;
    let activity_level = validate_activity_level(body.activity_level.as_deref())?;
    let target_weight_kg = body
        .target_weight_kg
        .as_ref()
        .map(|input| {
            parse_decimal_bounded(
                input,
                "target_weight_kg",
                Decimal::from(20),
                Decimal::from(500),
                2,
            )
        })
        .transpose()?;
    let bmr_override_kcal = match body.bmr_override_kcal {
        None => None,
        Some(v) if (500..=10_000).contains(&v) => Some(v),
        Some(_) => {
            return Err(AppError::Validation(
                "bmr_override_kcal debe ser un entero entre 500 y 10000".into(),
            ))
        }
    };
    Ok(ValidatedProfile {
        equipment,
        level,
        goals,
        limitations,
        days_per_week,
        default_minutes,
        notes,
        height_cm,
        birth_date,
        sex_for_formula,
        activity_level,
        target_weight_kg,
        bmr_override_kcal,
    })
}

#[derive(Debug, Clone)]
pub struct ValidatedWorkoutItem {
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
}

/// Pure shape validation for one workout item. Database existence/activity of
/// `exercise_id` is checked by the service layer.
pub fn validate_workout_item_shape(
    input: &WorkoutItemInput,
    fallback_position: i32,
) -> Result<ValidatedWorkoutItem, AppError> {
    let position = input.position.unwrap_or(fallback_position);
    if !(0..=100_000).contains(&position) {
        return Err(AppError::Validation(
            "position debe ser un entero >= 0".into(),
        ));
    }
    let phase = validate_phase(input.phase.as_deref())?;
    let exercise_id = input
        .exercise_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let custom_name = normalize_optional_text(
        input.custom_name.as_deref(),
        MAX_TITLE_LEN,
        "custom_name",
    )?;
    if exercise_id.is_none() && custom_name.is_none() {
        return Err(AppError::Validation(
            "cada item debe indicar exercise_id del catálogo o custom_name".into(),
        ));
    }
    let sets = input.sets.unwrap_or(1);
    if !(1..=50).contains(&sets) {
        return Err(AppError::Validation(
            "sets debe ser un entero entre 1 y 50".into(),
        ));
    }
    if let Some(reps) = input.reps {
        if !(1..=1000).contains(&reps) {
            return Err(AppError::Validation(
                "reps debe ser un entero entre 1 y 1000".into(),
            ));
        }
    }
    if let Some(duration) = input.duration_seconds {
        if !(1..=36_000).contains(&duration) {
            return Err(AppError::Validation(
                "duration_seconds debe ser un entero entre 1 y 36000".into(),
            ));
        }
    }
    if input.reps.is_none() && input.duration_seconds.is_none() {
        return Err(AppError::Validation(
            "cada item debe indicar reps o duration_seconds".into(),
        ));
    }
    let rest_seconds = input.rest_seconds.unwrap_or(0);
    if !(0..=3600).contains(&rest_seconds) {
        return Err(AppError::Validation(
            "rest_seconds debe ser un entero entre 0 y 3600".into(),
        ));
    }
    let target_weight = parse_weight(input.target_weight.as_ref(), "target_weight")?;
    let notes = normalize_optional_text(
        input.notes.as_deref(),
        MAX_ITEM_NOTES_LEN,
        "notes",
    )?;
    Ok(ValidatedWorkoutItem {
        position,
        phase,
        exercise_id,
        custom_name,
        sets,
        reps: input.reps,
        duration_seconds: input.duration_seconds,
        rest_seconds,
        target_weight,
        notes,
    })
}

/// Validate an item list: shape + unique positions. Missing positions default
/// to their array index.
pub fn validate_items_shape(
    inputs: &[WorkoutItemInput],
) -> Result<Vec<ValidatedWorkoutItem>, AppError> {
    if inputs.len() > MAX_ITEMS_PER_WORKOUT {
        return Err(AppError::Validation(format!(
            "una rutina no puede tener más de {MAX_ITEMS_PER_WORKOUT} items"
        )));
    }
    let mut out = Vec::with_capacity(inputs.len());
    let mut positions = HashSet::new();
    for (index, input) in inputs.iter().enumerate() {
        let item = validate_workout_item_shape(input, index as i32)?;
        if !positions.insert(item.position) {
            return Err(AppError::Validation(format!(
                "position duplicada ({}): cada item debe tener una position única",
                item.position
            )));
        }
        out.push(item);
    }
    Ok(out)
}

/// Warning when `estimated_minutes` deviates more than 15% from
/// `planned_minutes` (S8). Exact integer math avoids float edge issues.
pub fn estimated_minutes_warnings(
    planned_minutes: Option<i16>,
    estimated_minutes: Option<i16>,
) -> Vec<String> {
    let (Some(planned), Some(estimated)) = (planned_minutes, estimated_minutes) else {
        return Vec::new();
    };
    if planned <= 0 {
        return Vec::new();
    }
    let diff = i64::from(estimated) - i64::from(planned);
    if diff.abs() * 100 > i64::from(planned) * 15 {
        vec![format!(
            "estimated_minutes ({estimated}) se desvía más de 15% de planned_minutes ({planned}); ajusta la rutina o los minutos"
        )]
    } else {
        Vec::new()
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedFeedback {
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub notes: Option<String>,
    pub completed_by: String,
}

pub fn validate_feedback(body: &WorkoutFeedbackRequest) -> Result<ValidatedFeedback, AppError> {
    let rpe = validate_rpe(body.rpe)?;
    let energy = validate_energy(body.energy)?;
    let discomfort = normalize_optional_text(
        body.discomfort.as_deref(),
        MAX_DISCOMFORT_LEN,
        "discomfort",
    )?;
    let notes = normalize_optional_text(body.notes.as_deref(), MAX_NOTES_LEN, "notes")?;
    let completed_by = validate_completed_by(body.completed_by.as_deref())?;
    Ok(ValidatedFeedback {
        rpe,
        energy,
        discomfort,
        notes,
        completed_by,
    })
}

/// Validate context lookback/ahead query bounds.
pub fn validate_context_days(
    days_back: Option<i64>,
    days_ahead: Option<i64>,
) -> Result<(i64, i64), AppError> {
    let days_back = days_back.unwrap_or(14);
    if !(1..=365).contains(&days_back) {
        return Err(AppError::Validation(
            "days_back debe ser un entero entre 1 y 365".into(),
        ));
    }
    let days_ahead = days_ahead.unwrap_or(3);
    if !(0..=30).contains(&days_ahead) {
        return Err(AppError::Validation(
            "days_ahead debe ser un entero entre 0 y 30".into(),
        ));
    }
    Ok((days_back, days_ahead))
}

/// Parsed catalog filters (all optional except the bounded limit).
#[derive(Debug, Clone)]
pub struct CatalogFilters {
    pub text: Option<String>,
    pub muscle: Option<String>,
    pub equipment: Option<String>,
    pub level: Option<String>,
    pub category: Option<String>,
    pub home_only: bool,
    pub limit: i64,
    pub include_inactive: bool,
}

pub fn validate_catalog_query(query: &CatalogQuery) -> Result<CatalogFilters, AppError> {
    if query.q.is_some() && query.text.is_some() {
        return Err(AppError::Validation(
            "usa solo uno de q o text para la búsqueda".into(),
        ));
    }
    let raw_text = query.q.as_deref().or(query.text.as_deref());
    let text = match raw_text.map(str::trim) {
        Some(v) if !v.is_empty() => {
            if v.chars().count() > 200 || v.contains('\0') {
                return Err(AppError::Validation(
                    "la búsqueda debe tener como máximo 200 caracteres".into(),
                ));
            }
            Some(v.to_lowercase())
        }
        _ => None,
    };
    let muscle = match query.muscle.as_deref().map(str::trim) {
        Some(v) if !v.is_empty() => Some(normalize_equipment_token(v, "muscle")?),
        _ => None,
    };
    let equipment = match query.equipment.as_deref().map(str::trim) {
        Some(v) if !v.is_empty() => Some(normalize_equipment_token(v, "equipment")?),
        _ => None,
    };
    let level = validate_level(query.level.as_deref())?;
    let category = match query.category.as_deref().map(str::trim) {
        Some(v) if !v.is_empty() => {
            if v.chars().count() > 64 || v.contains('\0') {
                return Err(AppError::Validation(
                    "category debe tener como máximo 64 caracteres".into(),
                ));
            }
            Some(v.to_string())
        }
        _ => None,
    };
    let limit = query.limit.unwrap_or(DEFAULT_CATALOG_LIMIT);
    if !(1..=MAX_CATALOG_LIMIT).contains(&limit) {
        return Err(AppError::Validation(format!(
            "limit debe ser un entero entre 1 y {MAX_CATALOG_LIMIT}"
        )));
    }
    Ok(CatalogFilters {
        text,
        muscle,
        equipment,
        level,
        category,
        home_only: query.home_only.unwrap_or(false),
        limit,
        include_inactive: query.include_inactive.unwrap_or(false),
    })
}

/// `GET /stats?range=` accepts `{n}d` with `1 <= n <= 365`; default `30d`.
pub fn parse_stats_range(raw: Option<&str>) -> Result<i64, AppError> {
    let Some(raw) = raw else {
        return Ok(30);
    };
    let value = raw.trim().to_lowercase();
    let Some(days_raw) = value.strip_suffix('d') else {
        return Err(AppError::Validation(
            "range debe tener el formato Nd (por ejemplo 7d, 14d, 30d, 90d), con 1 <= N <= 365"
                .into(),
        ));
    };
    let days: i64 = days_raw.parse().map_err(|_| {
        AppError::Validation(
            "range debe tener el formato Nd (por ejemplo 7d, 14d, 30d, 90d), con 1 <= N <= 365"
                .into(),
        )
    })?;
    if !(1..=365).contains(&days) {
        return Err(AppError::Validation(
            "range debe ser Nd con 1 <= N <= 365 (por ejemplo 7d, 30d, 90d)".into(),
        ));
    }
    Ok(days)
}

/// Validated catalog create fields.
#[derive(Debug, Clone)]
pub struct ValidatedCatalogCreate {
    pub id: Option<String>,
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
    pub name_es: Option<String>,
    pub instructions_es: Option<Vec<String>>,
    pub active: bool,
}

pub fn validate_catalog_create(
    body: &crate::exercise::models::CreateExerciseRequest,
) -> Result<ValidatedCatalogCreate, AppError> {
    let id = validate_custom_exercise_id(body.id.as_deref())?;
    let name = require_text(&body.name, MAX_TITLE_LEN, "name")?;
    let force = validate_force(body.force.as_deref())?;
    let level = validate_level(body.level.as_deref())?;
    let mechanic = validate_mechanic(body.mechanic.as_deref())?;
    let equipment = normalize_equipment(body.equipment.as_deref().unwrap_or(&[]))?;
    let primary_muscles =
        normalize_muscles(body.primary_muscles.as_deref().unwrap_or(&[]))?;
    let secondary_muscles =
        normalize_muscles(body.secondary_muscles.as_deref().unwrap_or(&[]))?;
    let instructions =
        normalize_instructions(body.instructions.as_deref().unwrap_or(&[]))?;
    let category = normalize_optional_text(body.category.as_deref(), 64, "category")?;
    let images = normalize_images(body.images.as_deref().unwrap_or(&[]))?;
    let name_es = normalize_optional_text(body.name_es.as_deref(), MAX_TITLE_LEN, "name_es")?;
    let instructions_es = match body.instructions_es.as_deref() {
        None => None,
        Some(lines) => {
            let normalized = normalize_instructions(lines)?;
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        }
    };
    Ok(ValidatedCatalogCreate {
        id,
        name,
        force,
        level,
        mechanic,
        equipment,
        primary_muscles,
        secondary_muscles,
        instructions,
        category,
        images,
        name_es,
        instructions_es,
        active: body.active.unwrap_or(true),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn assert_422(err: AppError) {
        let resp = axum::response::IntoResponse::into_response(err);
        assert_eq!(resp.status(), axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn equipment_tokens_are_lowercased_trimmed_deduped_and_drop_body_only() {
        let got = normalize_equipment(&[
            " Bands ".into(),
            "body only".into(),
            "bands".into(),
            "Dumbbell".into(),
            "".into(),
        ])
        .unwrap();
        assert_eq!(got, vec!["bands", "dumbbell"]);
    }

    #[test]
    fn weight_accepts_number_or_string_and_bounds() {
        let num = DecimalInput::Number(serde_json::Number::from_f64(12.5).unwrap());
        let text = DecimalInput::String("15.25".into());
        assert_eq!(
            parse_weight(Some(&num), "w").unwrap(),
            Some(Decimal::from_str("12.5").unwrap())
        );
        assert_eq!(
            parse_weight(Some(&text), "w").unwrap(),
            Some(Decimal::from_str("15.25").unwrap())
        );
        for bad in [
            DecimalInput::String("-1".into()),
            DecimalInput::String("10.005".into()),
            DecimalInput::String("10000.01".into()),
            DecimalInput::String("abc".into()),
        ] {
            assert_422(parse_weight(Some(&bad), "w").unwrap_err());
        }
    }

    #[test]
    fn estimated_minutes_warns_only_above_15_percent() {
        assert!(estimated_minutes_warnings(Some(20), Some(23)).is_empty());
        assert!(estimated_minutes_warnings(Some(20), Some(23)).is_empty());
        assert!(!estimated_minutes_warnings(Some(20), Some(24)).is_empty());
        assert!(!estimated_minutes_warnings(Some(20), Some(16)).is_empty());
        assert!(estimated_minutes_warnings(None, Some(99)).is_empty());
    }

    #[test]
    fn profile_complete_requires_body_fields_weight_and_sex_or_override() {
        let birth = NaiveDate::from_ymd_opt(1990, 5, 10).unwrap();
        assert!(!profile_complete(Some(175.0), Some(birth), Some("male"), None, false));
        assert!(!profile_complete(None, Some(birth), Some("male"), None, true));
        assert!(!profile_complete(Some(175.0), None, Some("male"), None, true));
        assert!(!profile_complete(Some(175.0), Some(birth), None, None, true));
        assert!(profile_complete(Some(175.0), Some(birth), Some("male"), None, true));
        assert!(profile_complete(Some(175.0), Some(birth), Some("female"), None, true));
        assert!(profile_complete(Some(175.0), Some(birth), None, Some(1800), true));
    }

    #[test]
    fn body_range_parser_defaults_and_bounds() {
        assert_eq!(parse_body_range(None).unwrap(), 90);
        for (raw, expected) in [
            ("7d", 7),
            ("30d", 30),
            ("90d", 90),
            ("180d", 180),
            ("365D", 365),
        ] {
            assert_eq!(parse_body_range(Some(raw)).unwrap(), expected);
        }
        for bad in ["0d", "366d", "30", "month", "7x", ""] {
            assert_422(parse_body_range(Some(bad)).unwrap_err());
        }
    }

    #[test]
    fn items_validate_reps_or_duration_phase_and_unique_positions() {
        let ok: WorkoutItemInput = serde_json::from_value(json!({
            "position": 0, "phase": "warmup", "custom_name": "Movilidad",
            "sets": 2, "duration_seconds": 60, "rest_seconds": 15
        }))
        .unwrap();
        let validated = validate_items_shape(&[ok]).unwrap();
        assert_eq!(validated[0].phase, "warmup");

        let no_metric: WorkoutItemInput = serde_json::from_value(json!({
            "custom_name": "plancha", "sets": 2
        }))
        .unwrap();
        assert_422(validate_items_shape(&[no_metric]).unwrap_err());

        let dup_a: WorkoutItemInput = serde_json::from_value(json!({
            "position": 1, "custom_name": "a", "reps": 10
        }))
        .unwrap();
        let dup_b: WorkoutItemInput = serde_json::from_value(json!({
            "position": 1, "custom_name": "b", "reps": 10
        }))
        .unwrap();
        assert_422(validate_items_shape(&[dup_a, dup_b]).unwrap_err());

        let bad_phase: WorkoutItemInput = serde_json::from_value(json!({
            "phase": "sprint", "custom_name": "a", "reps": 10
        }))
        .unwrap();
        assert_422(validate_items_shape(&[bad_phase]).unwrap_err());
    }

    #[test]
    fn set_status_never_allows_done_and_explains_the_fix() {
        let err = validate_set_status_target("done").unwrap_err();
        match err {
            AppError::Validation(msg) => {
                assert!(msg.contains("complete"));
                assert!(msg.contains("finish"));
            }
            other => panic!("unexpected {other:?}"),
        }
        let err = validate_set_status_target("skipped").unwrap_err();
        match err {
            AppError::Validation(msg) => assert!(msg.contains("/skip")),
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(validate_set_status_target("in_progress").unwrap(), "in_progress");
        assert_eq!(validate_set_status_target("planned").unwrap(), "planned");
        assert_422(validate_set_status_target("done").unwrap_err());
    }

    #[test]
    fn stats_range_parser_accepts_nd_and_rejects_bad_values() {
        assert_eq!(parse_stats_range(None).unwrap(), 30);
        assert_eq!(parse_stats_range(Some("7d")).unwrap(), 7);
        assert_eq!(parse_stats_range(Some("90D")).unwrap(), 90);
        assert_eq!(parse_stats_range(Some("365d")).unwrap(), 365);
        for bad in ["0d", "366d", "30", "month", "7x", ""] {
            assert_422(parse_stats_range(Some(bad)).unwrap_err());
        }
    }

    #[test]
    fn double_option_distinguishes_missing_null_and_value() {
        #[derive(Debug, Deserialize)]
        struct Probe {
            #[serde(default, deserialize_with = "double_option")]
            v: Option<Option<i32>>,
        }
        let missing: Probe = serde_json::from_value(json!({})).unwrap();
        assert_eq!(missing.v, None);
        let null: Probe = serde_json::from_value(json!({"v": null})).unwrap();
        assert_eq!(null.v, Some(None));
        let value: Probe = serde_json::from_value(json!({"v": 5})).unwrap();
        assert_eq!(value.v, Some(Some(5)));
    }

    #[test]
    fn normalize_images_accepts_exact_image_hosts_trims_and_dedupes() {
        let got = normalize_images(&[
            "  https://cdn.jsdelivr.net/gh/a/b@main/x.jpg  ".into(),
            "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg"
                .into(),
            "https://upload.wikimedia.org/wikipedia/commons/x/demo.png".into(),
            "   ".into(),
            "".into(),
            "https://cdn.jsdelivr.net/gh/a/b@main/x.jpg".into(),
        ])
        .unwrap();
        assert_eq!(
            got,
            vec![
                "https://cdn.jsdelivr.net/gh/a/b@main/x.jpg",
                "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg",
                "https://upload.wikimedia.org/wikipedia/commons/x/demo.png",
            ]
        );
    }

    #[test]
    fn normalize_images_rejects_non_https_foreign_hosts_youtube_and_url_tricks() {
        let bad = [
            "http://cdn.jsdelivr.net/a.jpg",
            "http://raw.githubusercontent.com/a.jpg",
            "https://example.com/a.jpg",
            "https://evil.cdn.jsdelivr.net/a.jpg",
            "https://cdn.jsdelivr.net.evil.com/a.jpg",
            "https://raw.githubusercontent.com@evil.com/a.jpg",
            "https://user@cdn.jsdelivr.net/a.jpg",
            "https://cdn.jsdelivr.net:443/a.jpg",
            "https://upload.wikimedia.org:8443/a.jpg",
            "https://[2001:db8::1]/a.jpg",
            "https://cdn.jsdelivr.net\\@evil.com/a.jpg",
            "https://cdn.jsdelivr.net/a b.jpg",
            "https://cdn.jsdelivr.net/a\tb.jpg",
            "https://cdn.jsdelivr.net/a\u{7}b.jpg",
            "https://cdn.jsdelivr.net/a\0b.jpg",
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ",
            "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
            "https://raw.githubusercontent.com\nevil.com/a.jpg",
        ];
        for url in bad {
            let err = normalize_images(&[url.to_string()]).unwrap_err();
            assert!(
                matches!(&err, AppError::Validation(_)),
                "{url} must be a Validation error, got {err:?}"
            );
            assert_422(err);
        }
        let too_long = format!(
            "https://cdn.jsdelivr.net/{}",
            "a".repeat(MAX_IMAGE_URL_LEN)
        );
        let err = normalize_images(&[too_long]).unwrap_err();
        assert!(matches!(&err, AppError::Validation(_)));
        assert_422(err);
    }

    #[test]
    fn normalize_images_enforces_max_images_after_dedupe() {
        let ok: Vec<String> = (0..MAX_IMAGES)
            .map(|index| format!("https://cdn.jsdelivr.net/{index}.jpg"))
            .collect();
        assert_eq!(normalize_images(&ok).unwrap().len(), MAX_IMAGES);

        let too_many: Vec<String> = (0..=MAX_IMAGES)
            .map(|index| format!("https://cdn.jsdelivr.net/{index}.jpg"))
            .collect();
        let err = normalize_images(&too_many).unwrap_err();
        assert!(matches!(&err, AppError::Validation(_)));
        assert_422(err);
    }
}
