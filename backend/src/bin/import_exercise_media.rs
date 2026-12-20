//! Idempotent importer for the T11 enrichment plan (exercise media +
//! Spanish translations + coverage report).
//!
//! Input is the JSON emitted by `scripts/enrich-exercise-media.mjs`, read from
//! stdin or from `--data <path>`. Requires `DATABASE_URL`. Existing deps only
//! (sqlx + serde_json); no new crates.
//!
//! Behavior (single transaction):
//!   * Upserts global media rows (`exercise_media.user_id IS NULL`) keyed by
//!     the migration 0027 unique guard `(exercise_id, user_id, type, url)`
//!     with `NULLS NOT DISTINCT`, updating `position`, `source`, `license`,
//!     `attribution_text` and `match_confidence`. Rows are re-runnable without
//!     duplicates.
//!   * Never deletes or modifies user manual rows (`user_id IS NOT NULL`).
//!   * Updates `name_es = COALESCE(name_es, $2)` and
//!     `instructions_es = COALESCE(instructions_es, $3)` only for exercises
//!     present in the payload with a matched translation, so existing owner
//!     translations are preserved. Never touches `exercise_catalog.active`,
//!     custom rows, or any other catalog field.
//!   * Rejects URLs that are not https on the exact media.rs host allowlist,
//!     invalid types/confidence values, and references to non-dataset
//!     exercises before writing anything.
//!   * Prints a DB coverage summary after commit: total exercises, counts
//!     with image/gif/video/youtube/any media, without media, home-eligible
//!     (no equipment, bands, dumbbells) coverage, global rows by
//!     source/confidence, and a few missing home-eligible examples.
//!
//! Usage:
//!   DATABASE_URL=postgres://... cargo run --locked --bin import_exercise_media
//!   DATABASE_URL=postgres://... cargo run --locked --bin import_exercise_media -- --data plan.json

use std::collections::HashSet;
use std::error::Error;
use std::io::Read;
use std::path::PathBuf;

use serde::Deserialize;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};

const USAGE: &str = "usage: import_exercise_media [--data <path>]\n\
Reads the enrichment JSON plan from --data or stdin. Requires DATABASE_URL and \
migration 0027 applied. Outputs a coverage summary after the idempotent upsert.";

const MAX_MEDIA_URL_LEN: usize = 1000;
const MAX_SOURCE_LEN: usize = 100;
const MAX_LICENSE_LEN: usize = 200;
const MAX_ATTRIBUTION_LEN: usize = 1000;

/// Exact host allowlist matching backend/src/exercise/media.rs.
const ALLOWED_MEDIA_HOSTS: &[&str] = &[
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "cdn.jsdelivr.net",
    "raw.githubusercontent.com",
    "upload.wikimedia.org",
];

const FORBIDDEN_SOURCE_MARKERS: &[&str] = &[
    "hasaneyldrm",
    "gym visual",
    "gyvisual",
    "exercisedb",
];

#[derive(Debug, Deserialize)]
struct EnrichmentPayload {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    exercises: Vec<ExercisePlan>,
}

#[derive(Debug, Deserialize)]
struct ExercisePlan {
    exercise_id: String,
    #[serde(default)]
    translations: Option<TranslationPlan>,
    #[serde(default)]
    media: Vec<MediaPlan>,
}

#[derive(Debug, Deserialize)]
struct TranslationPlan {
    name_es: Option<String>,
    #[serde(default)]
    instructions_es: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct MediaPlan {
    #[serde(rename = "type")]
    media_type: String,
    url: String,
    #[serde(default)]
    position: Option<i32>,
    source: String,
    license: Option<String>,
    attribution_text: Option<String>,
    match_confidence: String,
}

#[derive(Debug, Clone)]
struct ValidatedTranslations {
    name_es: Option<String>,
    instructions_es: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
struct ValidatedMedia {
    media_type: String,
    url: String,
    position: i32,
    source: String,
    license: Option<String>,
    attribution_text: Option<String>,
    match_confidence: String,
}

#[derive(Debug, Clone)]
struct ValidatedPlan {
    exercise_id: String,
    translations: Option<ValidatedTranslations>,
    media: Vec<ValidatedMedia>,
}

/// Idempotent global media upsert. `user_id` is always NULL here; the unique
/// constraint has NULLS NOT DISTINCT so repeated runs update the same row.
/// Manual rows have a non-NULL user_id and can never conflict with this insert.
const UPSERT_MEDIA_SQL: &str = r#"
INSERT INTO exercise_media (
    exercise_id,
    user_id,
    type,
    url,
    position,
    source,
    license,
    attribution_text,
    match_confidence
) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT ON CONSTRAINT exercise_media_identity_unique DO UPDATE SET
    position = EXCLUDED.position,
    source = EXCLUDED.source,
    license = EXCLUDED.license,
    attribution_text = EXCLUDED.attribution_text,
    match_confidence = EXCLUDED.match_confidence
WHERE exercise_media.user_id IS NULL
"#;

/// Preserve any existing owner translation via COALESCE; never touch `active`.
const UPDATE_TRANSLATIONS_SQL: &str = r#"
UPDATE exercise_catalog
SET name_es = COALESCE(name_es, $2),
    instructions_es = COALESCE(instructions_es, $3),
    updated_at = now()
WHERE id = $1 AND source = 'free-exercise-db'
"#;

const EXISTING_IDS_SQL: &str =
    "SELECT id FROM exercise_catalog WHERE source = 'free-exercise-db' AND id = ANY($1::text[])";

const COVERAGE_SQL: &str = r#"
SELECT
    COUNT(*)::bigint AS total,
    COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL AND m.type = 'image'
    ))::bigint AS with_image,
    COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL AND m.type = 'gif'
    ))::bigint AS with_gif,
    COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL AND m.type = 'video'
    ))::bigint AS with_video,
    COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL AND m.type = 'youtube'
    ))::bigint AS with_youtube,
    COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL
    ))::bigint AS with_any,
    COUNT(*) FILTER (WHERE NOT EXISTS (
        SELECT 1 FROM exercise_media m
        WHERE m.exercise_id = c.id AND m.user_id IS NULL
    ))::bigint AS without_any
FROM exercise_catalog c
WHERE c.source = 'free-exercise-db'
  AND (NOT $1::boolean OR c.equipment <@ ARRAY['bands', 'dumbbell']::text[])
"#;

const MISSING_HOME_SQL: &str = r#"
SELECT c.id, c.name
FROM exercise_catalog c
WHERE c.source = 'free-exercise-db'
  AND c.equipment <@ ARRAY['bands', 'dumbbell']::text[]
  AND NOT EXISTS (
      SELECT 1 FROM exercise_media m
      WHERE m.exercise_id = c.id AND m.user_id IS NULL
  )
ORDER BY c.name ASC, c.id ASC
LIMIT 8
"#;

enum ParsedArgs {
    Run(Option<PathBuf>),
    Help,
}

fn parse_args() -> Result<ParsedArgs, String> {
    let mut args = std::env::args().skip(1);
    let mut data_path: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--data requires a path argument".to_string())?;
                data_path = Some(PathBuf::from(value));
            }
            "-h" | "--help" => return Ok(ParsedArgs::Help),
            other => return Err(format!("unknown argument {other:?}")),
        }
    }
    Ok(ParsedArgs::Run(data_path))
}

fn normalize_optional_text(
    raw: Option<&str>,
    max_len: usize,
    field: &str,
) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_len {
        return Err(format!("{field} exceeds {max_len} characters"));
    }
    if trimmed
        .chars()
        .any(|c| c == '\0' || c.is_control())
    {
        return Err(format!("{field} contains control characters"));
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_https_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() || url.len() > MAX_MEDIA_URL_LEN {
        return Err(format!(
            "media URL must be non-empty and at most {MAX_MEDIA_URL_LEN} bytes"
        ));
    }
    if url
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err("media URL cannot contain whitespace, control characters or backslashes".into());
    }
    let Some(scheme) = url.get(..8) else {
        return Err("media URL must use https://".into());
    };
    if !scheme.eq_ignore_ascii_case("https://") {
        return Err("media URL must use https://".into());
    }
    let rest = &url[8..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains(':')
        || authority.contains('[')
        || authority.contains(']')
    {
        return Err("media URL host is invalid (no userinfo, port or IPv6)".into());
    }
    let host = authority.to_ascii_lowercase();
    if !host
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-')
        || !ALLOWED_MEDIA_HOSTS.contains(&host.as_str())
    {
        return Err(format!(
            "media URL host not allowed: {host}; use the exact https allowlist"
        ));
    }
    Ok(url.to_string())
}

fn validate_source(raw: &str) -> Result<String, String> {
    let source = raw.trim();
    if source.is_empty() {
        return Err("media source must not be empty".into());
    }
    if source.chars().count() > MAX_SOURCE_LEN || source.contains('\0') {
        return Err(format!(
            "media source must be at most {MAX_SOURCE_LEN} characters without NUL"
        ));
    }
    let lower = source.to_lowercase();
    if FORBIDDEN_SOURCE_MARKERS
        .iter()
        .any(|marker| lower.contains(marker))
    {
        return Err(format!("forbidden media source rejected: {source:?}"));
    }
    Ok(source.to_string())
}

fn validate_payload(payload: EnrichmentPayload) -> Result<Vec<ValidatedPlan>, String> {
    if let Some(version) = payload.schema_version {
        if version != 1 {
            return Err(format!(
                "unsupported payload schema_version {version} (expected 1)"
            ));
        }
    }
    let mut plans = Vec::with_capacity(payload.exercises.len());
    for plan in payload.exercises {
        let exercise_id = plan.exercise_id.trim().to_string();
        if exercise_id.is_empty() {
            return Err("exercise_id must not be empty".into());
        }

        let translations = match plan.translations {
            Some(raw) => {
                let name_es = normalize_optional_text(raw.name_es.as_deref(), 200, "name_es")?;
                let mut instructions_es = Vec::new();
                if let Some(values) = raw.instructions_es {
                    for value in values {
                        let trimmed = value.trim();
                        if !trimmed.is_empty() {
                            if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
                                return Err(
                                    "instructions_es contains control characters".into()
                                );
                            }
                            instructions_es.push(trimmed.to_string());
                        }
                    }
                }
                let instructions_es = if instructions_es.is_empty() {
                    None
                } else {
                    Some(instructions_es)
                };
                if name_es.is_none() && instructions_es.is_none() {
                    None
                } else {
                    Some(ValidatedTranslations {
                        name_es,
                        instructions_es,
                    })
                }
            }
            None => None,
        };

        let mut media = Vec::with_capacity(plan.media.len());
        for (index, row) in plan.media.into_iter().enumerate() {
            let media_type = row.media_type.trim().to_ascii_lowercase();
            if !matches!(media_type.as_str(), "image" | "gif" | "video" | "youtube") {
                return Err(format!(
                    "exercise {exercise_id:?}: type must be image, gif, video or youtube"
                ));
            }
            let match_confidence = row.match_confidence.trim().to_ascii_lowercase();
            if !matches!(match_confidence.as_str(), "exact" | "high" | "manual") {
                return Err(format!(
                    "exercise {exercise_id:?}: match_confidence must be exact, high or manual"
                ));
            }
            let url = validate_https_url(&row.url)
                .map_err(|message| format!("exercise {exercise_id:?}: {message}"))?;
            let source = validate_source(&row.source)
                .map_err(|message| format!("exercise {exercise_id:?}: {message}"))?;
            let license = normalize_optional_text(
                row.license.as_deref(),
                MAX_LICENSE_LEN,
                "license",
            )
            .map_err(|message| format!("exercise {exercise_id:?}: {message}"))?;
            let attribution_text = normalize_optional_text(
                row.attribution_text.as_deref(),
                MAX_ATTRIBUTION_LEN,
                "attribution_text",
            )
            .map_err(|message| format!("exercise {exercise_id:?}: {message}"))?;
            let position = row.position.unwrap_or(index as i32);
            if position < 0 {
                return Err(format!(
                    "exercise {exercise_id:?}: media position must be >= 0"
                ));
            }
            media.push(ValidatedMedia {
                media_type,
                url,
                position,
                source,
                license,
                attribution_text,
                match_confidence,
            });
        }

        plans.push(ValidatedPlan {
            exercise_id,
            translations,
            media,
        });
    }
    Ok(plans)
}

async fn upsert_enrichment(
    pool: &PgPool,
    plans: &[ValidatedPlan],
) -> Result<(usize, usize, usize), Box<dyn Error>> {
    let mut tx = pool.begin().await?;

    if !plans.is_empty() {
        let mut ids: Vec<String> = plans.iter().map(|plan| plan.exercise_id.clone()).collect();
        ids.sort();
        ids.dedup();
        let existing: Vec<String> = sqlx::query_scalar(EXISTING_IDS_SQL)
            .bind(ids.as_slice())
            .fetch_all(&mut *tx)
            .await?;
        let existing_set: HashSet<String> = existing.into_iter().collect();
        let missing: Vec<&str> = ids
            .iter()
            .filter(|id| !existing_set.contains(*id))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            return Err(format!(
                "payload references exercise id(s) not in the free-exercise-db catalog: {}",
                missing.join(", ")
            )
            .into());
        }
    }

    let mut media_upserts = 0usize;
    let mut translation_updates = 0usize;
    for plan in plans {
        if let Some(translations) = &plan.translations {
            let result = sqlx::query(UPDATE_TRANSLATIONS_SQL)
                .bind(&plan.exercise_id)
                .bind(translations.name_es.as_deref())
                .bind(
                    translations
                        .instructions_es
                        .as_ref()
                        .map(|values| values.as_slice()),
                )
                .execute(&mut *tx)
                .await?;
            if result.rows_affected() != 1 {
                return Err(format!(
                    "failed to update translations for exercise {:?}",
                    plan.exercise_id
                )
                .into());
            }
            translation_updates += 1;
        }
        for media in &plan.media {
            let result = sqlx::query(UPSERT_MEDIA_SQL)
                .bind(&plan.exercise_id)
                .bind(&media.media_type)
                .bind(&media.url)
                .bind(media.position)
                .bind(&media.source)
                .bind(media.license.as_deref())
                .bind(media.attribution_text.as_deref())
                .bind(&media.match_confidence)
                .execute(&mut *tx)
                .await?;
            media_upserts += result.rows_affected() as usize;
        }
    }
    tx.commit().await?;
    Ok((plans.len(), media_upserts, translation_updates))
}

#[derive(Debug, Clone, Copy)]
struct Coverage {
    total: i64,
    with_image: i64,
    with_gif: i64,
    with_video: i64,
    with_youtube: i64,
    with_any: i64,
    without_any: i64,
}

async fn fetch_coverage(pool: &PgPool, home_only: bool) -> Result<Coverage, Box<dyn Error>> {
    let row = sqlx::query(COVERAGE_SQL)
        .bind(home_only)
        .fetch_one(pool)
        .await?;
    Ok(Coverage {
        total: row.try_get::<i64, _>("total")?,
        with_image: row.try_get::<i64, _>("with_image")?,
        with_gif: row.try_get::<i64, _>("with_gif")?,
        with_video: row.try_get::<i64, _>("with_video")?,
        with_youtube: row.try_get::<i64, _>("with_youtube")?,
        with_any: row.try_get::<i64, _>("with_any")?,
        without_any: row.try_get::<i64, _>("without_any")?,
    })
}

async fn print_coverage(pool: &PgPool) -> Result<(), Box<dyn Error>> {
    let all = fetch_coverage(pool, false).await?;
    let home = fetch_coverage(pool, true).await?;

    let confidence_rows = sqlx::query(
        "SELECT match_confidence, COUNT(*)::bigint AS total FROM exercise_media \
         WHERE user_id IS NULL GROUP BY match_confidence ORDER BY match_confidence",
    )
    .fetch_all(pool)
    .await?;
    let mut confidence = std::collections::BTreeMap::new();
    for row in confidence_rows {
        confidence.insert(
            row.try_get::<String, _>("match_confidence")?,
            row.try_get::<i64, _>("total")?,
        );
    }
    let confidence_text = if confidence.is_empty() {
        "none".to_string()
    } else {
        confidence
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join(", ")
    };

    let source_rows = sqlx::query(
        "SELECT source, COUNT(*)::bigint AS total FROM exercise_media \
         WHERE user_id IS NULL GROUP BY source ORDER BY source",
    )
    .fetch_all(pool)
    .await?;
    let mut sources = std::collections::BTreeMap::new();
    for row in source_rows {
        sources.insert(
            row.try_get::<String, _>("source")?,
            row.try_get::<i64, _>("total")?,
        );
    }
    let source_text = if sources.is_empty() {
        "none".to_string()
    } else {
        sources
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join(", ")
    };

    let missing_rows = sqlx::query(MISSING_HOME_SQL).fetch_all(pool).await?;
    let missing: Vec<String> = missing_rows
        .iter()
        .map(|row| {
            let id: String = row.get("id");
            let name: String = row.get("name");
            format!("{name} ({id})")
        })
        .collect();

    println!("Coverage summary (global media, catalog source=free-exercise-db):");
    println!("  total exercises: {}", all.total);
    println!("  with image: {}", all.with_image);
    println!("  with gif: {}", all.with_gif);
    println!("  with video: {}", all.with_video);
    println!("  with youtube: {}", all.with_youtube);
    println!("  with any media: {}", all.with_any);
    println!("  without any media: {}", all.without_any);
    println!(
        "  home-eligible (no equipment, bands, dumbbells): total={}, with any media={}, without any media={}",
        home.total, home.with_any, home.without_any
    );
    println!("  home-eligible with image: {}", home.with_image);
    println!("  home-eligible with gif: {}", home.with_gif);
    println!("  home-eligible with video: {}", home.with_video);
    println!("  home-eligible with youtube: {}", home.with_youtube);
    println!("  global media rows by match_confidence: {confidence_text}");
    println!("  global media rows by source: {source_text}");
    if missing.is_empty() {
        println!("  missing home-eligible examples: none");
    } else {
        println!("  missing home-eligible examples: {}", missing.join(", "));
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let data_path = match parse_args() {
        Ok(ParsedArgs::Run(path)) => path,
        Ok(ParsedArgs::Help) => {
            println!("{USAGE}");
            return Ok(());
        }
        Err(message) => {
            eprintln!("{message}\n{USAGE}");
            std::process::exit(2);
        }
    };

    let database_url = std::env::var("DATABASE_URL").map_err(|_| {
        "DATABASE_URL is required (postgres://user:password@host:port/database)".to_string()
    })?;

    let raw_json = match data_path {
        Some(path) => std::fs::read_to_string(&path)
            .map_err(|error| format!("cannot read payload {}: {error}", path.display()))?,
        None => {
            let mut buffer = String::new();
            std::io::stdin().read_to_string(&mut buffer)?;
            buffer
        }
    };
    if raw_json.trim().is_empty() {
        return Err("enrichment payload JSON is empty (provide stdin or --data <path>)".into());
    }
    let payload: EnrichmentPayload = serde_json::from_str(&raw_json)
        .map_err(|error| format!("invalid enrichment payload JSON: {error}"))?;
    let plans = validate_payload(payload)?;
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&database_url)
        .await?;
    let (exercises, media_upserts, translation_updates) =
        upsert_enrichment(&pool, &plans).await?;
    println!(
        "Processed {exercises} exercise plan(s): {media_upserts} global media upserts, \
         {translation_updates} translation updates (existing owner translations preserved)"
    );
    print_coverage(&pool).await?;
    pool.close().await;
    Ok(())
}
