//! Single source of truth for body data calculations (S1).
//!
//! The pure functions below are deterministic over plain values and are used
//! by `GET /api/exercise/body`, the context `body` block, stats, session
//! history and (through HTTP) MCP so every surface returns identical numbers.
//!
//! ## Documented calculation semantics
//!
//! * **Age**: whole calendar years from `birth_date` using the supplied
//!   America/Bogota "today" (`today_bogota()`); an anniversary day counts as
//!   the next year.
//! * **BMI**: `weight_kg / height_m^2`, rounded to 1 decimal. Adult WHO
//!   category uses the *rounded* BMI so boundary values classify cleanly:
//!   `<18.5` bajo peso, `18.5..25` normal, `25..30` sobrepeso,
//!   `30..35` obesidad I, `35..40` obesidad II, `>=40` obesidad III. When
//!   `birth_date` is missing or age < 18 the BMI is still returned but
//!   `bmi_category` is null and a Spanish note advises professional
//!   consultation (minors use percentiles, not these cutoffs).
//! * **BMR (Mifflin-St Jeor)**: male `10*kg + 6.25*cm - 5*age + 5`, female
//!   `10*kg + 6.25*cm - 5*age - 161`, rounded to the nearest whole kcal. A
//!   stored `bmr_override_kcal` always wins and is labeled `manual`
//!   (`bmr_source = "manual"`, `bmr_label = "manual"`); computed values are
//!   labeled `estimation` / `estimación`. Missing sex, age, weight or height
//!   never invents a value: `bmr_kcal` is null and the missing field name is
//!   listed in `missing_fields`.
//! * **TDEE**: `round(BMR * activity_factor)` with sedentary 1.2, light
//!   1.375, moderate 1.55, high 1.725, very_high 1.9. A missing activity
//!   level yields null TDEE and `activity_level` in `missing_fields`. TDEE is
//!   always labeled `estimación` when present.
//! * **Weight trend**: the current weight is the latest measurement by date.
//!   `change_7d/30d/90d` compare the latest measurement to the latest
//!   measurement dated at or before `latest_date - N days` (null if none).
//!   `moving_average_7d` is a trailing 7-calendar-day average for each
//!   measurement date. `weekly_rate_kg` uses the latest reference at least
//!   14 days old (or 7 days if no 14-day reference exists). `distance_to_target`
//!   is signed `target_weight - current_weight` (negative = above target).
//! * **Hints**: signal-only Spanish strings. Underweight/obesity suggests
//!   conservative progression plus professional consultation; sustained
//!   change faster than ~1% of body weight per week suggests professional
//!   review; >14 days without a weight measurement suggests recording it.
//!   No hint is a medical diagnosis.
//! * **`profile_complete`**: requires `height_cm`, a current weight
//!   measurement, `birth_date` and (`sex_for_formula` OR
//!   `bmr_override_kcal`).
//!
//! Rounding: BMI/changes/distance to 1 decimal, weights and moving averages /
//! weekly rates to 2 decimals, BMR/TDEE to whole kcal.

use std::collections::BTreeMap;

use chrono::{Datelike, NaiveDate};
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::dates::{add_days, today_bogota, window_from};
use crate::exercise::measurements;
use crate::exercise::models::{
    BodyMeasurementPoint, BodyProfileInput, BodyQuery, BodyRange, BodyResponse, BodySummary,
    MovingAveragePoint, ProfileResponse, WeightTrend,
};
use crate::exercise::profile;
use crate::exercise::validation::{parse_body_range, profile_complete};

#[derive(Debug, Clone, PartialEq)]
pub struct WeightEntry {
    pub date: NaiveDate,
    pub weight_kg: f64,
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/// Whole calendar years between `birth_date` and `today`.
pub fn age_years(birth_date: NaiveDate, today: NaiveDate) -> i64 {
    let mut years = i64::from(today.year() - birth_date.year());
    if (today.month(), today.day()) < (birth_date.month(), birth_date.day()) {
        years -= 1;
    }
    years.max(0)
}

/// Mifflin-St Jeor activity factor for a stored `activity_level`.
pub fn activity_factor(level: &str) -> Option<f64> {
    match level {
        "sedentary" => Some(1.2),
        "light" => Some(1.375),
        "moderate" => Some(1.55),
        "high" => Some(1.725),
        "very_high" => Some(1.9),
        _ => None,
    }
}

/// Adult WHO category for an already 1-decimal BMI, gated on age >= 18.
pub fn bmi_category(bmi: f64, age: Option<i64>) -> Option<&'static str> {
    match age {
        Some(age) if age >= 18 => Some(if bmi < 18.5 {
            "bajo peso"
        } else if bmi < 25.0 {
            "normal"
        } else if bmi < 30.0 {
            "sobrepeso"
        } else if bmi < 35.0 {
            "obesidad I"
        } else if bmi < 40.0 {
            "obesidad II"
        } else {
            "obesidad III"
        }),
        _ => None,
    }
}

fn normalized_weights(weights: &[WeightEntry], today: NaiveDate) -> Vec<WeightEntry> {
    let mut by_date: BTreeMap<NaiveDate, f64> = BTreeMap::new();
    for entry in weights {
        if entry.date <= today && entry.weight_kg.is_finite() && entry.weight_kg > 0.0 {
            by_date.insert(entry.date, entry.weight_kg);
        }
    }
    by_date
        .into_iter()
        .map(|(date, weight_kg)| WeightEntry { date, weight_kg })
        .collect()
}

/// Latest measurement by date (ignores any future rows defensively).
pub fn latest_weight_entry(weights: &[WeightEntry], today: NaiveDate) -> Option<WeightEntry> {
    normalized_weights(weights, today).into_iter().last()
}

fn reference_at_or_before(entries: &[WeightEntry], cutoff: NaiveDate) -> Option<&WeightEntry> {
    entries.iter().rev().find(|entry| entry.date <= cutoff)
}

/// Compute changes, trailing 7-day moving average, target distance and the
/// weekly rate used by the rapid-change hint.
pub fn compute_weight_trend(
    weights: &[WeightEntry],
    target_weight: Option<f64>,
    today: NaiveDate,
) -> WeightTrend {
    let target_weight = target_weight
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(round2);
    let entries = normalized_weights(weights, today);
    let Some(latest) = entries.last().cloned() else {
        return WeightTrend {
            target_weight,
            ..WeightTrend::default()
        };
    };
    let latest_weight = round2(latest.weight_kg);
    let change_for = |days: i64| {
        reference_at_or_before(&entries, add_days(latest.date, -days))
            .map(|reference| round2(latest.weight_kg - reference.weight_kg))
    };
    let weekly_rate_kg = {
        let reference = reference_at_or_before(&entries, add_days(latest.date, -14))
            .or_else(|| reference_at_or_before(&entries, add_days(latest.date, -7)));
        reference.and_then(|reference| {
            let days = (latest.date - reference.date).num_days();
            if days < 7 {
                None
            } else {
                let weeks = days as f64 / 7.0;
                Some(round2((latest.weight_kg - reference.weight_kg) / weeks))
            }
        })
    };
    let mut moving_average_7d = Vec::with_capacity(entries.len());
    for entry in &entries {
        let window_start = add_days(entry.date, -6);
        let window: Vec<f64> = entries
            .iter()
            .filter(|candidate| candidate.date >= window_start && candidate.date <= entry.date)
            .map(|candidate| candidate.weight_kg)
            .collect();
        let average = window.iter().sum::<f64>() / window.len() as f64;
        moving_average_7d.push(MovingAveragePoint {
            date: entry.date,
            weight: round2(average),
        });
    }
    WeightTrend {
        change_7d: change_for(7),
        change_30d: change_for(30),
        change_90d: change_for(90),
        weekly_rate_kg,
        moving_average_7d,
        target_weight,
        distance_to_target: target_weight.map(|target| round2(target - latest_weight)),
        latest_date: Some(latest.date),
        days_since_last: Some((today - latest.date).num_days().max(0)),
    }
}

/// Pure body summary calculation. This is the single function behind every
/// body number exposed by the backend.
pub fn compute_body_summary(
    profile_input: &BodyProfileInput,
    weights: &[WeightEntry],
    today: NaiveDate,
) -> BodySummary {
    let height_cm = profile_input
        .height_cm
        .filter(|value| value.is_finite() && *value > 0.0);
    let latest = latest_weight_entry(weights, today);
    let raw_weight = latest
        .as_ref()
        .map(|entry| entry.weight_kg)
        .filter(|value| value.is_finite() && *value > 0.0);
    let current_weight = raw_weight.map(round2);
    let age = profile_input
        .birth_date
        .map(|birth_date| age_years(birth_date, today));
    let bmi = match (raw_weight, height_cm) {
        (Some(weight), Some(height)) => {
            let height_m = height / 100.0;
            Some(round1(weight / (height_m * height_m)))
        }
        _ => None,
    };
    let bmi_category_value = bmi.and_then(|value| bmi_category(value, age)).map(str::to_string);
    let bmi_note = if bmi.is_some() && bmi_category_value.is_none() {
        match age {
            None => Some(
                "Falta la fecha de nacimiento: el IMC es solo una referencia; consulta a un profesional de la salud."
                    .to_string(),
            ),
            Some(age) if age < 18 => Some(
                "Para menores de 18 años el IMC se interpreta con percentiles; consulta a un profesional de la salud."
                    .to_string(),
            ),
            _ => None,
        }
    } else {
        None
    };

    let sex = profile_input
        .sex_for_formula
        .as_deref()
        .map(str::trim)
        .filter(|value| matches!(*value, "male" | "female"));
    let (bmr_kcal, bmr_source, bmr_label) = if let Some(override_kcal) =
        profile_input.bmr_override_kcal
    {
        (
            Some(override_kcal),
            Some("manual".to_string()),
            Some("manual".to_string()),
        )
    } else if let (Some(sex), Some(age), Some(weight), Some(height)) =
        (sex, age, raw_weight, height_cm)
    {
        let base = 10.0 * weight + 6.25 * height - 5.0 * age as f64;
        let formula = if sex == "male" { base + 5.0 } else { base - 161.0 };
        (
            Some(formula.round() as i32),
            Some("estimation".to_string()),
            Some("estimación".to_string()),
        )
    } else {
        (None, None, None)
    };
    let factor = profile_input
        .activity_level
        .as_deref()
        .and_then(activity_factor);
    let tdee_kcal = match (bmr_kcal, factor) {
        (Some(bmr), Some(factor)) => Some((f64::from(bmr) * factor).round() as i32),
        _ => None,
    };
    let tdee_label = tdee_kcal.map(|_| "estimación".to_string());
    let target_weight = profile_input
        .target_weight_kg
        .filter(|value| value.is_finite() && *value > 0.0);
    let trend = compute_weight_trend(weights, target_weight, today);

    let mut missing_fields: Vec<String> = Vec::new();
    if height_cm.is_none() {
        missing_fields.push("height_cm".to_string());
    }
    if profile_input.birth_date.is_none() {
        missing_fields.push("birth_date".to_string());
    }
    if raw_weight.is_none() {
        missing_fields.push("weight_kg".to_string());
    }
    if profile_input.bmr_override_kcal.is_none() && sex.is_none() {
        missing_fields.push("sex_for_formula".to_string());
    }
    if factor.is_none() {
        missing_fields.push("activity_level".to_string());
    }

    let mut hints: Vec<String> = Vec::new();
    if let Some(category) = bmi_category_value.as_deref() {
        if category == "bajo peso" || category.starts_with("obesidad") {
            hints.push(
                "IMC en rango de bajo peso u obesidad: prioriza ejercicios de bajo impacto, progresión conservadora y consulta a un profesional de la salud."
                    .to_string(),
            );
        }
    }
    if let (Some(rate), Some(weight)) = (trend.weekly_rate_kg, current_weight) {
        if weight > 0.0 {
            let weekly_percent = (rate.abs() / weight) * 100.0;
            if weekly_percent > 1.0 {
                let label = if rate < 0.0 { "Pérdida" } else { "Ganancia" };
                hints.push(format!(
                    "{label} de peso rápida y sostenida (aprox. {weekly_percent:.1}% del peso por semana): revísalo con un profesional de la salud."
                ));
            }
        }
    }
    if let Some(days) = trend.days_since_last {
        if days > 14 {
            hints.push(format!(
                "Llevas {days} días sin registrar tu peso; regístralo cuando puedas para mantener el seguimiento."
            ));
        }
    }

    let complete = profile_complete(
        height_cm,
        profile_input.birth_date,
        profile_input.sex_for_formula.as_deref(),
        profile_input.bmr_override_kcal,
        raw_weight.is_some(),
    );

    BodySummary {
        today,
        height_cm: height_cm.map(round2),
        height: height_cm.map(round2),
        age,
        current_weight,
        bmi,
        bmi_category: bmi_category_value,
        bmi_note,
        bmr_kcal,
        bmr_source,
        bmr_label,
        tdee_kcal,
        tdee_label,
        activity_factor: factor,
        target_weight: trend.target_weight,
        distance_to_target: trend.distance_to_target,
        trend,
        missing_fields,
        hints,
        profile_complete: complete,
    }
}

/// Load the shared body summary for a user using the caller's already-loaded
/// profile row (avoids a duplicate profile query in context/stats).
pub async fn load_body_summary_for(
    pool: &PgPool,
    user_id: Uuid,
    profile_row: Option<&ProfileResponse>,
    today: NaiveDate,
) -> Result<BodySummary, AppError> {
    let series = measurements::load_weight_series(pool, user_id).await?;
    let weights: Vec<WeightEntry> = series
        .into_iter()
        .map(|(date, weight_kg)| WeightEntry { date, weight_kg })
        .collect();
    let input = BodyProfileInput::from_profile(profile_row);
    Ok(compute_body_summary(&input, &weights, today))
}

/// `GET /api/exercise/body?range=7d|30d|90d|180d|365d|Nd` full payload: shared
/// summary fields flattened at the top level plus `range` and `measurements`
/// (history within the inclusive `Nd` window ending today Bogotá, ascending).
pub async fn get_body(
    pool: &PgPool,
    user_id: Uuid,
    query: &BodyQuery,
) -> Result<BodyResponse, AppError> {
    let range_days = parse_body_range(query.range.as_deref())?;
    let today = today_bogota();
    let profile_row = profile::get_profile(pool, user_id).await?;
    let all_measurements = measurements::load_measurements(pool, user_id, None, None).await?;
    let weights: Vec<WeightEntry> = all_measurements
        .iter()
        .map(|row| WeightEntry {
            date: row.date,
            weight_kg: row.weight_kg,
        })
        .collect();
    let summary = compute_body_summary(
        &BodyProfileInput::from_profile(profile_row.as_ref()),
        &weights,
        today,
    );
    let range_from = window_from(today, range_days);
    let history = all_measurements
        .into_iter()
        .filter(|row| row.date >= range_from && row.date <= today)
        .map(|row| BodyMeasurementPoint {
            date: row.date,
            weight: row.weight_kg,
            body_fat: row.body_fat_pct,
            waist: row.waist_cm,
            notes: row.notes,
            source: row.source,
        })
        .collect();
    Ok(BodyResponse {
        summary,
        range: BodyRange {
            days: range_days,
            from: range_from,
            to: today,
        },
        measurements: history,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    fn profile_fixture() -> BodyProfileInput {
        BodyProfileInput {
            height_cm: Some(175.0),
            birth_date: Some(date(1996, 5, 10)),
            sex_for_formula: Some("male".to_string()),
            activity_level: Some("moderate".to_string()),
            target_weight_kg: Some(75.0),
            bmr_override_kcal: None,
        }
    }

    fn weight(day: NaiveDate, weight_kg: f64) -> WeightEntry {
        WeightEntry { date: day, weight_kg }
    }

    fn assert_422(err: AppError) {
        let resp = axum::response::IntoResponse::into_response(err);
        assert_eq!(resp.status(), axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn bmi_categories_handle_boundaries_and_age_gate() {
        let adult = Some(30);
        for (bmi, expected) in [
            (18.4, "bajo peso"),
            (18.5, "normal"),
            (24.9, "normal"),
            (25.0, "sobrepeso"),
            (29.9, "sobrepeso"),
            (30.0, "obesidad I"),
            (34.9, "obesidad I"),
            (35.0, "obesidad II"),
            (39.9, "obesidad II"),
            (40.0, "obesidad III"),
            (55.0, "obesidad III"),
        ] {
            assert_eq!(bmi_category(bmi, adult), Some(expected), "bmi {bmi}");
        }
        assert_eq!(bmi_category(30.0, Some(17)), None);
        assert_eq!(bmi_category(30.0, None), None);

        // BMI = 70 / 1.75^2 = 22.857... -> 22.9 (1 decimal).
        let today = date(2026, 10, 15);
        let summary = compute_body_summary(
            &profile_fixture(),
            &[weight(today, 70.0)],
            today,
        );
        assert_eq!(summary.bmi, Some(22.9));
        assert_eq!(summary.bmi_category.as_deref(), Some("normal"));
        assert!(summary.bmi_note.is_none());
    }

    #[test]
    fn minor_or_missing_birth_date_has_bmi_without_category_and_note() {
        let today = date(2026, 10, 15);
        let mut profile = profile_fixture();
        profile.birth_date = Some(date(2009, 10, 14)); // 17 years old
        let summary = compute_body_summary(&profile, &[weight(today, 70.0)], today);
        assert_eq!(summary.age, Some(17));
        assert!(summary.bmi.is_some());
        assert_eq!(summary.bmi_category, None);
        let note = summary.bmi_note.expect("minor note");
        assert!(note.contains("menores") && note.contains("profesional"));

        profile.birth_date = None;
        let summary = compute_body_summary(&profile, &[weight(today, 70.0)], today);
        assert_eq!(summary.age, None);
        assert_eq!(summary.bmi_category, None);
        assert!(summary
            .bmi_note
            .as_deref()
            .is_some_and(|n| n.contains("fecha de nacimiento")));
    }

    #[test]
    fn bmr_mifflin_male_female_override_and_missing_fields() {
        let today = date(2026, 10, 15);
        let mut profile = profile_fixture();
        // Born 1996-05-10: on 2026-10-15 the user is 30.
        let summary = compute_body_summary(&profile, &[weight(today, 70.0)], today);
        assert_eq!(summary.age, Some(30));
        // male 10*70 + 6.25*175 - 5*30 + 5 = 1648.75 -> 1649
        assert_eq!(summary.bmr_kcal, Some(1649));
        assert_eq!(summary.bmr_source.as_deref(), Some("estimation"));
        assert_eq!(summary.bmr_label.as_deref(), Some("estimación"));
        // 1649 * 1.55 = 2555.95 -> 2556
        assert_eq!(summary.tdee_kcal, Some(2556));
        assert_eq!(summary.tdee_label.as_deref(), Some("estimación"));

        profile.sex_for_formula = Some("female".to_string());
        profile.activity_level = Some("light".to_string());
        let female = compute_body_summary(&profile, &[weight(today, 60.0)], today);
        // female 10*60 + 6.25*175 - 5*30 - 161 = 1382.75 -> 1383
        assert_eq!(female.bmr_kcal, Some(1383));
        assert_eq!(female.tdee_kcal, Some(1902)); // 1383 * 1.375 = 1901.625 -> 1902

        // Override wins even when sex is missing; missing sex is then not reported.
        let mut override_profile = profile_fixture();
        override_profile.sex_for_formula = None;
        override_profile.bmr_override_kcal = Some(1500);
        override_profile.activity_level = Some("moderate".to_string());
        let manual = compute_body_summary(&override_profile, &[weight(today, 70.0)], today);
        assert_eq!(manual.bmr_kcal, Some(1500));
        assert_eq!(manual.bmr_source.as_deref(), Some("manual"));
        assert_eq!(manual.bmr_label.as_deref(), Some("manual"));
        assert_eq!(manual.tdee_kcal, Some(2325));
        assert!(!manual
            .missing_fields
            .contains(&"sex_for_formula".to_string()));

        // Missing sex without override -> BMR/TDEE null and field reported.
        let mut missing_sex = profile_fixture();
        missing_sex.sex_for_formula = None;
        let missing = compute_body_summary(&missing_sex, &[weight(today, 70.0)], today);
        assert_eq!(missing.bmr_kcal, None);
        assert_eq!(missing.tdee_kcal, None);
        assert_eq!(missing.bmr_source, None);
        assert!(missing
            .missing_fields
            .contains(&"sex_for_formula".to_string()));

        // Empty profile lists every calculation input as missing.
        let empty = compute_body_summary(
            &BodyProfileInput::default(),
            &[],
            today,
        );
        assert_eq!(
            empty.missing_fields,
            vec![
                "height_cm",
                "birth_date",
                "weight_kg",
                "sex_for_formula",
                "activity_level"
            ]
        );
        assert!(!empty.profile_complete);
        assert_eq!(empty.bmi, None);
        assert_eq!(empty.bmr_kcal, None);
        assert_eq!(empty.tdee_kcal, None);
    }

    #[test]
    fn tdee_activity_factors_cover_all_levels() {
        for (level, expected) in [
            ("sedentary", 1.2),
            ("light", 1.375),
            ("moderate", 1.55),
            ("high", 1.725),
            ("very_high", 1.9),
        ] {
            assert_eq!(activity_factor(level), Some(expected), "{level}");
        }
        assert_eq!(activity_factor("unknown"), None);
    }

    #[test]
    fn age_counts_whole_calendar_years_and_birthday_boundary() {
        assert_eq!(age_years(date(1990, 5, 10), date(2026, 5, 9)), 35);
        assert_eq!(age_years(date(1990, 5, 10), date(2026, 5, 10)), 36);
        assert_eq!(age_years(date(2008, 2, 29), date(2026, 2, 28)), 17);
        assert_eq!(age_years(date(2008, 2, 29), date(2026, 3, 1)), 18);
    }

    #[test]
    fn weight_trend_computes_changes_moving_average_and_target_distance() {
        let today = date(2026, 10, 15);
        let entries = vec![
            weight(add_days(today, -90), 90.0),
            weight(add_days(today, -30), 85.0),
            weight(add_days(today, -7), 82.0),
            weight(add_days(today, -1), 78.0),
            weight(today, 80.0),
        ];
        let trend = compute_weight_trend(&entries, Some(75.0), today);
        assert_eq!(trend.change_7d, Some(-2.0));
        assert_eq!(trend.change_30d, Some(-5.0));
        assert_eq!(trend.change_90d, Some(-10.0));
        // 14-day reference is the -30d entry: 30 days span, (80 - 85)/(30/7).
        assert_eq!(trend.weekly_rate_kg, Some(-1.17));
        assert_eq!(trend.target_weight, Some(75.0));
        assert_eq!(trend.distance_to_target, Some(-5.0));
        assert_eq!(trend.latest_date, Some(today));
        assert_eq!(trend.days_since_last, Some(0));
        assert_eq!(trend.moving_average_7d.len(), 5);
        let last = trend.moving_average_7d.last().unwrap();
        assert_eq!(last.date, today);
        // Trailing 7-day window ending today contains 78 (yesterday) and 80.
        assert_eq!(last.weight, 79.0);

        let no_target = compute_weight_trend(&[weight(today, 80.0)], None, today);
        assert_eq!(no_target.target_weight, None);
        assert_eq!(no_target.distance_to_target, None);
        assert_eq!(no_target.change_7d, None);
        assert_eq!(no_target.change_30d, None);
        assert_eq!(no_target.change_90d, None);
        assert_eq!(no_target.weekly_rate_kg, None);
        let empty = compute_weight_trend(&[], Some(70.0), today);
        assert_eq!(empty.latest_date, None);
        assert_eq!(empty.target_weight, Some(70.0));
        assert!(empty.moving_average_7d.is_empty());
    }

    #[test]
    fn hints_signal_underweight_obesity_rapid_change_and_stale_weight() {
        let today = date(2026, 10, 15);
        let mut profile = profile_fixture();
        profile.target_weight_kg = None;

        // Underweight: 50 kg / 1.75^2 = 16.3 -> bajo peso hint.
        let under = compute_body_summary(&profile, &[weight(today, 50.0)], today);
        assert_eq!(under.bmi_category.as_deref(), Some("bajo peso"));
        assert!(under
            .hints
            .iter()
            .any(|hint| hint.contains("bajo impacto") && hint.contains("profesional")));

        // Obesity class II: 120 kg / 1.75^2 = 39.2.
        let obese = compute_body_summary(&profile, &[weight(today, 120.0)], today);
        assert_eq!(obese.bmi_category.as_deref(), Some("obesidad II"));
        assert!(obese.hints.iter().any(|hint| hint.contains("profesional")));

        // Rapid sustained loss: ~1.46% body weight/week -> review hint.
        let rapid = compute_body_summary(
            &profile,
            &[
                weight(add_days(today, -30), 85.0),
                weight(today, 80.0),
            ],
            today,
        );
        assert!(rapid
            .hints
            .iter()
            .any(|hint| hint.contains("Pérdida de peso rápida") && hint.contains("profesional")));

        // Rapid gain.
        let gain = compute_body_summary(
            &profile,
            &[
                weight(add_days(today, -30), 65.0),
                weight(today, 70.0),
            ],
            today,
        );
        assert!(gain
            .hints
            .iter()
            .any(|hint| hint.contains("Ganancia de peso rápida")));

        // >14 days without a measurement -> reminder.
        let stale = compute_body_summary(
            &profile,
            &[weight(add_days(today, -15), 70.0)],
            today,
        );
        assert!(stale
            .hints
            .iter()
            .any(|hint| hint.contains("15 días sin registrar")));

        // Stable normal weight recently measured -> no body hints.
        let calm = compute_body_summary(
            &profile,
            &[
                weight(add_days(today, -30), 70.0),
                weight(today, 70.0),
            ],
            today,
        );
        assert!(calm.hints.is_empty(), "unexpected hints: {:?}", calm.hints);
    }

    #[test]
    fn body_range_parser_rejects_bad_ranges() {
        assert_eq!(parse_body_range(None).unwrap(), 90);
        assert_eq!(parse_body_range(Some("7d")).unwrap(), 7);
        assert_eq!(parse_body_range(Some("180d")).unwrap(), 180);
        assert_422(parse_body_range(Some("0d")).unwrap_err());
        assert_422(parse_body_range(Some("366d")).unwrap_err());
    }
}
