//! Exercise visual media: strict URL validation/normalization and the
//! user-scoped media service.
//!
//! Security contract (S2/S5):
//! * Only `https://` URLs on the exact host allowlist are accepted. No
//!   wildcards, userinfo, ports or subdomain guessing.
//! * YouTube watch/short/youtu.be/embed URLs on allowed YouTube hosts are
//!   normalized to `https://www.youtube-nocookie.com/embed/<id>` with
//!   `type = youtube`; the id must be a standard 11-character token.
//! * Type is inferred from the URL when omitted (`.gif` -> gif,
//!   `.mp4/.webm/...` -> video, image extensions -> image); unknown extensions
//!   require an explicit type.
//! * The server NEVER fetches or downloads a URL; it only stores the string.
//! * Global curated media (`user_id IS NULL`) is visible to every caller and
//!   can never be deleted through user endpoints. User-owned rows are visible
//!   only to their owner; foreign custom exercises behave as 404.

use std::collections::{HashMap, HashSet};

use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::models::{
    ExerciseMediaInput, ExerciseMediaWire, SetExerciseMediaRequest,
};
use crate::exercise::validation::normalize_optional_text;

pub const MAX_MEDIA_URL_LEN: usize = 1000;
pub const MAX_MEDIA_PER_EXERCISE: usize = 20;

/// Exact image host allowlist (no subdomain wildcards), shared with the
/// custom-exercise `images[]` validator. YouTube hosts are intentionally not
/// part of this list: plain image arrays must not reference video pages.
pub(crate) const ALLOWED_IMAGE_HOSTS: &[&str] = &[
    "cdn.jsdelivr.net",
    "raw.githubusercontent.com",
    "upload.wikimedia.org",
];

/// Exact YouTube host allowlist (no subdomain wildcards): `youtube.com`,
/// `youtube-nocookie.com` and their explicit www/m variants are listed
/// individually so a lookalike such as `evil.youtube.com` is rejected.
const ALLOWED_YOUTUBE_HOSTS: &[&str] = &[
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
];

/// Whether `host` is on the exact image-host allowlist.
pub(crate) fn is_allowed_image_host(host: &str) -> bool {
    ALLOWED_IMAGE_HOSTS.contains(&host)
}

fn is_allowed_youtube_host(host: &str) -> bool {
    ALLOWED_YOUTUBE_HOSTS.contains(&host)
}

fn is_allowed_media_host(host: &str) -> bool {
    is_allowed_image_host(host) || is_allowed_youtube_host(host)
}

const FETCH_VISIBLE_MEDIA_SQL: &str = "SELECT m.id, m.exercise_id, m.type AS media_type, m.url, m.position, m.source, m.license, m.attribution_text, m.match_confidence FROM exercise_media m JOIN exercise_catalog c ON c.id = m.exercise_id WHERE m.exercise_id = ANY($1::text[]) AND (m.user_id IS NULL OR m.user_id = $2) AND ((c.source = 'free-exercise-db' AND c.user_id IS NULL) OR (c.source = 'custom' AND c.user_id = $2)) ORDER BY m.exercise_id ASC, m.position ASC, m.id ASC";
const LOCK_VISIBLE_CATALOG_SQL: &str = "SELECT 1 FROM exercise_catalog WHERE id=$1 AND ((source='free-exercise-db' AND user_id IS NULL) OR (source='custom' AND user_id=$2)) FOR SHARE";
const DELETE_CALLER_MEDIA_SQL: &str =
    "DELETE FROM exercise_media WHERE exercise_id=$1 AND user_id=$2";
const INSERT_MEDIA_SQL: &str = "INSERT INTO exercise_media (exercise_id, user_id, type, url, position, source, license, attribution_text, match_confidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'manual')";
const MEDIA_OWNER_SQL: &str =
    "SELECT user_id FROM exercise_media WHERE id=$1 AND exercise_id=$2 FOR UPDATE";
const DELETE_OWNED_MEDIA_SQL: &str =
    "DELETE FROM exercise_media WHERE id=$1 AND exercise_id=$2 AND user_id=$3";
const ALIVE_MEDIA_EXERCISES_SQL: &str = "SELECT DISTINCT m.exercise_id FROM exercise_media m JOIN exercise_catalog c ON c.id = m.exercise_id WHERE m.exercise_id = ANY($1::text[]) AND (m.user_id IS NULL OR m.user_id = $2) AND ((c.source = 'free-exercise-db' AND c.user_id IS NULL) OR (c.source = 'custom' AND c.user_id = $2))";

#[derive(Debug, sqlx::FromRow)]
struct MediaOwnerRow {
    user_id: Option<Uuid>,
}

#[derive(Debug, Clone)]
struct NormalizedMedia {
    media_type: String,
    url: String,
    source: String,
    license: Option<String>,
    attribution_text: Option<String>,
}

fn invalid_url(reason: &str) -> AppError {
    AppError::Validation(format!("URL de medio inválida: {reason}"))
}

fn validate_claimed_type(raw: Option<&str>) -> Result<Option<String>, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(value) => {
            let normalized = value.to_lowercase();
            if matches!(normalized.as_str(), "image" | "gif" | "video" | "youtube") {
                Ok(Some(normalized))
            } else {
                Err(AppError::Validation(
                    "type debe ser image, gif, video o youtube".into(),
                ))
            }
        }
    }
}

fn is_valid_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn youtube_video_id(host: &str, path: &str, query: &str) -> Result<String, AppError> {
    let trimmed_path = path.trim_end_matches('/');
    if host == "youtu.be" {
        let id = trimmed_path.trim_start_matches('/');
        if id.is_empty() || id.contains('/') {
            return Err(invalid_url("no se encontró un id de video de YouTube"));
        }
        return Ok(id.to_string());
    }
    if trimmed_path == "/watch" {
        let id = query
            .split('&')
            .find_map(|pair| {
                let (key, value) = pair.split_once('=')?;
                if key == "v" {
                    Some(value)
                } else {
                    None
                }
            })
            .unwrap_or("");
        if id.is_empty() {
            return Err(invalid_url("la URL de YouTube watch no incluye v=<id>"));
        }
        return Ok(id.to_string());
    }
    if let Some(rest) = trimmed_path.strip_prefix("/embed/") {
        if rest.is_empty() || rest.contains('/') {
            return Err(invalid_url("id de embed de YouTube inválido"));
        }
        return Ok(rest.to_string());
    }
    if let Some(rest) = trimmed_path.strip_prefix("/shorts/") {
        if rest.is_empty() || rest.contains('/') {
            return Err(invalid_url("id de short de YouTube inválido"));
        }
        return Ok(rest.to_string());
    }
    Err(invalid_url(
        "usa una URL de YouTube watch, youtu.be, embed o shorts",
    ))
}

/// Validate and normalize one media URL. Returns `(media_type, normalized_url)`.
/// See the module docs for the exact host, scheme, inference and YouTube rules.
pub fn normalize_media_url(
    raw: &str,
    claimed_type: Option<&str>,
) -> Result<(String, String), AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_MEDIA_URL_LEN {
        return Err(invalid_url("debe ser una URL https:// no vacía de hasta 1000 caracteres"));
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err(invalid_url("no puede contener espacios, controles ni barras invertidas"));
    }
    let Some(scheme) = trimmed.get(..8) else {
        return Err(invalid_url("solo se permiten URLs https://"));
    };
    if !scheme.eq_ignore_ascii_case("https://") {
        return Err(invalid_url("solo se permiten URLs https://"));
    }
    let rest = &trimmed[8..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains(':')
        || authority.contains('[')
        || authority.contains(']')
    {
        return Err(invalid_url("host inválido (sin usuario, puerto ni IPv6)"));
    }
    let host = authority.to_ascii_lowercase();
    if !host
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-')
        || !is_allowed_media_host(&host)
    {
        return Err(AppError::Validation(format!(
            "host de medio no permitido: {host}; usa uno de los hosts permitidos"
        )));
    }
    let after_authority = &rest[authority_end..];
    let claimed = validate_claimed_type(claimed_type)?;

    let is_youtube = is_allowed_youtube_host(&host);

    if is_youtube {
        if let Some(claimed) = claimed.as_deref() {
            if claimed != "youtube" {
                return Err(AppError::Validation(
                    "las URLs de YouTube deben usar type youtube".into(),
                ));
            }
        }
        let without_fragment = after_authority.split('#').next().unwrap_or("");
        let (path, query) = match without_fragment.split_once('?') {
            Some((path, query)) => (path, query),
            None => (without_fragment, ""),
        };
        let id = youtube_video_id(&host, path, query)?;
        if !is_valid_youtube_id(&id) {
            return Err(invalid_url("id de video de YouTube inválido"));
        }
        return Ok((
            "youtube".to_string(),
            format!("https://www.youtube-nocookie.com/embed/{id}"),
        ));
    }

    if claimed.as_deref() == Some("youtube") {
        return Err(AppError::Validation(
            "type youtube requiere una URL de YouTube permitida".into(),
        ));
    }
    let without_fragment = after_authority.split('#').next().unwrap_or("");
    let path = without_fragment.split('?').next().unwrap_or("");
    let last_segment = path.rsplit('/').next().unwrap_or("");
    let extension = last_segment
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    let inferred = match extension.as_deref() {
        Some("gif") => Some("gif"),
        Some("mp4") | Some("webm") | Some("ogg") | Some("ogv") | Some("mov")
        | Some("m4v") => Some("video"),
        Some("jpg") | Some("jpeg") | Some("png") | Some("webp") | Some("avif")
        | Some("svg") => Some("image"),
        _ => None,
    };
    let media_type = match (claimed, inferred) {
        (Some(claimed), _) => claimed,
        (None, Some(inferred)) => inferred.to_string(),
        (None, None) => {
            return Err(AppError::Validation(
                "no se pudo inferir el tipo del medio por la extensión; indica type (image, gif, video o youtube)".into(),
            ))
        }
    };
    Ok((media_type, format!("https://{host}{after_authority}")))
}

/// Validate and normalize one plain image URL using the same `https://`,
/// parser-trick and exact-host policy as media, restricted to
/// [`ALLOWED_IMAGE_HOSTS`] (so YouTube hosts are rejected). Shared by custom
/// exercise `images[]` so both surfaces cannot drift.
pub(crate) fn normalize_image_url(raw: &str) -> Result<String, AppError> {
    match normalize_media_url(raw, Some("image"))? {
        (media_type, url) if media_type == "image" => Ok(url),
        _ => Err(invalid_url("solo se permiten URLs de imagen https://")),
    }
}

fn normalize_media_source(raw: Option<&str>) -> Result<String, AppError> {
    match raw.map(str::trim) {
        None | Some("") => Ok("manual".to_string()),
        Some(value) => {
            if value.chars().count() > 100 || value.contains('\0') {
                Err(AppError::Validation(
                    "source debe tener como máximo 100 caracteres".into(),
                ))
            } else {
                Ok(value.to_string())
            }
        }
    }
}

fn validate_media_list(items: &[ExerciseMediaInput]) -> Result<Vec<NormalizedMedia>, AppError> {
    if items.len() > MAX_MEDIA_PER_EXERCISE {
        return Err(AppError::Validation(format!(
            "no se pueden indicar más de {MAX_MEDIA_PER_EXERCISE} medios por ejercicio"
        )));
    }
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let (media_type, url) = normalize_media_url(&item.url, item.media_type.as_deref())?;
        if !seen_urls.insert(url.clone()) {
            return Err(AppError::Validation(
                "la misma URL de medio está repetida en la lista".into(),
            ));
        }
        let source = normalize_media_source(item.source.as_deref())?;
        let license = normalize_optional_text(item.license.as_deref(), 200, "license")?;
        let attribution_text =
            normalize_optional_text(item.attribution_text.as_deref(), 1000, "attribution_text")?;
        out.push(NormalizedMedia {
            media_type,
            url,
            source,
            license,
            attribution_text,
        });
    }
    Ok(out)
}

/// Visible media rows grouped by exercise id, sorted by `position` then `id`.
/// Global rows (`user_id IS NULL`) plus rows owned by `user_id` are returned
/// only for exercises visible to that caller (global dataset or own custom).
pub async fn fetch_visible_media(
    pool: &PgPool,
    user_id: Uuid,
    exercise_ids: &[String],
) -> Result<HashMap<String, Vec<ExerciseMediaWire>>, AppError> {
    if exercise_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let unique: Vec<String> = exercise_ids
        .iter()
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let rows = sqlx::query_as::<_, ExerciseMediaWire>(FETCH_VISIBLE_MEDIA_SQL)
        .bind(&unique)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut map: HashMap<String, Vec<ExerciseMediaWire>> = HashMap::new();
    for row in rows {
        map.entry(row.exercise_id.clone()).or_default().push(row);
    }
    Ok(map)
}

/// Whether each exercise id has at least one media row visible to the caller.
/// Used for `has_media` on workout/context items.
pub async fn exercises_with_media(
    pool: &PgPool,
    user_id: Uuid,
    exercise_ids: &[String],
) -> Result<HashSet<String>, AppError> {
    if exercise_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let unique: Vec<String> = exercise_ids
        .iter()
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let ids = sqlx::query_scalar::<_, String>(ALIVE_MEDIA_EXERCISES_SQL)
        .bind(&unique)
        .bind(user_id)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    Ok(ids.into_iter().collect())
}

/// Replace the caller's manual media list for a visible exercise, preserving
/// curated global rows. Returns the full visible media list (global + caller)
/// sorted by position/id; an empty input clears the caller's own rows.
pub async fn set_exercise_media(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
    body: &SetExerciseMediaRequest,
) -> Result<Vec<ExerciseMediaWire>, AppError> {
    let normalized = validate_media_list(&body.media)?;
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let exists: Option<i32> = sqlx::query_scalar(LOCK_VISIBLE_CATALOG_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if exists.is_none() {
        return Err(AppError::NotFound);
    }
    sqlx::query(DELETE_CALLER_MEDIA_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    for (index, media) in normalized.iter().enumerate() {
        sqlx::query(INSERT_MEDIA_SQL)
            .bind(exercise_id)
            .bind(user_id)
            .bind(&media.media_type)
            .bind(&media.url)
            .bind(index as i32)
            .bind(&media.source)
            .bind(media.license.as_deref())
            .bind(media.attribution_text.as_deref())
            .execute(&mut *tx)
            .await
            .map_err(|_| AppError::Internal)?;
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    let mut map = fetch_visible_media(pool, user_id, &[exercise_id.to_string()]).await?;
    Ok(map.remove(exercise_id).unwrap_or_default())
}

/// Delete one caller-owned manual media row. Curated global rows answer 403;
/// foreign user rows and invisible exercises answer 404 so no cross-user data
/// is leaked and curated rows are never deleted.
pub async fn delete_exercise_media(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
    media_id: Uuid,
) -> Result<(), AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let exists: Option<i32> = sqlx::query_scalar(LOCK_VISIBLE_CATALOG_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if exists.is_none() {
        return Err(AppError::NotFound);
    }
    let owner = sqlx::query_as::<_, MediaOwnerRow>(MEDIA_OWNER_SQL)
        .bind(media_id)
        .bind(exercise_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;
    match owner.user_id {
        None => {
            return Err(AppError::Forbidden(
                "los medios curados/globales no se pueden eliminar".into(),
            ))
        }
        Some(owner_id) if owner_id != user_id => return Err(AppError::NotFound),
        Some(_) => {}
    }
    let result = sqlx::query(DELETE_OWNED_MEDIA_SQL)
        .bind(media_id)
        .bind(exercise_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_422(err: AppError) {
        let resp = axum::response::IntoResponse::into_response(err);
        assert_eq!(resp.status(), axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn accepts_allowed_hosts_and_infers_types() {
        let cases = [
            (
                "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg",
                "image",
            ),
            (
                "https://cdn.jsdelivr.net/gh/yuhonas/free-exercise-db@d050/exercises/a.gif",
                "gif",
            ),
            (
                "https://upload.wikimedia.org/wikipedia/commons/x/demo.webm",
                "video",
            ),
        ];
        for (url, expected_type) in cases {
            let (media_type, normalized) = normalize_media_url(url, None).unwrap();
            assert_eq!(media_type, expected_type);
            assert_eq!(normalized, url);
        }
        // Explicit type works for an extensionless URL and host casing is normalized.
        let (media_type, normalized) = normalize_media_url(
            "https://RAW.GITHUBUSERCONTENT.COM/not-used",
            Some("image"),
        )
        .unwrap();
        assert_eq!(media_type, "image");
        assert_eq!(
            normalized,
            "https://raw.githubusercontent.com/not-used"
        );
    }

    #[test]
    fn rejects_non_https_disallowed_hosts_and_parser_tricks() {
        let bad = [
            "http://raw.githubusercontent.com/a.jpg",
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
            "file:///etc/passwd",
            "ftp://cdn.jsdelivr.net/a.jpg",
            "https://example.com/a.jpg",
            "https://evil.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://cdn.jsdelivr.net.evil.com/a.jpg",
            "https://raw.githubusercontent.com@evil.com/a.jpg",
            "https://raw.githubusercontent.com:443/a.jpg",
            "https://raw.githubusercontent.com/a b.jpg",
            "https://raw.githubusercontent.com\\@evil.com/a.jpg",
            "",
        ];
        for url in bad {
            assert_422(normalize_media_url(url, Some("image")).unwrap_err());
        }
        // Unknown extension without an explicit type is rejected.
        assert_422(
            normalize_media_url("https://raw.githubusercontent.com/no-extension", None).unwrap_err(),
        );
        // Non-YouTube host cannot claim type youtube.
        assert_422(
            normalize_media_url("https://cdn.jsdelivr.net/a.jpg", Some("youtube")).unwrap_err(),
        );
        // Invalid explicit type rejected.
        assert_422(
            normalize_media_url("https://cdn.jsdelivr.net/a.jpg", Some("audio")).unwrap_err(),
        );
    }

    #[test]
    fn normalizes_youtube_variants_to_nocookie_embed() {
        let variants = [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com/watch?v=dQw4w9WgXcQ&t=30s",
            "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ?si=abcdef",
            "https://www.youtube.com/embed/dQw4w9WgXcQ?rel=0",
            "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
            "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        ];
        for url in variants {
            let (media_type, normalized) = normalize_media_url(url, None).unwrap();
            assert_eq!(media_type, "youtube", "{url}");
            assert_eq!(
                normalized,
                "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
                "{url}"
            );
        }
        // Explicit type youtube is accepted; mismatched type is rejected.
        assert!(normalize_media_url("https://youtu.be/dQw4w9WgXcQ", Some("youtube")).is_ok());
        assert_422(normalize_media_url("https://youtu.be/dQw4w9WgXcQ", Some("image")).unwrap_err());
        for bad in [
            "https://youtu.be/short",
            "https://www.youtube.com/watch",
            "https://www.youtube.com/watch?v=bad id",
            "https://www.youtube.com/channel/abc",
            "https://www.youtube.com/embed/",
        ] {
            assert_422(normalize_media_url(bad, None).unwrap_err());
        }
    }

    #[test]
    fn media_list_validates_duplicates_and_limits() {
        let item = |url: &str| ExerciseMediaInput {
            media_type: None,
            url: url.to_string(),
            source: None,
            license: None,
            attribution_text: None,
        };
        let ok = validate_media_list(&[item("https://cdn.jsdelivr.net/a.jpg")]).unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].source, "manual");
        assert_eq!(ok[0].media_type, "image");
        assert_422(
            validate_media_list(&[
                item("https://cdn.jsdelivr.net/a.jpg"),
                item("https://cdn.jsdelivr.net/a.jpg"),
            ])
            .unwrap_err(),
        );
        let too_many: Vec<ExerciseMediaInput> = (0..=MAX_MEDIA_PER_EXERCISE)
            .map(|i| item(&format!("https://cdn.jsdelivr.net/{i}.jpg")))
            .collect();
        assert_422(validate_media_list(&too_many).unwrap_err());
    }
}
