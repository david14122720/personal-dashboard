//! Idempotent importer for the pinned free-exercise-db catalog.
//!
//! Dataset provenance (kept in sync with
//! `backend/data/free-exercise-db/PROVENANCE.md`):
//!   * source: https://github.com/yuhonas/free-exercise-db
//!   * pinned commit SHA: d050df22ecb2f202e73363c6d0059d8a478de055
//!   * source file: dist/exercises.json at that commit
//!   * license: Unlicense (data only; images are only referenced by remote URL)
//!
//! The vendored JSON lives at `backend/data/free-exercise-db/exercises.json`.
//! Every row is upserted by `id` with `source = 'free-exercise-db'` and
//! `user_id = NULL`. Re-running the import never duplicates rows and preserves
//! the optional Spanish translation columns (`name_es`, `instructions_es`) and
//! the `active` flag once set. A bundled Spanish seed at
//! `backend/data/free-exercise-db/exercises.es.json` fills only NULL `name_es`
//! and NULL/empty `instructions_es`, so explicit owner/RepDB translations
//! always win. The two explicitly allowlisted upstream-empty exercises
//! (`Iron_Cross`, `Side_Jackknife`) may carry authored non-empty Spanish steps.
//! Custom rows (`source = 'custom'`) are never touched; an id collision with a
//! non-dataset row aborts the transaction.
//!
//! Usage:
//!   DATABASE_URL=postgres://... \
//!     cargo run --manifest-path backend/Cargo.toml --bin import_exercise_catalog
//!   DATABASE_URL=postgres://... scripts/import-exercise-catalog.sh [--data <path>]

use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

/// Pinned upstream commit (never `main`).
pub const UPSTREAM_COMMIT: &str = "d050df22ecb2f202e73363c6d0059d8a478de055";
pub const UPSTREAM_REPO_URL: &str = "https://github.com/yuhonas/free-exercise-db";
pub const UPSTREAM_DATA_URL: &str = "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/dist/exercises.json";
pub const UPSTREAM_IMAGE_BASE_URL: &str = "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050df22ecb2f202e73363c6d0059d8a478de055/exercises/";
pub const DATASET_LICENSE: &str = "Unlicense";

pub const DEFAULT_DATA_RELATIVE_PATH: &str = "data/free-exercise-db/exercises.json";
pub const DEFAULT_TRANSLATIONS_RELATIVE_PATH: &str = "data/free-exercise-db/exercises.es.json";

/// Bundled Spanish translation seed file. It is not upstream data; entries are
/// generated Spanish renderings of the Unlicense exercise names/instructions
/// and applied only where `name_es`/`instructions_es` are still NULL.
#[derive(Debug, Deserialize)]
pub struct RawTranslationsFile {
    pub translations: HashMap<String, RawTranslation>,
}

#[derive(Debug, Deserialize)]
pub struct RawTranslation {
    pub name_es: String,
    #[serde(default)]
    pub instructions_es: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedTranslation {
    pub id: String,
    pub name_es: String,
    pub instructions_es: Vec<String>,
}

/// Raw upstream shape (fields are camelCase in free-exercise-db).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawExercise {
    pub id: String,
    pub name: String,
    pub force: Option<String>,
    pub level: Option<String>,
    pub mechanic: Option<String>,
    pub equipment: Option<String>,
    #[serde(default)]
    pub primary_muscles: Vec<String>,
    #[serde(default)]
    pub secondary_muscles: Vec<String>,
    #[serde(default)]
    pub instructions: Vec<String>,
    pub category: Option<String>,
    #[serde(default)]
    pub images: Vec<String>,
}

/// Normalized row ready for the database upsert.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedExercise {
    pub id: String,
    pub name: String,
    pub force: Option<String>,
    pub level: Option<String>,
    pub mechanic: Option<String>,
    /// Lowercase equipment tokens. Empty = no equipment required (upstream
    /// `body only`).
    pub equipment: Vec<String>,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub instructions: Vec<String>,
    pub category: Option<String>,
    /// Remote URLs pinned to [`UPSTREAM_COMMIT`]; never local image paths.
    pub images: Vec<String>,
}

/// Upsert by id. Only dataset-owned fields are updated on conflict; the
/// user/agent-owned `name_es`, `instructions_es` and `active` columns are kept.
/// The `WHERE` clause refuses to update a non-dataset row: such a conflict
/// yields no `RETURNING` row and fails the import instead of silently
/// overwriting a custom exercise.
pub const UPSERT_SQL: &str = r#"
INSERT INTO exercise_catalog (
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
    source,
    name_es,
    instructions_es,
    active,
    user_id
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
    'free-exercise-db', NULL, NULL, TRUE, NULL
)
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    force = EXCLUDED.force,
    level = EXCLUDED.level,
    mechanic = EXCLUDED.mechanic,
    equipment = EXCLUDED.equipment,
    primary_muscles = EXCLUDED.primary_muscles,
    secondary_muscles = EXCLUDED.secondary_muscles,
    instructions = EXCLUDED.instructions,
    category = EXCLUDED.category,
    images = EXCLUDED.images,
    updated_at = now()
WHERE exercise_catalog.source = 'free-exercise-db'
RETURNING id
"#;

/// Fill NULL Spanish names and NULL/empty Spanish instruction arrays for a
/// dataset row. Existing owner/RepDB translations always win (`name_es` uses
/// `COALESCE`; a non-empty `instructions_es` array is preserved), and neither
/// `active` nor any other field is touched. Rows not imported as
/// free-exercise-db cannot match.
pub const APPLY_TRANSLATION_SQL: &str = r#"
UPDATE exercise_catalog
SET name_es = COALESCE(name_es, $2),
    instructions_es = CASE WHEN instructions_es IS NULL OR cardinality(instructions_es) = 0 THEN $3 ELSE instructions_es END,
    updated_at = now()
WHERE id = $1 AND source = 'free-exercise-db'
RETURNING id
"#;

/// Upstream exercises with empty English instructions that carry authored
/// supplemental Spanish steps in the bundled seed.
pub const SUPPLEMENTAL_TRANSLATION_IDS: [&str; 2] = ["Iron_Cross", "Side_Jackknife"];

fn normalize_name(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_optional_token(raw: Option<&str>) -> Option<String> {
    raw.map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty())
}

fn normalize_id(raw: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() {
        return Err("exercise id must not be empty".to_string());
    }
    Ok(id.to_string())
}

fn normalize_muscle_list(values: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let token = value.trim().to_lowercase();
        if !token.is_empty() && seen.insert(token.clone()) {
            out.push(token);
        }
    }
    out
}

fn normalize_instructions(values: &[String]) -> Vec<String> {
    values
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect()
}

fn normalize_equipment(raw: Option<&str>) -> Vec<String> {
    match normalize_optional_token(raw) {
        // Upstream uses the literal "body only" for exercises that require no
        // equipment. Storing an empty array makes home-only a subset check
        // against the profile's equipment list and includes these exercises
        // automatically.
        None => Vec::new(),
        Some(token) if token == "body only" => Vec::new(),
        Some(token) => vec![token],
    }
}

fn normalize_image_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Upstream currently stores relative paths like `3_4_Sit-Up/0.jpg`. If a
    // path is already absolute, keep it as-is; never turn it into a local path.
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(trimmed.to_string());
    }
    let path = trimmed.trim_start_matches('/');
    if path.is_empty()
        || path
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return None;
    }
    Some(format!("{UPSTREAM_IMAGE_BASE_URL}{path}"))
}

fn normalize_images(values: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        if let Some(url) = normalize_image_url(value) {
            if seen.insert(url.clone()) {
                out.push(url);
            }
        }
    }
    out
}

/// Map one raw upstream exercise to the normalized catalog row.
pub fn normalize_exercise(raw: &RawExercise) -> Result<NormalizedExercise, String> {
    let id = normalize_id(&raw.id)?;
    let name = normalize_name(&raw.name);
    if name.is_empty() {
        return Err(format!("exercise {id:?} has an empty name"));
    }

    let force = normalize_optional_token(raw.force.as_deref());
    let level = normalize_optional_token(raw.level.as_deref());
    let mechanic = normalize_optional_token(raw.mechanic.as_deref());
    let category = normalize_optional_token(raw.category.as_deref());

    if let Some(value) = &force {
        if !matches!(value.as_str(), "push" | "pull" | "static") {
            return Err(format!("exercise {id:?} has unexpected force {value:?}"));
        }
    }
    if let Some(value) = &level {
        if !matches!(value.as_str(), "beginner" | "intermediate" | "expert") {
            return Err(format!("exercise {id:?} has unexpected level {value:?}"));
        }
    }
    if let Some(value) = &mechanic {
        if !matches!(value.as_str(), "compound" | "isolation") {
            return Err(format!("exercise {id:?} has unexpected mechanic {value:?}"));
        }
    }
    if matches!(&category, Some(value) if value.is_empty()) {
        return Err(format!("exercise {id:?} has an empty category"));
    }

    Ok(NormalizedExercise {
        id,
        name,
        force,
        level,
        mechanic,
        equipment: normalize_equipment(raw.equipment.as_deref()),
        primary_muscles: normalize_muscle_list(&raw.primary_muscles),
        secondary_muscles: normalize_muscle_list(&raw.secondary_muscles),
        instructions: normalize_instructions(&raw.instructions),
        category,
        images: normalize_images(&raw.images),
    })
}

/// Validate and normalize the whole JSON array, rejecting duplicate ids.
pub fn normalize_catalog(raw: &[RawExercise]) -> Result<Vec<NormalizedExercise>, String> {
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let normalized = normalize_exercise(item)?;
        if !seen.insert(normalized.id.clone()) {
            return Err(format!("duplicate exercise id {:?}", normalized.id));
        }
        out.push(normalized);
    }
    Ok(out)
}

fn default_data_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(DEFAULT_DATA_RELATIVE_PATH)
}

fn default_translations_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(DEFAULT_TRANSLATIONS_RELATIVE_PATH)
}

struct ImportArgs {
    data_path: PathBuf,
    translations_path: PathBuf,
}

fn parse_args() -> Result<ImportArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut data_path = default_data_path();
    let mut translations_path = default_translations_path();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--data requires a path argument".to_string())?;
                data_path = PathBuf::from(value);
            }
            "--translations" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--translations requires a path argument".to_string())?;
                translations_path = PathBuf::from(value);
            }
            "-h" | "--help" => {
                return Err("usage: import_exercise_catalog [--data <path>] [--translations <path>]\n\
                     Requires DATABASE_URL and an applied exercise schema (migration 0025)."
                    .to_string());
            }
            other => return Err(format!("unknown argument {other:?} (try --help)")),
        }
    }
    Ok(ImportArgs {
        data_path,
        translations_path,
    })
}

/// Validate and normalize the bundled Spanish translation seed. Names must be
/// non-empty; blank instruction entries are dropped (matching catalog import
/// normalization); instruction counts are checked against the catalog later.
pub fn normalize_translations(
    raw_json: &str,
) -> Result<HashMap<String, NormalizedTranslation>, String> {
    let raw: RawTranslationsFile = serde_json::from_str(raw_json)
        .map_err(|error| format!("invalid translations JSON: {error}"))?;
    if raw.translations.is_empty() {
        return Err("translations object must not be empty".to_string());
    }
    let mut normalized = HashMap::with_capacity(raw.translations.len());
    for (raw_id, item) in raw.translations {
        let id = normalize_id(&raw_id)?;
        let name_es = normalize_name(&item.name_es);
        if name_es.is_empty() {
            return Err(format!("translation {id:?} has an empty name_es"));
        }
        let instructions_es = normalize_instructions(&item.instructions_es);
        if normalized
            .insert(
                id.clone(),
                NormalizedTranslation {
                    id,
                    name_es,
                    instructions_es,
                },
            )
            .is_some()
        {
            return Err(format!("duplicate translation id {raw_id:?}"));
        }
    }
    Ok(normalized)
}

/// Enforce one Spanish name per bundled exercise and step-for-step parity with
/// the normalized English instructions, except the two explicitly allowlisted
/// supplemental ids whose upstream English instructions are empty and which
/// must provide non-empty Spanish steps.
pub fn validate_translations_against_catalog(
    exercises: &[NormalizedExercise],
    translations: &HashMap<String, NormalizedTranslation>,
) -> Result<(), String> {
    let expected: HashSet<&str> = exercises.iter().map(|exercise| exercise.id.as_str()).collect();
    for exercise in exercises {
        let Some(translation) = translations.get(&exercise.id) else {
            return Err(format!(
                "missing Spanish translation for exercise {:?}",
                exercise.id
            ));
        };
        let is_supplemental = exercise.instructions.is_empty()
            && SUPPLEMENTAL_TRANSLATION_IDS.contains(&exercise.id.as_str());
        if is_supplemental {
            if translation.instructions_es.is_empty() {
                return Err(format!(
                    "supplemental translation {:?} must provide non-empty Spanish instructions",
                    exercise.id
                ));
            }
        } else if translation.instructions_es.len() != exercise.instructions.len() {
            return Err(format!(
                "translation {:?} has {} instruction steps, expected {}",
                exercise.id,
                translation.instructions_es.len(),
                exercise.instructions.len()
            ));
        }
    }
    for id in translations.keys() {
        if !expected.contains(id.as_str()) {
            return Err(format!("translation id {id:?} is not in the catalog"));
        }
    }
    Ok(())
}

async fn upsert_catalog(
    pool: &PgPool,
    exercises: &[NormalizedExercise],
    translations: &HashMap<String, NormalizedTranslation>,
) -> Result<(usize, usize), Box<dyn Error>> {
    let mut tx = pool.begin().await?;
    let mut translated = 0usize;
    for exercise in exercises {
        let returned: Option<String> = sqlx::query_scalar(UPSERT_SQL)
            .bind(&exercise.id)
            .bind(&exercise.name)
            .bind(exercise.force.as_deref())
            .bind(exercise.level.as_deref())
            .bind(exercise.mechanic.as_deref())
            .bind(exercise.equipment.as_slice())
            .bind(exercise.primary_muscles.as_slice())
            .bind(exercise.secondary_muscles.as_slice())
            .bind(exercise.instructions.as_slice())
            .bind(exercise.category.as_deref())
            .bind(exercise.images.as_slice())
            .fetch_optional(&mut *tx)
            .await?;
        if returned.is_none() {
            return Err(format!(
                "exercise id {:?} conflicts with a row whose source is not 'free-exercise-db'; \
                 import aborted without overwriting it",
                exercise.id
            )
            .into());
        }
        if let Some(translation) = translations.get(&exercise.id) {
            let applied: Option<String> = sqlx::query_scalar(APPLY_TRANSLATION_SQL)
                .bind(&exercise.id)
                .bind(&translation.name_es)
                .bind(translation.instructions_es.as_slice())
                .fetch_optional(&mut *tx)
                .await?;
            if applied.is_some() {
                translated += 1;
            }
        }
    }
    tx.commit().await?;
    Ok((exercises.len(), translated))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let args = match parse_args() {
        Ok(args) => args,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };

    let database_url = std::env::var("DATABASE_URL").map_err(|_| {
        "DATABASE_URL is required (postgres://user:password@host:port/database)".to_string()
    })?;

    let raw_json = std::fs::read_to_string(&args.data_path)
        .map_err(|error| format!("cannot read dataset {}: {error}", args.data_path.display()))?;
    let raw: Vec<RawExercise> = serde_json::from_str(&raw_json)
        .map_err(|error| format!("invalid dataset JSON {}: {error}", args.data_path.display()))?;
    let normalized = normalize_catalog(&raw)?;

    let translations_json = std::fs::read_to_string(&args.translations_path).map_err(|error| {
        format!(
            "cannot read translations {}: {error}",
            args.translations_path.display()
        )
    })?;
    let translations = normalize_translations(&translations_json)?;
    validate_translations_against_catalog(&normalized, &translations)?;

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&database_url)
        .await?;

    let (imported, translated) = upsert_catalog(&pool, &normalized, &translations).await?;
    pool.close().await;

    println!(
        "Imported {imported} exercises from free-exercise-db @ {UPSTREAM_COMMIT} \
         ({DATASET_LICENSE}; source={UPSTREAM_REPO_URL}); Spanish seed applied for {translated} \
         (existing owner/RepDB translations preserved)"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_raw() -> RawExercise {
        RawExercise {
            id: "  Sample_Exercise  ".to_string(),
            name: "  Sample   Exercise  ".to_string(),
            force: Some(" PULL ".to_string()),
            level: Some("Beginner".to_string()),
            mechanic: Some(" Compound ".to_string()),
            equipment: Some(" Body Only ".to_string()),
            primary_muscles: vec![
                " Chest ".to_string(),
                "chest".to_string(),
                "".to_string(),
                "Shoulders".to_string(),
            ],
            secondary_muscles: vec![" Triceps ".to_string(), " ".to_string()],
            instructions: vec![
                "  First step. ".to_string(),
                "".to_string(),
                "   ".to_string(),
                "Second step.".to_string(),
            ],
            category: Some(" Strength ".to_string()),
            images: vec![
                "Sample_Exercise/0.jpg".to_string(),
                " Sample_Exercise/1.jpg ".to_string(),
                "Sample_Exercise/0.jpg".to_string(),
                "".to_string(),
            ],
        }
    }

    #[test]
    fn normalizes_scalars_arrays_and_equipment() {
        let normalized = normalize_exercise(&sample_raw()).expect("sample must normalize");
        assert_eq!(normalized.id, "Sample_Exercise");
        assert_eq!(normalized.name, "Sample Exercise");
        assert_eq!(normalized.force.as_deref(), Some("pull"));
        assert_eq!(normalized.level.as_deref(), Some("beginner"));
        assert_eq!(normalized.mechanic.as_deref(), Some("compound"));
        assert_eq!(normalized.category.as_deref(), Some("strength"));
        // Upstream `body only` = no equipment required.
        assert_eq!(normalized.equipment, Vec::<String>::new());
        assert_eq!(normalized.primary_muscles, vec!["chest", "shoulders"]);
        assert_eq!(normalized.secondary_muscles, vec!["triceps"]);
        assert_eq!(normalized.instructions, vec!["First step.", "Second step."]);
        assert_eq!(
            normalized.images,
            vec![
                format!("{UPSTREAM_IMAGE_BASE_URL}Sample_Exercise/0.jpg"),
                format!("{UPSTREAM_IMAGE_BASE_URL}Sample_Exercise/1.jpg"),
            ]
        );
    }

    #[test]
    fn equipment_maps_to_normalized_tokens() {
        assert_eq!(
            normalize_equipment(Some(" Dumbbell ")),
            vec!["dumbbell".to_string()]
        );
        assert_eq!(normalize_equipment(Some("BODY ONLY")), Vec::<String>::new());
        assert_eq!(normalize_equipment(None), Vec::<String>::new());
        assert_eq!(normalize_equipment(Some("  ")), Vec::<String>::new());
    }

    #[test]
    fn rejects_invalid_rows_and_duplicate_ids() {
        let mut raw = sample_raw();
        raw.name = "   ".to_string();
        assert!(normalize_exercise(&raw).is_err());

        let mut raw = sample_raw();
        raw.level = Some("guru".to_string());
        assert!(normalize_exercise(&raw).is_err());

        let mut first = sample_raw();
        first.id = "duplicate".to_string();
        let mut second = sample_raw();
        second.id = " duplicate ".to_string();
        assert!(normalize_catalog(&[first, second]).is_err());
    }

    #[test]
    fn image_paths_are_pinned_and_traversal_is_dropped() {
        assert_eq!(
            normalize_image_url("Air_Bike/0.jpg"),
            Some(format!("{UPSTREAM_IMAGE_BASE_URL}Air_Bike/0.jpg"))
        );
        assert_eq!(normalize_image_url("../secret.jpg"), None);
        assert_eq!(normalize_image_url(""), None);
        assert_eq!(
            normalize_images(&["../bad.jpg".to_string()]),
            Vec::<String>::new()
        );
    }

    #[test]
    fn upsert_sql_upserts_by_id_and_preserves_user_fields() {
        assert!(UPSERT_SQL.contains("ON CONFLICT (id) DO UPDATE"));
        assert!(UPSERT_SQL.contains("WHERE exercise_catalog.source = 'free-exercise-db'"));
        assert!(UPSERT_SQL.contains("'free-exercise-db'"));
        assert!(!UPSERT_SQL.contains("name_es ="));
        assert!(!UPSERT_SQL.contains("instructions_es ="));
        assert!(!UPSERT_SQL.contains("active ="));
        assert!(!UPSERT_SQL.contains("user_id ="));
    }

    #[test]
    fn translation_seed_fills_only_null_or_empty_columns_for_dataset_rows() {
        assert!(APPLY_TRANSLATION_SQL.contains("name_es = COALESCE(name_es, $2)"));
        assert!(APPLY_TRANSLATION_SQL.contains(
            "instructions_es = CASE WHEN instructions_es IS NULL OR cardinality(instructions_es) = 0 THEN $3 ELSE instructions_es END"
        ));
        assert!(!APPLY_TRANSLATION_SQL.contains("instructions_es = COALESCE"));
        assert!(APPLY_TRANSLATION_SQL.contains("WHERE id = $1 AND source = 'free-exercise-db'"));
        assert!(!APPLY_TRANSLATION_SQL.contains("active"));
        assert!(!APPLY_TRANSLATION_SQL.contains("user_id"));
    }

    fn normalized_exercise(id: &str, instructions: &[&str]) -> NormalizedExercise {
        NormalizedExercise {
            id: id.to_string(),
            name: id.replace('_', " "),
            force: None,
            level: None,
            mechanic: None,
            equipment: Vec::new(),
            primary_muscles: Vec::new(),
            secondary_muscles: Vec::new(),
            instructions: instructions.iter().map(|step| step.to_string()).collect(),
            category: None,
            images: Vec::new(),
        }
    }

    fn normalized_translation(id: &str, steps: &[&str]) -> NormalizedTranslation {
        NormalizedTranslation {
            id: id.to_string(),
            name_es: format!("{id} es"),
            instructions_es: steps.iter().map(|step| step.to_string()).collect(),
        }
    }

    #[test]
    fn validation_allows_supplemental_steps_only_for_explicit_upstream_empty_ids() {
        let exercises = vec![
            normalized_exercise("Iron_Cross", &[]),
            normalized_exercise("Side_Jackknife", &[]),
            normalized_exercise("Parity_Exercise", &["One.", "Two."]),
            normalized_exercise("Other_Empty", &[]),
        ];
        let mut translations = HashMap::new();
        translations.insert(
            "Iron_Cross".to_string(),
            normalized_translation("Iron_Cross", &["Paso 1.", "Paso 2.", "Paso 3.", "Paso 4."]),
        );
        translations.insert(
            "Side_Jackknife".to_string(),
            normalized_translation("Side_Jackknife", &["Paso 1.", "Paso 2.", "Paso 3.", "Paso 4."]),
        );
        translations.insert(
            "Parity_Exercise".to_string(),
            normalized_translation("Parity_Exercise", &["Paso 1.", "Paso 2."]),
        );
        translations.insert(
            "Other_Empty".to_string(),
            normalized_translation("Other_Empty", &[]),
        );
        validate_translations_against_catalog(&exercises, &translations)
            .expect("supplemental ids and exact parity must validate");

        let mut bad_parity = translations.clone();
        bad_parity.insert(
            "Parity_Exercise".to_string(),
            normalized_translation("Parity_Exercise", &["Solo un paso."]),
        );
        let err = validate_translations_against_catalog(&exercises, &bad_parity)
            .expect_err("parity must still be enforced for ordinary exercises");
        assert!(err.contains("Parity_Exercise"), "got: {err}");
        assert!(err.contains("expected 2"), "got: {err}");

        let mut bad_other = translations.clone();
        bad_other.insert(
            "Other_Empty".to_string(),
            normalized_translation("Other_Empty", &["Paso inventado."]),
        );
        let err = validate_translations_against_catalog(&exercises, &bad_other)
            .expect_err("non-allowlisted English-empty rows must reject Spanish steps");
        assert!(err.contains("Other_Empty"), "got: {err}");
        assert!(err.contains("expected 0"), "got: {err}");

        let mut bad_supplement = translations.clone();
        bad_supplement.insert(
            "Iron_Cross".to_string(),
            normalized_translation("Iron_Cross", &[]),
        );
        let err = validate_translations_against_catalog(&exercises, &bad_supplement)
            .expect_err("allowlisted supplement must provide non-empty Spanish steps");
        assert!(err.contains("Iron_Cross"), "got: {err}");

        let english_present = vec![normalized_exercise("Iron_Cross", &["One."])];
        let mut existing_translations = HashMap::new();
        existing_translations.insert(
            "Iron_Cross".to_string(),
            normalized_translation("Iron_Cross", &["Paso 1.", "Paso 2.", "Paso 3.", "Paso 4."]),
        );
        let err = validate_translations_against_catalog(&english_present, &existing_translations)
            .expect_err("allowlist must not relax parity when English instructions exist");
        assert!(err.contains("Iron_Cross"), "got: {err}");
        assert!(err.contains("expected 1"), "got: {err}");
    }

    #[test]
    fn normalize_translations_rejects_empty_names_and_accepts_empty_steps() {
        let raw = r#"{
            "translations": {
                "  Sample_Exercise  ": {"name_es": "  Ejercicio   de muestra ", "instructions_es": [" Paso uno ", "", "Paso dos"]},
                "No_Steps": {"name_es": "Sin pasos", "instructions_es": []}
            }
        }"#;
        let normalized = normalize_translations(raw).expect("valid translations");
        let sample = &normalized["Sample_Exercise"];
        assert_eq!(sample.name_es, "Ejercicio de muestra");
        assert_eq!(sample.instructions_es, vec!["Paso uno", "Paso dos"]);
        assert!(normalized["No_Steps"].instructions_es.is_empty());

        let blank = r#"{"translations":{"X":{"name_es":"   ","instructions_es":["Paso"]}}}"#;
        let err = normalize_translations(blank).expect_err("blank name must fail");
        assert!(err.contains("empty name_es"), "got: {err}");
        let empty = r#"{"translations":{}}"#;
        assert!(normalize_translations(empty).is_err());
    }

    #[test]
    fn vendored_translations_cover_all_887_exercises_with_supplements() {
        let raw_json = std::fs::read_to_string(default_data_path())
            .expect("read vendored exercises.json");
        let raw: Vec<RawExercise> = serde_json::from_str(&raw_json).expect("valid exercises.json");
        let normalized = normalize_catalog(&raw).expect("catalog normalizes");
        let translations_json = std::fs::read_to_string(default_translations_path())
            .expect("read vendored exercises.es.json");
        let translations = normalize_translations(&translations_json)
            .expect("vendored translations normalize");
        assert_eq!(translations.len(), 887, "every pinned exercise needs Spanish");
        validate_translations_against_catalog(&normalized, &translations)
            .expect("translations cover exact ids and step counts (plus explicit supplements)");
        for (id, translation) in &translations {
            assert!(!translation.name_es.trim().is_empty(), "{id} name");
            assert!(
                translation.instructions_es.iter().all(|step| !step.trim().is_empty()),
                "{id} has blank translated step"
            );
        }
        for id in SUPPLEMENTAL_TRANSLATION_IDS {
            assert_eq!(
                translations[id].instructions_es.len(),
                4,
                "{id} supplemental Spanish steps"
            );
        }
        assert!(translations["Jumping_Jacks"].name_es.to_lowercase().contains("tijera"));
        assert!(!translations["Dynamic_Back_Stretch"].name_es.to_lowercase().contains("stretch"));
    }

    #[test]
    fn vendored_dataset_is_pinned_and_normalizes_cleanly() {
        let path = default_data_path();
        let json = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        let raw: Vec<RawExercise> = serde_json::from_str(&json).expect("valid exercises.json");
        assert_eq!(raw.len(), 887, "pinned dataset must contain 887 exercises");

        let normalized = normalize_catalog(&raw).expect("pinned dataset must normalize");
        assert_eq!(normalized.len(), raw.len());

        for exercise in &normalized {
            for url in &exercise.images {
                assert!(
                    url.starts_with(UPSTREAM_IMAGE_BASE_URL),
                    "{} image must be pinned remote URL, got {url}",
                    exercise.id
                );
            }
            if let Some(force) = &exercise.force {
                assert!(["push", "pull", "static"].contains(&force.as_str()));
            }
            if let Some(level) = &exercise.level {
                assert!(["beginner", "intermediate", "expert"].contains(&level.as_str()));
            }
            if let Some(mechanic) = &exercise.mechanic {
                assert!(["compound", "isolation"].contains(&mechanic.as_str()));
            }
        }

        let body_only = normalized
            .iter()
            .find(|exercise| exercise.id == "3_4_Sit-Up")
            .expect("sample exercise present");
        assert!(body_only.equipment.is_empty());
        assert_eq!(
            body_only.images,
            vec![
                format!("{UPSTREAM_IMAGE_BASE_URL}3_4_Sit-Up/0.jpg"),
                format!("{UPSTREAM_IMAGE_BASE_URL}3_4_Sit-Up/1.jpg"),
            ]
        );
        assert_eq!(body_only.primary_muscles, vec!["abdominals"]);

        let blank_instruction = normalized
            .iter()
            .find(|exercise| exercise.id == "Barbell_Squat_To_A_Bench")
            .expect("blank-instruction exercise present");
        assert!(blank_instruction
            .instructions
            .iter()
            .all(|step| !step.trim().is_empty()));
        assert_eq!(blank_instruction.instructions.len(), 7);
    }
}
