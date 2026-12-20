//! Body measurements service (strictly user-scoped).
//!
//! One row per user per calendar day in America/Bogota (`UNIQUE (user_id,
//! date)`); `PUT /api/exercise/measurements` upserts by `(user, date)` and
//! `PATCH`/`DELETE /api/exercise/measurements/{date}` address the natural key.
//! The latest measurement ordered by date is the user's current weight. All
//! numeric validation mirrors the CHECK constraints from migration 0027, and
//! dates are limited to `[1900-01-01, today Bogotá]` (a future measurement is
//! rejected, never stored).

use chrono::NaiveDate;
use rust_decimal::Decimal;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::dates::today_bogota;
use crate::exercise::models::{
    MeasurementListQuery, MeasurementWire, PatchMeasurementRequest, PutMeasurementRequest,
};
use crate::exercise::validation::{
    normalize_optional_text, parse_date, parse_decimal_bounded, parse_optional_date,
    validate_measurement_date, validate_measurement_source, MAX_NOTES_LEN,
};

const LIST_MEASUREMENTS_SQL: &str = "SELECT date, weight_kg::float8 AS weight_kg, body_fat_pct::float8 AS body_fat_pct, waist_cm::float8 AS waist_cm, notes, source, created_at, updated_at FROM body_measurement WHERE user_id=$1 AND ($2::date IS NULL OR date >= $2) AND ($3::date IS NULL OR date <= $3) ORDER BY date ASC";
const LOAD_WEIGHTS_SQL: &str =
    "SELECT date, weight_kg::float8 AS weight_kg FROM body_measurement WHERE user_id=$1 ORDER BY date ASC";
const LATEST_WEIGHT_SQL: &str =
    "SELECT weight_kg FROM body_measurement WHERE user_id=$1 ORDER BY date DESC LIMIT 1";
const LOCK_MEASUREMENT_SQL: &str = "SELECT weight_kg, body_fat_pct, waist_cm, notes, source FROM body_measurement WHERE user_id=$1 AND date=$2";
const UPSERT_MEASUREMENT_SQL: &str = "INSERT INTO body_measurement (user_id, date, weight_kg, body_fat_pct, waist_cm, notes, source) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id, date) DO UPDATE SET weight_kg=EXCLUDED.weight_kg, body_fat_pct=EXCLUDED.body_fat_pct, waist_cm=EXCLUDED.waist_cm, notes=EXCLUDED.notes, source=EXCLUDED.source, updated_at=now() RETURNING date, weight_kg::float8 AS weight_kg, body_fat_pct::float8 AS body_fat_pct, waist_cm::float8 AS waist_cm, notes, source, created_at, updated_at";
const UPDATE_MEASUREMENT_SQL: &str = "UPDATE body_measurement SET weight_kg=$3, body_fat_pct=$4, waist_cm=$5, notes=$6, source=$7, updated_at=now() WHERE user_id=$1 AND date=$2 RETURNING date, weight_kg::float8 AS weight_kg, body_fat_pct::float8 AS body_fat_pct, waist_cm::float8 AS waist_cm, notes, source, created_at, updated_at";
const DELETE_MEASUREMENT_SQL: &str =
    "DELETE FROM body_measurement WHERE user_id=$1 AND date=$2";

#[derive(Debug, sqlx::FromRow)]
struct MeasurementRawRow {
    weight_kg: Decimal,
    body_fat_pct: Option<Decimal>,
    waist_cm: Option<Decimal>,
    notes: Option<String>,
    source: String,
}

fn parse_weight_kg(input: &crate::exercise::models::DecimalInput) -> Result<Decimal, AppError> {
    parse_decimal_bounded(
        input,
        "weight_kg",
        Decimal::from(20),
        Decimal::from(500),
        2,
    )
}

fn parse_body_fat(input: &crate::exercise::models::DecimalInput) -> Result<Decimal, AppError> {
    parse_decimal_bounded(
        input,
        "body_fat_pct",
        Decimal::from(1),
        Decimal::from(80),
        2,
    )
}

fn parse_waist(input: &crate::exercise::models::DecimalInput) -> Result<Decimal, AppError> {
    parse_decimal_bounded(
        input,
        "waist_cm",
        Decimal::from(30),
        Decimal::from(300),
        2,
    )
}

/// All measurements for `user_id` ordered by date ascending, optionally
/// bounded by inclusive `from`/`to` dates.
pub async fn load_measurements(
    pool: &PgPool,
    user_id: Uuid,
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
) -> Result<Vec<MeasurementWire>, AppError> {
    sqlx::query_as::<_, MeasurementWire>(LIST_MEASUREMENTS_SQL)
        .bind(user_id)
        .bind(from)
        .bind(to)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)
}

/// Lightweight `(date, weight_kg)` series for the pure body calculations.
pub async fn load_weight_series(
    pool: &PgPool,
    user_id: Uuid,
) -> Result<Vec<(NaiveDate, f64)>, AppError> {
    sqlx::query_as::<_, (NaiveDate, f64)>(LOAD_WEIGHTS_SQL)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)
}

/// Latest recorded weight (by date) as the exact NUMERIC value used for the
/// `workout_sessions.weight_kg` completion snapshot.
pub async fn latest_weight<'e, E>(db: E, user_id: Uuid) -> Result<Option<Decimal>, AppError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    sqlx::query_scalar::<_, Decimal>(LATEST_WEIGHT_SQL)
        .bind(user_id)
        .fetch_optional(db)
        .await
        .map_err(|_| AppError::Internal)
}

pub async fn list_measurements(
    pool: &PgPool,
    user_id: Uuid,
    query: &MeasurementListQuery,
) -> Result<Vec<MeasurementWire>, AppError> {
    let from = parse_optional_date(query.from.as_deref(), "from")?;
    let to = parse_optional_date(query.to.as_deref(), "to")?;
    if let (Some(from), Some(to)) = (from, to) {
        if from > to {
            return Err(AppError::Validation(
                "from debe ser anterior o igual a to".into(),
            ));
        }
    }
    load_measurements(pool, user_id, from, to).await
}

pub async fn upsert_measurement(
    pool: &PgPool,
    user_id: Uuid,
    body: &PutMeasurementRequest,
) -> Result<MeasurementWire, AppError> {
    let date = match body.date.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        Some(raw) => validate_measurement_date(raw, "date")?,
        None => today_bogota(),
    };
    let weight_kg = parse_weight_kg(&body.weight_kg)?;
    let body_fat_pct = body
        .body_fat_pct
        .as_ref()
        .map(parse_body_fat)
        .transpose()?;
    let waist_cm = body.waist_cm.as_ref().map(parse_waist).transpose()?;
    let notes = normalize_optional_text(body.notes.as_deref(), MAX_NOTES_LEN, "notes")?;
    let source = validate_measurement_source(body.source.as_deref())?;
    sqlx::query_as::<_, MeasurementWire>(UPSERT_MEASUREMENT_SQL)
        .bind(user_id)
        .bind(date)
        .bind(weight_kg)
        .bind(body_fat_pct)
        .bind(waist_cm)
        .bind(notes.as_deref())
        .bind(&source)
        .fetch_one(pool)
        .await
        .map_err(|_| AppError::Internal)
}

pub async fn patch_measurement(
    pool: &PgPool,
    user_id: Uuid,
    date_raw: &str,
    body: &PatchMeasurementRequest,
) -> Result<MeasurementWire, AppError> {
    let any_field = body.weight_kg.is_some()
        || body.body_fat_pct.is_some()
        || body.waist_cm.is_some()
        || body.notes.is_some()
        || body.source.is_some();
    if !any_field {
        return Err(AppError::Validation(
            "envía al menos un campo a actualizar (weight_kg, body_fat_pct, waist_cm, notes o source)"
                .into(),
        ));
    }
    let date = validate_measurement_date(date_raw, "date")?;
    let existing = sqlx::query_as::<_, MeasurementRawRow>(LOCK_MEASUREMENT_SQL)
        .bind(user_id)
        .bind(date)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    let weight_kg = match body.weight_kg.as_ref() {
        None => existing.weight_kg,
        Some(None) => {
            return Err(AppError::Validation(
                "weight_kg es obligatorio y no puede ser null".into(),
            ))
        }
        Some(Some(input)) => parse_weight_kg(input)?,
    };
    let body_fat_pct = match body.body_fat_pct.as_ref() {
        None => existing.body_fat_pct,
        Some(None) => None,
        Some(Some(input)) => Some(parse_body_fat(input)?),
    };
    let waist_cm = match body.waist_cm.as_ref() {
        None => existing.waist_cm,
        Some(None) => None,
        Some(Some(input)) => Some(parse_waist(input)?),
    };
    let notes = match body.notes.as_ref() {
        None => existing.notes,
        Some(None) => None,
        Some(Some(raw)) => normalize_optional_text(Some(raw.as_str()), MAX_NOTES_LEN, "notes")?,
    };
    let source = match body.source.as_deref() {
        Some(raw) => validate_measurement_source(Some(raw))?,
        None => existing.source,
    };
    sqlx::query_as::<_, MeasurementWire>(UPDATE_MEASUREMENT_SQL)
        .bind(user_id)
        .bind(date)
        .bind(weight_kg)
        .bind(body_fat_pct)
        .bind(waist_cm)
        .bind(notes.as_deref())
        .bind(&source)
        .fetch_one(pool)
        .await
        .map_err(|_| AppError::Internal)
}

pub async fn delete_measurement(
    pool: &PgPool,
    user_id: Uuid,
    date_raw: &str,
) -> Result<(), AppError> {
    let date = parse_date(date_raw, "date")?;
    let result = sqlx::query(DELETE_MEASUREMENT_SQL)
        .bind(user_id)
        .bind(date)
        .execute(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(())
}
