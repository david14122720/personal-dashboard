//! Exercise catalog service: search/detail + custom CRUD + dataset translation
//! safety.
//!
//! Visibility is strictly user-scoped: global rows (`source='free-exercise-db'`,
//! `user_id IS NULL`) are visible to everyone; custom rows (`source='custom'`,
//! `user_id = caller`) only to their owner. A foreign custom id behaves exactly
//! like a missing row (404) for GET/PATCH/DELETE and like an unknown id (422)
//! when referenced from a workout item.
//!
//! `home_only` is never stored: it is computed on every read as
//! `catalog.equipment <@ COALESCE(profile.equipment, '{}')`, so changing the
//! profile instantly reclassifies exercises (empty equipment is always a subset
//! and therefore always home-eligible).
//!
//! Dataset rows (`source='free-exercise-db'`) are shared global data: only the
//! instance owner (earliest-created user account) may translate `name_es` /
//! `instructions_es` or toggle `active`; other authenticated users receive a
//! 403. Editing the upstream English data is refused with a 422 pointing to
//! custom exercises, and dataset rows can never be deleted. Custom rows are
//! fully editable and user-scoped. Before deleting a custom exercise any
//! referencing `workout_items` get `custom_name` backfilled from the catalog
//! name in the same transaction so the item CHECK (`exercise_id OR custom_name`)
//! stays valid. `set_logs` snapshots survive via `ON DELETE SET NULL`.

use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::helper::is_instance_owner;
use crate::error::AppError;
use crate::exercise::media;
use crate::exercise::models::{
    CatalogExerciseResponse, CatalogQuery, CatalogRow, CreateExerciseRequest,
    PatchExerciseRequest,
};
use crate::exercise::validation::{
    normalize_equipment, normalize_images, normalize_instructions, normalize_muscles,
    normalize_optional_text, require_text, validate_catalog_create, validate_catalog_query,
    validate_force, validate_level, validate_mechanic, MAX_TITLE_LEN,
};

const CATALOG_LIST_SQL: &str = "SELECT c.id, c.name, c.force, c.level, c.mechanic, c.equipment, c.primary_muscles, c.secondary_muscles, c.instructions, c.category, c.images, c.source, c.name_es, c.instructions_es, c.active, c.user_id, (c.equipment <@ COALESCE(p.equipment, '{}'::text[])) AS home_only, c.created_at, c.updated_at FROM exercise_catalog c LEFT JOIN exercise_profile p ON p.user_id=$1 WHERE ((c.source='free-exercise-db' AND c.user_id IS NULL) OR (c.source='custom' AND c.user_id=$1)) AND ($2::boolean OR c.active) AND ($3::text IS NULL OR STRPOS(lower(c.name), $3) > 0 OR STRPOS(lower(COALESCE(c.name_es, '')), $3) > 0) AND ($4::text IS NULL OR $4 = ANY(c.primary_muscles) OR $4 = ANY(c.secondary_muscles)) AND ($5::text IS NULL OR c.equipment @> ARRAY[$5::text]) AND ($6::text IS NULL OR c.level = $6) AND ($7::text IS NULL OR (c.category IS NOT NULL AND lower(c.category) = lower($7))) AND (NOT $8::boolean OR c.equipment <@ COALESCE(p.equipment, '{}'::text[])) ORDER BY lower(COALESCE(c.name_es, c.name)) ASC, c.id ASC LIMIT $9";

const CATALOG_GET_SQL: &str = "SELECT c.id, c.name, c.force, c.level, c.mechanic, c.equipment, c.primary_muscles, c.secondary_muscles, c.instructions, c.category, c.images, c.source, c.name_es, c.instructions_es, c.active, c.user_id, (c.equipment <@ COALESCE(p.equipment, '{}'::text[])) AS home_only, c.created_at, c.updated_at FROM exercise_catalog c LEFT JOIN exercise_profile p ON p.user_id=$2 WHERE c.id=$1 AND ((c.source='free-exercise-db' AND c.user_id IS NULL) OR (c.source='custom' AND c.user_id=$2))";

const CATALOG_CREATE_SQL: &str = "INSERT INTO exercise_catalog (id, name, force, level, mechanic, equipment, primary_muscles, secondary_muscles, instructions, category, images, source, name_es, instructions_es, active, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'custom',$12,$13,$14,$15)";

const CATALOG_PATCH_DATASET_SQL: &str = "UPDATE exercise_catalog SET name_es=$2, instructions_es=$3, active=$4, updated_at=now() WHERE id=$1 AND source='free-exercise-db' AND user_id IS NULL";

const CATALOG_PATCH_CUSTOM_SQL: &str = "UPDATE exercise_catalog SET name=$2, force=$3, level=$4, mechanic=$5, equipment=$6, primary_muscles=$7, secondary_muscles=$8, instructions=$9, category=$10, images=$11, name_es=$12, instructions_es=$13, active=$14, updated_at=now() WHERE id=$1 AND source='custom' AND user_id=$15";

const CATALOG_BACKFILL_ITEM_NAMES_SQL: &str = "UPDATE workout_items wi SET custom_name = COALESCE(NULLIF(btrim(wi.custom_name), ''), $2), updated_at=now() WHERE wi.exercise_id=$1";
const CATALOG_DELETE_CUSTOM_SQL: &str =
    "DELETE FROM exercise_catalog WHERE id=$1 AND source='custom' AND user_id=$2";
const CATALOG_LOCK_SQL: &str = "SELECT source, user_id, name FROM exercise_catalog WHERE id=$1 FOR UPDATE";
const ENSURE_EXERCISES_ACTIVE_SQL: &str = "SELECT id, active FROM exercise_catalog WHERE id = ANY($1::text[]) AND ((source='free-exercise-db' AND user_id IS NULL) OR (source='custom' AND user_id=$2))";

pub async fn list_catalog(
    pool: &PgPool,
    user_id: Uuid,
    query: &CatalogQuery,
) -> Result<Vec<CatalogExerciseResponse>, AppError> {
    let filters = validate_catalog_query(query)?;
    let rows = sqlx::query_as::<_, CatalogRow>(CATALOG_LIST_SQL)
        .bind(user_id)
        .bind(filters.include_inactive)
        .bind(filters.text.as_deref())
        .bind(filters.muscle.as_deref())
        .bind(filters.equipment.as_deref())
        .bind(filters.level.as_deref())
        .bind(filters.category.as_deref())
        .bind(filters.home_only)
        .bind(filters.limit)
        .fetch_all(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let mut responses: Vec<CatalogExerciseResponse> = rows
        .into_iter()
        .map(CatalogExerciseResponse::from)
        .collect();
    let ids: Vec<String> = responses.iter().map(|row| row.id.clone()).collect();
    let mut media_map = media::fetch_visible_media(pool, user_id, &ids).await?;
    for response in &mut responses {
        response.media = media_map.remove(&response.id).unwrap_or_default();
    }
    Ok(responses)
}

pub async fn get_catalog_exercise(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
) -> Result<CatalogExerciseResponse, AppError> {
    fetch_catalog_by_id(pool, user_id, exercise_id)
        .await?
        .ok_or(AppError::NotFound)
}

async fn fetch_catalog_by_id(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
) -> Result<Option<CatalogExerciseResponse>, AppError> {
    let row = sqlx::query_as::<_, CatalogRow>(CATALOG_GET_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mut response = CatalogExerciseResponse::from(row);
    let mut media_map =
        media::fetch_visible_media(pool, user_id, std::slice::from_ref(&response.id)).await?;
    response.media = media_map.remove(&response.id).unwrap_or_default();
    Ok(Some(response))
}

pub async fn create_custom_exercise(
    pool: &PgPool,
    user_id: Uuid,
    body: &CreateExerciseRequest,
) -> Result<CatalogExerciseResponse, AppError> {
    let validated = validate_catalog_create(body)?;
    let id = validated
        .id
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let insert = sqlx::query(CATALOG_CREATE_SQL)
        .bind(&id)
        .bind(&validated.name)
        .bind(validated.force.as_deref())
        .bind(validated.level.as_deref())
        .bind(validated.mechanic.as_deref())
        .bind(&validated.equipment)
        .bind(&validated.primary_muscles)
        .bind(&validated.secondary_muscles)
        .bind(&validated.instructions)
        .bind(validated.category.as_deref())
        .bind(&validated.images)
        .bind(validated.name_es.as_deref())
        .bind(&validated.instructions_es)
        .bind(validated.active)
        .bind(user_id)
        .execute(pool)
        .await;
    match insert {
        Ok(_) => {}
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("23505") => {
            return Err(AppError::Conflict(
                "ya existe un ejercicio con ese id; usa otro id o edítalo con PATCH".into(),
            ));
        }
        Err(_) => return Err(AppError::Internal),
    }
    fetch_catalog_by_id(pool, user_id, &id)
        .await?
        .ok_or(AppError::Internal)
}

pub async fn patch_catalog_exercise(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
    body: &PatchExerciseRequest,
) -> Result<CatalogExerciseResponse, AppError> {
    let current = sqlx::query_as::<_, CatalogRow>(CATALOG_GET_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|_| AppError::Internal)?
        .ok_or(AppError::NotFound)?;

    if current.source == "free-exercise-db" {
        if !is_instance_owner(pool, user_id).await? {
            return Err(AppError::Forbidden(
                "solo el dueño de la instancia puede editar las traducciones o el estado de los ejercicios del catálogo base; crea un ejercicio personalizado para personalizarlo".into(),
            ));
        }
        let forbidden = body.name.is_some()
            || body.force.is_some()
            || body.level.is_some()
            || body.mechanic.is_some()
            || body.equipment.is_some()
            || body.primary_muscles.is_some()
            || body.secondary_muscles.is_some()
            || body.instructions.is_some()
            || body.category.is_some()
            || body.images.is_some();
        if forbidden {
            return Err(AppError::Validation(
                "los ejercicios del catálogo base solo permiten editar name_es, instructions_es y active; crea un ejercicio personalizado para cambiar el resto".into(),
            ));
        }
        if body.name_es.is_none() && body.instructions_es.is_none() && body.active.is_none() {
            return Err(AppError::Validation(
                "no se enviaron campos editables (name_es, instructions_es o active)".into(),
            ));
        }
        let name_es = match body.name_es.as_ref() {
            None => current.name_es,
            Some(None) => None,
            Some(Some(raw)) => {
                normalize_optional_text(Some(raw.as_str()), MAX_TITLE_LEN, "name_es")?
            }
        };
        let instructions_es = match body.instructions_es.as_ref() {
            None => current.instructions_es,
            Some(None) => None,
            Some(Some(lines)) => {
                let normalized = normalize_instructions(lines)?;
                if normalized.is_empty() {
                    None
                } else {
                    Some(normalized)
                }
            }
        };
        let active = body.active.unwrap_or(current.active);
        sqlx::query(CATALOG_PATCH_DATASET_SQL)
            .bind(exercise_id)
            .bind(name_es.as_deref())
            .bind(&instructions_es)
            .bind(active)
            .execute(pool)
            .await
            .map_err(|_| AppError::Internal)?;
        return fetch_catalog_by_id(pool, user_id, exercise_id)
            .await?
            .ok_or(AppError::Internal);
    }

    let any_field = body.name.is_some()
        || body.force.is_some()
        || body.level.is_some()
        || body.mechanic.is_some()
        || body.equipment.is_some()
        || body.primary_muscles.is_some()
        || body.secondary_muscles.is_some()
        || body.instructions.is_some()
        || body.category.is_some()
        || body.images.is_some()
        || body.name_es.is_some()
        || body.instructions_es.is_some()
        || body.active.is_some();
    if !any_field {
        return Err(AppError::Validation(
            "no se enviaron campos editables; envía al menos un campo a corregir".into(),
        ));
    }
    let name = match body.name.as_deref() {
        Some(raw) => require_text(raw, MAX_TITLE_LEN, "name")?,
        None => current.name,
    };
    let force = match body.force.as_ref() {
        None => current.force,
        Some(None) => None,
        Some(Some(raw)) => validate_force(Some(raw.as_str()))?,
    };
    let level = match body.level.as_ref() {
        None => current.level,
        Some(None) => None,
        Some(Some(raw)) => validate_level(Some(raw.as_str()))?,
    };
    let mechanic = match body.mechanic.as_ref() {
        None => current.mechanic,
        Some(None) => None,
        Some(Some(raw)) => validate_mechanic(Some(raw.as_str()))?,
    };
    let equipment = match body.equipment.as_deref() {
        Some(values) => normalize_equipment(values)?,
        None => current.equipment,
    };
    let primary_muscles = match body.primary_muscles.as_deref() {
        Some(values) => normalize_muscles(values)?,
        None => current.primary_muscles,
    };
    let secondary_muscles = match body.secondary_muscles.as_deref() {
        Some(values) => normalize_muscles(values)?,
        None => current.secondary_muscles,
    };
    let instructions = match body.instructions.as_deref() {
        Some(values) => normalize_instructions(values)?,
        None => current.instructions,
    };
    let category = match body.category.as_ref() {
        None => current.category,
        Some(None) => None,
        Some(Some(raw)) => normalize_optional_text(Some(raw.as_str()), 64, "category")?,
    };
    let images = match body.images.as_deref() {
        Some(values) => normalize_images(values)?,
        None => current.images,
    };
    let name_es = match body.name_es.as_ref() {
        None => current.name_es,
        Some(None) => None,
        Some(Some(raw)) => {
            normalize_optional_text(Some(raw.as_str()), MAX_TITLE_LEN, "name_es")?
        }
    };
    let instructions_es = match body.instructions_es.as_ref() {
        None => current.instructions_es,
        Some(None) => None,
        Some(Some(lines)) => {
            let normalized = normalize_instructions(lines)?;
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        }
    };
    let active = body.active.unwrap_or(current.active);
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    sqlx::query(CATALOG_PATCH_CUSTOM_SQL)
        .bind(exercise_id)
        .bind(&name)
        .bind(force.as_deref())
        .bind(level.as_deref())
        .bind(mechanic.as_deref())
        .bind(&equipment)
        .bind(&primary_muscles)
        .bind(&secondary_muscles)
        .bind(&instructions)
        .bind(category.as_deref())
        .bind(&images)
        .bind(name_es.as_deref())
        .bind(&instructions_es)
        .bind(active)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    fetch_catalog_by_id(pool, user_id, exercise_id)
        .await?
        .ok_or(AppError::Internal)
}

pub async fn delete_custom_exercise(
    pool: &PgPool,
    user_id: Uuid,
    exercise_id: &str,
) -> Result<(), AppError> {
    let mut tx = pool.begin().await.map_err(|_| AppError::Internal)?;
    let row = sqlx::query_as::<_, (String, Option<Uuid>, String)>(CATALOG_LOCK_SQL)
        .bind(exercise_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    let Some((source, owner, name)) = row else {
        return Err(AppError::NotFound);
    };
    if source != "custom" {
        return Err(AppError::Validation(
            "los ejercicios del catálogo base (free-exercise-db) son compartidos y no se pueden eliminar; solo se pueden eliminar ejercicios personalizados (source='custom')".into(),
        ));
    }
    if owner != Some(user_id) {
        return Err(AppError::NotFound);
    }
    sqlx::query(CATALOG_BACKFILL_ITEM_NAMES_SQL)
        .bind(exercise_id)
        .bind(&name)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    sqlx::query(CATALOG_DELETE_CUSTOM_SQL)
        .bind(exercise_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| AppError::Internal)?;
    tx.commit().await.map_err(|_| AppError::Internal)?;
    Ok(())
}

/// Validate that every referenced catalog id exists, is visible to the user
/// (global or owned custom) and is active. Shared by workout create and item
/// mutations; accepts a transaction or pool executor.
pub async fn ensure_exercises_active<'e, E>(
    db: E,
    user_id: Uuid,
    exercise_ids: &[String],
) -> Result<(), AppError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    if exercise_ids.is_empty() {
        return Ok(());
    }
    let unique: Vec<String> = exercise_ids
        .iter()
        .cloned()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let rows = sqlx::query_as::<_, (String, bool)>(ENSURE_EXERCISES_ACTIVE_SQL)
    .bind(&unique)
    .bind(user_id)
    .fetch_all(db)
    .await
    .map_err(|_| AppError::Internal)?;
    let map: std::collections::HashMap<String, bool> = rows.into_iter().collect();
    for id in unique {
        match map.get(&id) {
            None => {
                return Err(AppError::Validation(format!(
                    "exercise_id `{id}` no existe en el catálogo; créalo o usa un id válido"
                )));
            }
            Some(false) => {
                return Err(AppError::Validation(format!(
                    "exercise_id `{id}` está inactivo; actívalo con PATCH /api/exercise/catalog/{id} o usa otro"
                )));
            }
            Some(true) => {}
        }
    }
    Ok(())
}
