//! Exercise API integration tests against an ephemeral PostgreSQL database.
//!
//! These tests SKIP when `DATABASE_URL` is unset (same convention as the rest
//! of the backend tests). When run, they MUST only point at a throwaway
//! database with migrations 0001..0027 applied; every test seeds a unique
//! throwaway user and deletes it at the end (all exercise rows cascade).

use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

use crate::api_rate_limit::ApiRateLimiter;
use crate::auth::rate_limit::LoginRateLimiter;
use crate::exercise::dates::{add_days, today_bogota};
use crate::state::AppState;

struct TestApp {
    app: Router,
    pool: PgPool,
    token: String,
    user_id: Uuid,
}

async fn setup() -> Option<TestApp> {
    let url = std::env::var("DATABASE_URL").ok()?;
    let pool = PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
    let user_id: Uuid = sqlx::query_scalar(
        "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
    )
    .bind(format!("exercise-test-{}@example.com", Uuid::new_v4()))
    .bind("not-a-real-hash")
    .bind("exercise test")
    .fetch_one(&pool)
    .await
    .expect("seed user");
    let token = crate::auth::tokens::generate_token();
    sqlx::query(
        "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
    )
    .bind(user_id)
    .bind(crate::auth::tokens::hash_token(&token))
    .execute(&pool)
    .await
    .expect("seed session");
    let state = AppState {
        pool: pool.clone(),
        session_ttl_hours: 24,
        rate_limiter: Arc::new(LoginRateLimiter::new()),
    };
    let app = crate::assemble(
        state,
        None,
        crate::api_routes(),
        Duration::from_secs(15),
        ApiRateLimiter::for_tests(
            100_000,
            crate::api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
        ),
    );
    Some(TestApp {
        app,
        pool,
        token,
        user_id,
    })
}

impl TestApp {
    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method.clone())
            .uri(format!("/api{path}"))
            .header("authorization", format!("Bearer {}", self.token));
        let body = match body {
            Some(value) => {
                builder = builder.header("content-type", "application/json");
                Body::from(value.to_string())
            }
            None => {
                if matches!(method, Method::POST | Method::PATCH | Method::PUT) {
                    builder = builder.header("content-type", "application/json");
                    Body::from("{}")
                } else {
                    Body::empty()
                }
            }
        };
        let response = self
            .app
            .clone()
            .oneshot(builder.body(body).expect("request builds"))
            .await
            .expect("router answers");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .expect("read body");
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, value)
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        self.call(Method::GET, path, None).await
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(Method::POST, path, Some(body)).await
    }

    async fn put(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(Method::PUT, path, Some(body)).await
    }

    async fn patch(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call(Method::PATCH, path, Some(body)).await
    }

    async fn delete(&self, path: &str) -> (StatusCode, Value) {
        self.call(Method::DELETE, path, None).await
    }

    async fn create_exercise(&self, body: Value) -> Value {
        let (status, value) = self.post("/exercise/catalog", body).await;
        assert_eq!(status, StatusCode::CREATED, "create exercise: {value}");
        value
    }

    async fn create_workout(&self, body: Value) -> Value {
        let (status, value) = self.post("/exercise/workouts", body).await;
        assert_eq!(status, StatusCode::CREATED, "create workout: {value}");
        value
    }

    async fn cleanup(self) {
        let _ = sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(self.user_id)
            .execute(&self.pool)
            .await;
    }
}

fn day(offset: i64) -> String {
    add_days(today_bogota(), offset)
        .format("%Y-%m-%d")
        .to_string()
}

fn exercise_payload(name: &str, equipment: Vec<&str>, primary: &[&str], secondary: &[&str]) -> Value {
    json!({
        "name": name,
        "level": "beginner",
        "equipment": equipment,
        "primary_muscles": primary,
        "secondary_muscles": secondary,
        "instructions": ["Paso 1", "Paso 2"],
    })
}

#[tokio::test]
async fn profile_completeness_validation_and_context_contract() {
    let Some(app) = setup().await else {
        eprintln!("SKIP profile_completeness_validation_and_context_contract: no DATABASE_URL");
        return;
    };
    let (status, profile) = app.get("/exercise/profile").await;
    assert_eq!(status, StatusCode::OK);
    assert!(profile.is_null());

    let (status, context) = app.get("/exercise/context?days_back=14&days_ahead=3").await;
    assert_eq!(status, StatusCode::OK, "{context}");
    for key in [
        "planned_workouts",
        "unconfirmed_past",
        "profile",
        "profile_complete",
        "adherence",
        "hints",
        "user_notes",
        "recent_sessions",
        "last_done_by_exercise",
        "muscle_status",
        "body",
    ] {
        assert!(context.get(key).is_some(), "context missing key {key}: {context}");
    }
    assert_eq!(context["profile_complete"], false);
    assert_eq!(
        context["body"]["missing_fields"],
        json!(["height_cm", "birth_date", "weight_kg", "sex_for_formula", "activity_level"])
    );
    for key in [
        "week_percent",
        "week_planned",
        "week_completed",
        "week_skipped",
        "current_streak_days",
        "best_streak_days",
        "minutes_this_week",
    ] {
        assert!(
            context["adherence"].get(key).is_some(),
            "adherence missing {key}: {}",
            context["adherence"]
        );
    }
    assert!(context["hints"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hint| hint.as_str().unwrap_or("").contains("Perfil incompleto")));

    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({"level": "beginner", "limitations": ""}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], false, "empty limitations is unset");

    let (status, err) = app
        .put("/exercise/profile", json!({"level": "athlete"}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["code"], "VALIDATION_ERROR");

    let (status, profile) = app
        .put(
            "/exercise/profile",
            json!({
                "equipment": [" Bands ", "bands", "body only"],
                "level": "beginner",
                "goals": "Fuerza",
                "limitations": "Ninguna",
                "days_per_week": 3,
                "default_minutes": 30,
                "notes": "En casa",
                "height_cm": 175,
                "birth_date": "1990-05-10",
                "sex_for_formula": "male",
                "activity_level": "moderate",
                "target_weight_kg": 70,
                "bmr_override_kcal": null
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{profile}");
    assert_eq!(profile["equipment"], json!(["bands"]));
    assert_eq!(profile["level"], "beginner");
    assert_eq!(profile["height_cm"], 175.0);
    assert_eq!(profile["birth_date"], "1990-05-10");
    assert_eq!(profile["sex_for_formula"], "male");
    assert_eq!(profile["activity_level"], "moderate");
    assert_eq!(profile["target_weight_kg"], 70.0);
    assert!(profile["bmr_override_kcal"].is_null());

    // Without a weight measurement the new completeness rule is still false.
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], false);
    assert!(context["hints"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hint| hint.as_str().unwrap_or("").contains("Perfil incompleto")));

    let (status, measurement) = app
        .put("/exercise/measurements", json!({"weight_kg": 80}))
        .await;
    assert_eq!(status, StatusCode::OK, "{measurement}");
    assert_eq!(measurement["weight_kg"], 80.0);
    assert_eq!(measurement["source"], "manual");

    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], true);
    assert_eq!(context["body"]["current_weight"], 80.0);
    assert!(context["hints"]
        .as_array()
        .unwrap()
        .iter()
        .all(|hint| !hint.as_str().unwrap_or("").contains("Perfil incompleto")));

    let (status, _) = app
        .put("/exercise/profile", json!({"days_per_week": 8}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _) = app
        .put("/exercise/profile", json!({"default_minutes": 0}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let (status, _) = app.get("/exercise/context").await;
    assert_eq!(status, StatusCode::OK);
    app.cleanup().await;
}

#[tokio::test]
async fn catalog_home_only_is_query_time_and_custom_lifecycle() {
    let Some(app) = setup().await else {
        eprintln!("SKIP catalog_home_only_is_query_time_and_custom_lifecycle: no DATABASE_URL");
        return;
    };
    let no_equipment = app
        .create_exercise(exercise_payload("Push-up", vec![], &["Chest"], &["Triceps"]))
        .await;
    assert_eq!(no_equipment["source"], "custom");
    assert_eq!(no_equipment["home_only"], true);
    assert_eq!(no_equipment["user_id"], app.user_id.to_string());

    let dumbbell = app
        .create_exercise(exercise_payload(
            "Dumbbell Press",
            vec!["Dumbbell"],
            &["Chest"],
            &[],
        ))
        .await;
    assert_eq!(dumbbell["home_only"], false);
    let dumbbell_id = dumbbell["id"].as_str().unwrap().to_string();

    let (status, _) = app
        .put("/exercise/profile", json!({"equipment": ["dumbbell"], "level": "beginner", "limitations": "Ninguna"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, fetched) = app.get(&format!("/exercise/catalog/{dumbbell_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["home_only"], true, "profile change reclassifies at query time");

    let (status, list) = app
        .get("/exercise/catalog?q=dumbbell&home_only=true")
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(list.as_array().unwrap().iter().any(|e| e["id"] == dumbbell_id));

    let (status, _) = app
        .put("/exercise/profile", json!({"equipment": [], "level": "beginner", "limitations": "Ninguna"}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, fetched) = app.get(&format!("/exercise/catalog/{dumbbell_id}")).await;
    assert_eq!(fetched["home_only"], false);

    let (status, patched) = app
        .patch(
            &format!("/exercise/catalog/{dumbbell_id}"),
            json!({"name_es": "Press con mancuerna", "equipment": ["dumbbell", "band"], "active": true}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["name_es"], "Press con mancuerna");
    assert_eq!(patched["equipment"], json!(["dumbbell", "band"]));

    // Dataset safety: a global dataset row cannot be deleted via the API.
    let dataset_id = format!("test_dataset_{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO exercise_catalog (id, name, equipment, primary_muscles, source, user_id) VALUES ($1,'Dataset Row','{}','{chest}','free-exercise-db',NULL)",
    )
    .bind(&dataset_id)
    .execute(&app.pool)
    .await
    .expect("seed dataset row");
    let (status, err) = app.delete(&format!("/exercise/catalog/{dataset_id}")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM exercise_catalog WHERE id=$1)")
            .bind(&dataset_id)
            .fetch_one(&app.pool)
            .await
            .expect("probe dataset row");
    assert!(exists, "refused DELETE must leave the shared row intact");

    // Foreign custom rows are invisible (404).
    let other = setup().await.expect("second test app");
    let (status, _) = other.get(&format!("/exercise/catalog/{dumbbell_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = other
        .patch(&format!("/exercise/catalog/{dumbbell_id}"), json!({"name": "Hack"}))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = other.delete(&format!("/exercise/catalog/{dumbbell_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    sqlx::query("DELETE FROM exercise_catalog WHERE id=$1")
        .bind(&dataset_id)
        .execute(&app.pool)
        .await
        .expect("cleanup dataset row");
    other.cleanup().await;
    app.cleanup().await;
}

#[tokio::test]
async fn dataset_catalog_rows_owner_patch_only() {
    let Some(owner) = setup().await else {
        eprintln!("SKIP dataset_catalog_rows_owner_patch_only: no DATABASE_URL");
        return;
    };
    sqlx::query("UPDATE users SET created_at = '1970-01-01T00:00:00Z'::timestamptz WHERE id=$1")
        .bind(owner.user_id)
        .execute(&owner.pool)
        .await
        .expect("pin owner as earliest user");
    let dataset_id = format!("test_dataset_owner_{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO exercise_catalog (id, name, equipment, primary_muscles, source, user_id) VALUES ($1,'Dataset Row','{}','{chest}','free-exercise-db',NULL)",
    )
    .bind(&dataset_id)
    .execute(&owner.pool)
    .await
    .expect("seed dataset row");

    // Owner: translations and active toggle persist; absent fields are kept.
    let (status, patched) = owner
        .patch(
            &format!("/exercise/catalog/{dataset_id}"),
            json!({"name_es": "Fila base"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["name_es"], "Fila base");
    assert_eq!(patched["source"], "free-exercise-db");

    let (status, patched) = owner
        .patch(
            &format!("/exercise/catalog/{dataset_id}"),
            json!({"instructions_es": ["Hazlo", "Respira"]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["name_es"], "Fila base");
    assert_eq!(patched["instructions_es"], json!(["Hazlo", "Respira"]));

    let (status, patched) = owner
        .patch(
            &format!("/exercise/catalog/{dataset_id}"),
            json!({"active": false}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["active"], false);

    let row: (Option<String>, Option<Vec<String>>, bool) =
        sqlx::query_as("SELECT name_es, instructions_es, active FROM exercise_catalog WHERE id=$1")
            .bind(&dataset_id)
            .fetch_one(&owner.pool)
            .await
            .expect("read dataset row");
    assert_eq!(row.0.as_deref(), Some("Fila base"));
    assert_eq!(
        row.1,
        Some(vec!["Hazlo".to_string(), "Respira".to_string()])
    );
    assert!(!row.2);

    // Owner: explicit null clears nullable translations; empty/forbidden patch rejected.
    let (status, patched) = owner
        .patch(
            &format!("/exercise/catalog/{dataset_id}"),
            json!({"name_es": null, "instructions_es": null, "active": true}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert!(patched["name_es"].is_null());
    assert!(patched["instructions_es"].is_null());
    assert_eq!(patched["active"], true);

    let (status, err) = owner
        .patch(
            &format!("/exercise/catalog/{dataset_id}"),
            json!({"name": "Changed"}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    assert_eq!(err["error"]["code"], "VALIDATION_ERROR");
    let (status, err) = owner
        .patch(&format!("/exercise/catalog/{dataset_id}"), json!({}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");

    // Non-owner (a newer account) gets 403 on every dataset PATCH vector.
    let non_owner = setup().await.expect("second test app");
    assert_ne!(non_owner.user_id, owner.user_id);
    for payload in [
        json!({"name_es": "Hack"}),
        json!({"instructions_es": ["Hack"]}),
        json!({"active": false}),
        json!({"name_es": "Hack", "instructions_es": ["Hack"], "active": false}),
        json!({"name": "Changed"}),
    ] {
        let (status, err) = non_owner
            .patch(&format!("/exercise/catalog/{dataset_id}"), payload.clone())
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{err}");
        assert_eq!(err["error"]["code"], "FORBIDDEN");
        assert!(err["error"]["message"].as_str().unwrap().contains("dueño"));
    }
    let row: (Option<String>, Option<Vec<String>>, bool) =
        sqlx::query_as("SELECT name_es, instructions_es, active FROM exercise_catalog WHERE id=$1")
            .bind(&dataset_id)
            .fetch_one(&owner.pool)
            .await
            .expect("read dataset row");
    assert_eq!(
        row,
        (None, None, true),
        "non-owner PATCH must not mutate the shared row"
    );

    sqlx::query("DELETE FROM exercise_catalog WHERE id=$1")
        .bind(&dataset_id)
        .execute(&owner.pool)
        .await
        .expect("cleanup dataset row");
    non_owner.cleanup().await;
    owner.cleanup().await;
}

#[tokio::test]
async fn workout_create_replace_validation_and_estimated_warning() {
    let Some(app) = setup().await else {
        eprintln!("SKIP workout_create_replace_validation_and_estimated_warning: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Push-up", vec![], &["Chest"], &["Triceps"]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    let inactive = app
        .create_exercise(exercise_payload("Old Move", vec![], &["Back"], &[]))
        .await;
    let inactive_id = inactive["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .patch(
            &format!("/exercise/catalog/{inactive_id}"),
            json!({"active": false}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let date = day(0);
    let payload = json!({
        "date": date,
        "title": "Día de empuje",
        "focus": "Pecho",
        "planned_minutes": 20,
        "estimated_minutes": 40,
        "equipment": ["mat"],
        "coach_notes": "Rutina breve",
        "items": [
            {
                "position": 0,
                "phase": "warmup",
                "custom_name": "Movilidad",
                "sets": 2,
                "duration_seconds": 60,
                "rest_seconds": 15
            },
            {
                "position": 1,
                "phase": "main",
                "exercise_id": exercise_id,
                "sets": 3,
                "reps": 10,
                "rest_seconds": 60,
                "target_weight": "10.5"
            },
            {
                "position": 2,
                "phase": "cooldown",
                "custom_name": "Estiramiento",
                "sets": 1,
                "duration_seconds": 120
            }
        ]
    });
    let (status, workout) = app.post("/exercise/workouts", payload.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{workout}");
    assert_eq!(workout["status"], "planned");
    assert_eq!(workout["source"], "manual");
    assert_eq!(workout["date"], date);
    let warnings = workout["warnings"].as_array().expect("warnings array");
    assert!(!warnings.is_empty(), "estimated_minutes deviates >15%");
    assert!(warnings[0].as_str().unwrap().contains("estimated_minutes"));
    let items = workout["items"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["phase"], "warmup");
    assert_eq!(items[1]["phase"], "main");
    assert_eq!(items[2]["phase"], "cooldown");
    assert_eq!(items[1]["exercise_id"], exercise_id);
    assert_eq!(items[1]["target_weight"], "10.50");
    assert_eq!(items[1]["exercise_name"], "Push-up");
    let phase_minutes = workout["phase_minutes"].as_object().unwrap();
    assert!(phase_minutes["warmup"].as_f64().unwrap() > 0.0);
    assert!(phase_minutes["main"].as_f64().unwrap() > 0.0);
    assert!(phase_minutes["cooldown"].as_f64().unwrap() > 0.0);
    let first_id = workout["id"].as_str().unwrap().to_string();

    // Occupied date without replace -> 409.
    let (status, err) = app.post("/exercise/workouts", payload.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");
    assert!(err["error"]["message"].as_str().unwrap().contains("replace=true"));

    // replace=true replaces the day (no session yet).
    let mut replacement = payload.clone();
    replacement["title"] = json!("Día reemplazado");
    replacement["replace"] = json!(true);
    let (status, replaced) = app.post("/exercise/workouts", replacement).await;
    assert_eq!(status, StatusCode::CREATED, "{replaced}");
    let second_id = replaced["id"].as_str().unwrap().to_string();
    assert_ne!(first_id, second_id);
    let (status, _) = app.get(&format!("/exercise/workouts/{first_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = app.get(&format!("/exercise/workouts/{second_id}")).await;
    assert_eq!(status, StatusCode::OK);

    // Validation errors.
    let bad_cases = vec![
        json!({"date": day(1), "title": "x", "items": [{"position": 0, "custom_name": "a", "reps": 5}, {"position": 0, "custom_name": "b", "reps": 5}]}),
        json!({"date": day(1), "title": "x", "items": [{"custom_name": "a", "sets": 2}]}),
        json!({"date": day(1), "title": "x", "items": [{"phase": "sprint", "custom_name": "a", "reps": 5}]}),
        json!({"date": day(1), "title": "x", "items": [{"exercise_id": exercise_id, "sets": 0, "reps": 5}]}),
        json!({"date": day(1), "title": "x", "items": [{"exercise_id": inactive_id, "reps": 5}]}),
        json!({"date": day(1), "title": "x", "items": [{"exercise_id": "missing-exercise-id", "reps": 5}]}),
        json!({"date": "not-a-date", "title": "x"}),
    ];
    for bad in bad_cases {
        let (status, err) = app.post("/exercise/workouts", bad).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    }

    // An existing session blocks replace on that date.
    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": second_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{session}");
    let mut blocked = payload;
    blocked["replace"] = json!(true);
    let (status, err) = app.post("/exercise/workouts", blocked).await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");
    assert!(err["error"]["message"].as_str().unwrap().contains("sesión"));
    app.cleanup().await;
}

#[tokio::test]
async fn replace_refused_when_day_has_session_and_items_lifecycle() {
    let Some(app) = setup().await else {
        eprintln!("SKIP replace_refused_when_day_has_session_and_items_lifecycle: no DATABASE_URL");
        return;
    };
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Rutina items",
            "planned_minutes": 20,
            "estimated_minutes": 20,
            "items": [
                {"position": 0, "phase": "warmup", "custom_name": "A", "sets": 2, "duration_seconds": 30},
                {"position": 1, "phase": "main", "custom_name": "B", "sets": 3, "reps": 10},
                {"position": 2, "phase": "cooldown", "custom_name": "C", "sets": 1, "duration_seconds": 60}
            ]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    let items = workout["items"].as_array().unwrap();

    // Add item without position appends.
    let (status, added) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/items"),
            json!({"phase": "main", "custom_name": "D", "sets": 1, "reps": 5}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{added}");
    assert_eq!(added["position"], 3);
    let added_id = added["id"].as_str().unwrap().to_string();
    // Duplicate position rejected.
    let (status, err) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/items"),
            json!({"position": 0, "custom_name": "E", "reps": 3}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");

    // PATCH item updates mutable fields.
    let b_id = items[1]["id"].as_str().unwrap().to_string();
    let (status, patched) = app
        .patch(
            &format!("/exercise/workouts/{workout_id}/items/{b_id}"),
            json!({"reps": 12, "notes": "Más lento", "phase": "main"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["reps"], 12);
    assert_eq!(patched["notes"], "Más lento");

    // DELETE item compacts positions.
    let a_id = items[0]["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .delete(&format!("/exercise/workouts/{workout_id}/items/{a_id}"))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, workout) = app.get(&format!("/exercise/workouts/{workout_id}")).await;
    let remaining: Vec<String> = workout["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap().to_string())
        .collect();
    let mut positions: Vec<i64> = workout["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["position"].as_i64().unwrap())
        .collect();
    positions.sort();
    assert_eq!(positions, vec![0, 1, 2], "positions compacted");

    // Reorder validates exact set.
    let (status, err) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/items/reorder"),
            json!({"item_ids": [remaining[0]]}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let mut reversed = remaining.clone();
    reversed.reverse();
    let (status, reordered) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/items/reorder"),
            json!({"ordered_item_ids": reversed}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{reordered}");
    for (index, expected_id) in reversed.iter().enumerate() {
        let item = reordered["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == expected_id.as_str())
            .expect("reordered item present");
        assert_eq!(
            item["position"], index as i64,
            "ordered_item_ids index becomes the new position"
        );
    }

    // PUT items replaces all items transactionally.
    let (status, replaced) = app
        .put(
            &format!("/exercise/workouts/{workout_id}/items"),
            json!({"items": [{"position": 0, "custom_name": "Nuevo", "sets": 2, "reps": 8}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{replaced}");
    assert_eq!(replaced["items"].as_array().unwrap().len(), 1);
    let _ = added_id;

    // Status endpoint never allows done/skipped transitions.
    let (status, err) = app
        .patch(
            &format!("/exercise/workouts/{workout_id}/status"),
            json!({"status": "done"}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    assert!(err["error"]["message"].as_str().unwrap().contains("complete"));
    let (status, err) = app
        .patch(
            &format!("/exercise/workouts/{workout_id}/status"),
            json!({"status": "skipped"}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    assert!(err["error"]["message"].as_str().unwrap().contains("/skip"));
    let (status, in_progress) = app
        .patch(
            &format!("/exercise/workouts/{workout_id}/status"),
            json!({"status": "in_progress"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{in_progress}");
    assert_eq!(in_progress["status"], "in_progress");
    let (status, planned) = app
        .patch(
            &format!("/exercise/workouts/{workout_id}/status"),
            json!({"status": "planned"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    assert_eq!(planned["status"], "planned");

    // Start a session then replacing the day is refused 409.
    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{session}");
    let (status, err) = app
        .post(
            "/exercise/workouts",
            json!({"date": day(0), "title": "Reemplazo", "replace": true}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");
    assert!(err["error"]["message"].as_str().unwrap().contains("sesión"));

    app.cleanup().await;
}

#[tokio::test]
async fn complete_is_explicit_quick_complete_idempotent_and_audited() {
    let Some(app) = setup().await else {
        eprintln!("SKIP complete_is_explicit_quick_complete_idempotent_and_audited: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Push-up", vec![], &["Chest"], &["Triceps"]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Hoy",
            "planned_minutes": 15,
            "estimated_minutes": 15,
            "items": [
                {"position": 0, "phase": "warmup", "custom_name": "Movilidad", "sets": 1, "duration_seconds": 60},
                {"position": 1, "phase": "main", "exercise_id": exercise_id, "sets": 2, "reps": 8}
            ]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    assert_eq!(workout["status"], "planned", "creation never auto-completes");

    let (status, done) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/complete"),
            json!({
                "rpe": 8,
                "energy": 3,
                "discomfort": "",
                "notes": "Bien",
                "completed_by": "agent_on_user_request"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    assert_eq!(done["status"], "done");
    assert_eq!(done["completed_by"], "agent_on_user_request");
    assert!(done["completed_at"].is_string());
    let completed_at = done["completed_at"].as_str().unwrap().to_string();

    let (status, sessions) = app.get("/exercise/sessions").await;
    assert_eq!(status, StatusCode::OK, "{sessions}");
    let sessions = sessions.as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0];
    assert_eq!(session["workout_id"], workout_id);
    assert_eq!(session["quick_complete"], true);
    assert_eq!(session["rpe"], 8);
    assert!(session["discomfort"].is_null());
    let logs = session["set_logs"].as_array().unwrap();
    assert_eq!(logs.len(), 3, "planned sets: 1 warmup + 2 main");
    assert!(logs.iter().any(|log| log["exercise_name"] == "Movilidad"));
    let push_logs: Vec<&Value> = logs
        .iter()
        .filter(|log| log["exercise_name"] == "Push-up")
        .collect();
    assert_eq!(push_logs.len(), 2);
    assert_eq!(push_logs[0]["primary_muscles"], json!(["chest"]));
    assert_eq!(push_logs[0]["secondary_muscles"], json!(["triceps"]));
    assert_eq!(push_logs[0]["exercise_id"], exercise_id);

    // Idempotent complete: unchanged completed_at, no duplicate session/logs.
    let (status, again) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/complete"),
            json!({"rpe": 1}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["completed_at"], completed_at);
    let (_, sessions_again) = app.get("/exercise/sessions").await;
    assert_eq!(sessions_again.as_array().unwrap().len(), 1);
    assert_eq!(
        sessions_again[0]["set_logs"].as_array().unwrap().len(),
        3
    );

    // Skip a done routine is a 409.
    let (status, err) = app
        .post(&format!("/exercise/workouts/{workout_id}/skip"), json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");

    // Invalid completed_by -> 422.
    let other = app
        .create_workout(json!({"date": day(1), "title": "Mañana"}))
        .await;
    let other_id = other["id"].as_str().unwrap().to_string();
    let (status, err) = app
        .post(
            &format!("/exercise/workouts/{other_id}/complete"),
            json!({"completed_by": "robot"}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let (status, _) = app
        .post(&format!("/exercise/workouts/{other_id}/complete"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);
    app.cleanup().await;
}

#[tokio::test]
async fn skip_counts_in_adherence_but_never_in_muscles_or_sessions() {
    let Some(app) = setup().await else {
        eprintln!("SKIP skip_counts_in_adherence_but_never_in_muscles_or_sessions: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Row", vec![], &["Back"], &[]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    // Past routine skipped: counts adherence, no session/logs, no muscles.
    let past = app
        .create_workout(json!({
            "date": day(-1),
            "title": "Ayer",
            "items": [{"exercise_id": exercise_id, "sets": 2, "reps": 10}]
        }))
        .await;
    let past_id = past["id"].as_str().unwrap().to_string();
    let (status, skipped) = app
        .post(&format!("/exercise/workouts/{past_id}/skip"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{skipped}");
    assert_eq!(skipped["status"], "skipped");
    assert!(skipped["completed_at"].is_null());
    assert!(skipped["completed_by"].is_null());
    let (_, sessions) = app.get("/exercise/sessions").await;
    assert!(sessions.as_array().unwrap().is_empty());

    // Today quick complete -> counts muscles and adherence.
    let today_w = app
        .create_workout(json!({
            "date": day(0),
            "title": "Hoy",
            "items": [{"exercise_id": exercise_id, "sets": 2, "reps": 10}]
        }))
        .await;
    let today_id = today_w["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .post(&format!("/exercise/workouts/{today_id}/complete"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);

    // Unconfirmed past stays planned and shows in context.
    let unconfirmed = app
        .create_workout(json!({
            "date": day(-2),
            "title": "Sin confirmar",
            "items": [{"exercise_id": exercise_id, "sets": 1, "reps": 5}]
        }))
        .await;
    assert_eq!(unconfirmed["status"], "planned");

    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["adherence"]["days_7"]["planned"], 3);
    assert_eq!(context["adherence"]["days_7"]["completed"], 1);
    assert_eq!(context["adherence"]["days_7"]["skipped"], 1);
    assert_eq!(context["adherence"]["days_7"]["percent"], 33);
    assert_eq!(context["adherence"]["current_streak_days"], 1);
    assert_eq!(context["adherence"]["best_streak_days"], 1);
    assert_eq!(context["muscle_status"]["back"]["volume_7d"], 2);
    assert_eq!(context["muscle_status"]["back"]["days_since_last"], 0);
    let unconfirmed_ids: Vec<String> = context["unconfirmed_past"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(unconfirmed_ids, vec![unconfirmed["id"].as_str().unwrap().to_string()]);
    let planned_ids: Vec<String> = context["planned_workouts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap().to_string())
        .collect();
    assert!(planned_ids.contains(&today_id));
    // user_notes shape from workout user_notes.
    let (status, _) = app
        .patch(
            &format!("/exercise/workouts/{today_id}"),
            json!({"user_notes": "Me sentí fuerte"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["user_notes"][0]["text"], "Me sentí fuerte");

    app.cleanup().await;
}

#[tokio::test]
async fn session_lifecycle_snapshot_immutability_history_and_corrections() {
    let Some(app) = setup().await else {
        eprintln!("SKIP session_lifecycle_snapshot_immutability_history_and_corrections: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Press", vec![], &["Chest"], &["Triceps"]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Press day",
            "planned_minutes": 20,
            "items": [{"position": 0, "phase": "main", "exercise_id": exercise_id, "sets": 2, "reps": 8, "target_weight": "10"}]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    let item_id = workout["items"][0]["id"].as_str().unwrap().to_string();

    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{session}");
    assert_eq!(session["workout_id"], workout_id);
    let session_id = session["id"].as_str().unwrap().to_string();
    let (_, workout_after_start) = app.get(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(workout_after_start["status"], "in_progress");
    assert_eq!(workout_after_start["active_session"]["id"], session_id);

    // Second session for same routine -> 409.
    let (status, err) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");

    // Log set twice for same set_number -> idempotent update, same log id.
    let (status, log1) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 1, "reps": 8, "weight": 10}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{log1}");
    let log1_id = log1["id"].as_str().unwrap().to_string();
    assert_eq!(log1["exercise_name"], "Press");
    assert_eq!(log1["primary_muscles"], json!(["chest"]));
    assert_eq!(log1["secondary_muscles"], json!(["triceps"]));
    let (status, log1b) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 1, "reps": 10, "weight": 12.5}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{log1b}");
    assert_eq!(log1b["id"], log1_id, "idempotent per item/set number");
    assert_eq!(log1b["reps"], 10);
    assert_eq!(log1b["weight"], "12.50");
    let (status, _) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 2, "reps": 8}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    // Invalid set body (no reps/duration) -> 422.
    let (status, _) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 3}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Change the catalog after logging: existing snapshot must not change.
    let (status, _) = app
        .patch(
            &format!("/exercise/catalog/{exercise_id}"),
            json!({
                "name": "Press Renombrado",
                "primary_muscles": ["shoulders"],
                "secondary_muscles": []
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, session_detail) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    let logs = session_detail["set_logs"].as_array().unwrap();
    assert_eq!(logs.len(), 2);
    for log in logs {
        assert_eq!(log["exercise_name"], "Press");
        assert_eq!(log["primary_muscles"], json!(["chest"]));
        assert_eq!(log["secondary_muscles"], json!(["triceps"]));
    }
    // PATCH session corrections keep snapshots and update mutable set fields.
    let (status, corrected) = app
        .patch(
            &format!("/exercise/sessions/{session_id}"),
            json!({
                "rpe": 8,
                "energy": 3,
                "discomfort": "leve",
                "notes": "corregido",
                "set_logs": [{"id": log1_id, "reps": 12, "weight": 15.5}]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{corrected}");
    assert_eq!(corrected["rpe"], 8);
    assert_eq!(corrected["energy"], 3);
    assert_eq!(corrected["discomfort"], "leve");
    let corrected_log = corrected["set_logs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|log| log["id"] == log1_id)
        .unwrap();
    assert_eq!(corrected_log["reps"], 12);
    assert_eq!(corrected_log["weight"], "15.50");
    assert_eq!(corrected_log["exercise_name"], "Press");
    assert_eq!(corrected_log["primary_muscles"], json!(["chest"]));

    // Finish session sets workout done and completed_by.
    let (status, finished) = app
        .post(
            &format!("/exercise/sessions/{session_id}/finish"),
            json!({
                "rpe": 7,
                "energy": 4,
                "notes": "listo",
                "completed_by": "agent_on_user_request"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{finished}");
    assert!(finished["ended_at"].is_string());
    assert_eq!(finished["quick_complete"], false);
    assert!(finished["duration_seconds"].is_number());
    assert_eq!(finished["set_logs"].as_array().unwrap().len(), 2);
    let (_, workout_done) = app.get(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(workout_done["status"], "done");
    assert_eq!(workout_done["completed_by"], "agent_on_user_request");
    assert!(workout_done["completed_at"].is_string());
    // Finish again rejected; log on finished rejected.
    let (status, _) = app
        .post(&format!("/exercise/sessions/{session_id}/finish"), json!({}))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 1, "reps": 5}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    // List sessions range filter includes it; detail matches.
    let (_, listed) = app
        .get(&format!("/exercise/sessions?from={}&to={}", day(-1), day(1)))
        .await;
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["id"], session_id);
    // Snapshot-based history filters include the finished session.
    let (status, by_exercise) = app
        .get(&format!("/exercise/history/by-exercise/{exercise_id}"))
        .await;
    assert_eq!(status, StatusCode::OK, "{by_exercise}");
    assert_eq!(by_exercise["count"], 1);
    assert_eq!(by_exercise["total_sets"], 2);
    assert_eq!(by_exercise["exercise_name"], "Press");
    assert_eq!(by_exercise["sessions"][0]["sets"][0]["exercise_name"], "Press");
    let (_, by_chest) = app.get("/exercise/history/by-muscle/chest").await;
    assert_eq!(by_chest["count"], 1);
    assert_eq!(by_chest["total_sets"], 2);
    let (_, by_shoulders) = app.get("/exercise/history/by-muscle/shoulders").await;
    assert_eq!(by_shoulders["count"], 0, "history uses snapshots, not live catalog");
    let (_, by_old_muscle) = app.get("/exercise/history/by-muscle/triceps").await;
    assert_eq!(by_old_muscle["count"], 1, "secondary muscle snapshot matches");
    // PATCH after finish still allowed for corrections.
    let (status, patched_after) = app
        .patch(
            &format!("/exercise/sessions/{session_id}"),
            json!({"notes": "nota final"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched_after}");
    assert_eq!(patched_after["notes"], "nota final");

    // Explicit session delete cascades logs; workout stays done.
    let (status, _) = app.delete(&format!("/exercise/sessions/{session_id}")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, sessions) = app.get("/exercise/sessions").await;
    assert!(sessions.as_array().unwrap().is_empty());
    app.cleanup().await;
}

#[tokio::test]
async fn finish_without_logs_snapshots_planned_sets_and_delete_workout_preserves_history() {
    let Some(app) = setup().await else {
        eprintln!("SKIP finish_without_logs_snapshots_planned_sets_and_delete_workout_preserves_history: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Squat", vec![], &["Quadriceps"], &["Glutes"]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Piernas",
            "items": [{"exercise_id": exercise_id, "sets": 2, "reps": 10, "target_weight": "20"}]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let session_id = session["id"].as_str().unwrap().to_string();

    // Delete routine with an active open session is refused.
    let (status, err) = app.delete(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");

    // Finish without logging any set -> quick_complete snapshot.
    let (status, finished) = app
        .post(&format!("/exercise/sessions/{session_id}/finish"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{finished}");
    assert_eq!(finished["quick_complete"], true);
    let logs = finished["set_logs"].as_array().unwrap();
    assert_eq!(logs.len(), 2);
    assert_eq!(logs[0]["exercise_name"], "Squat");
    assert_eq!(logs[0]["primary_muscles"], json!(["quadriceps"]));
    assert_eq!(logs[0]["secondary_muscles"], json!(["glutes"]));
    assert_eq!(logs[0]["reps"], 10);
    assert_eq!(logs[0]["weight"], "20.00");

    // Delete routine preserves finished session and history.
    let (status, _) = app.delete(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, session_after) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    assert_eq!(status, StatusCode::OK, "{session_after}");
    assert!(session_after["workout_id"].is_null());
    assert_eq!(session_after["set_logs"].as_array().unwrap().len(), 2);
    let (_, history) = app.get("/exercise/history/by-muscle/quadriceps").await;
    assert_eq!(history["count"], 1);
    assert_eq!(history["sessions"][0]["quick_complete"], true);
    let (status, _) = app.get(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    app.cleanup().await;
}

#[tokio::test]
async fn custom_deletion_backfills_item_name_and_preserves_set_log_snapshots() {
    let Some(app) = setup().await else {
        eprintln!("SKIP custom_deletion_backfills_item_name_and_preserves_set_log_snapshots: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Temporal", vec![], &["Core"], &[]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Core",
            "items": [{"position": 0, "phase": "main", "exercise_id": exercise_id, "sets": 1, "reps": 12}]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    let item_id = workout["items"][0]["id"].as_str().unwrap().to_string();
    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let session_id = session["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 1, "reps": 12}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = app
        .post(&format!("/exercise/sessions/{session_id}/finish"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = app.delete(&format!("/exercise/catalog/{exercise_id}")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, workout_after) = app.get(&format!("/exercise/workouts/{workout_id}")).await;
    assert_eq!(status, StatusCode::OK, "{workout_after}");
    let item = &workout_after["items"][0];
    assert!(item["exercise_id"].is_null());
    assert_eq!(item["custom_name"], "Temporal");
    assert_eq!(item["exercise_name"], "Temporal");
    let (_, session_after) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    let log = &session_after["set_logs"][0];
    assert_eq!(log["exercise_name"], "Temporal");
    assert_eq!(log["primary_muscles"], json!(["core"]));
    assert!(log["exercise_id"].is_null());
    let (_, by_muscle) = app.get("/exercise/history/by-muscle/core").await;
    assert_eq!(by_muscle["count"], 1);
    assert_eq!(by_muscle["total_sets"], 1);
    app.cleanup().await;
}

#[tokio::test]
async fn duplicate_templates_and_template_create() {
    let Some(app) = setup().await else {
        eprintln!("SKIP duplicate_templates_and_template_create: no DATABASE_URL");
        return;
    };
    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Base",
            "planned_minutes": 25,
            "estimated_minutes": 25,
            "items": [{"position": 0, "phase": "main", "custom_name": "Plancha", "sets": 3, "duration_seconds": 45}]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();

    let (status, duplicated) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/duplicate"),
            json!({"new_date": day(1)}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{duplicated}");
    assert_eq!(duplicated["date"], day(1));
    assert_eq!(duplicated["items"].as_array().unwrap().len(), 1);
    let dup_id = duplicated["id"].as_str().unwrap().to_string();
    let (status, err) = app
        .post(
            &format!("/exercise/workouts/{workout_id}/duplicate"),
            json!({"new_date": day(1)}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");

    let (status, template) = app
        .post(&format!("/exercise/workouts/{workout_id}/save-as-template"), json!({}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{template}");
    assert_eq!(template["is_template"], true);
    assert!(template["date"].is_null());
    assert_eq!(template["status"], "planned");
    let template_id = template["id"].as_str().unwrap().to_string();

    let (_, list) = app.get("/exercise/workouts").await;
    let list_ids: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap())
        .collect();
    assert!(!list_ids.contains(&template_id.as_str()));
    assert!(list_ids.contains(&workout_id.as_str()));
    let (_, templates) = app.get("/exercise/templates").await;
    assert_eq!(templates.as_array().unwrap().len(), 1);
    assert_eq!(templates[0]["id"], template_id);
    let (_, templated_list) = app.get("/exercise/workouts?template=true").await;
    assert_eq!(templated_list.as_array().unwrap().len(), 1);

    let (status, created) = app
        .post(
            &format!("/exercise/templates/{template_id}/create"),
            json!({"date": day(2)}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["date"], day(2));
    assert_eq!(created["source"], "template");
    assert_eq!(created["is_template"], false);
    assert_eq!(created["items"].as_array().unwrap().len(), 1);
    let (status, err) = app
        .post(
            &format!("/exercise/templates/{template_id}/create"),
            json!({"date": day(2)}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");
    // Creating from a non-template id -> 404.
    let (status, _) = app
        .post(
            &format!("/exercise/templates/{workout_id}/create"),
            json!({"date": day(3)}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // PATCH date to occupied day conflicts (exclude self).
    let (status, err) = app
        .patch(
            &format!("/exercise/workouts/{dup_id}"),
            json!({"date": day(0)}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{err}");
    let (status, patched) = app
        .patch(
            &format!("/exercise/workouts/{dup_id}"),
            json!({"title": "Renombrada", "focus": null, "coach_notes": "Nota"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["title"], "Renombrada");
    app.cleanup().await;
}

#[tokio::test]
async fn stats_and_context_use_the_same_metrics_service() {
    let Some(app) = setup().await else {
        eprintln!("SKIP stats_and_context_use_the_same_metrics_service: no DATABASE_URL");
        return;
    };
    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({
                "level": "beginner",
                "limitations": "Ninguna",
                "equipment": [],
                "height_cm": 175,
                "birth_date": "1990-05-10",
                "sex_for_formula": "male",
                "activity_level": "moderate"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = app
        .put("/exercise/measurements", json!({"weight_kg": 70}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let chest = app
        .create_exercise(exercise_payload("Push", vec![], &["Chest"], &["Triceps"]))
        .await;
    let chest_id = chest["id"].as_str().unwrap().to_string();
    let back = app
        .create_exercise(exercise_payload("Pull", vec![], &["Back"], &["Biceps"]))
        .await;
    let back_id = back["id"].as_str().unwrap().to_string();
    // Set force values on custom exercises for balance.
    app.patch(&format!("/exercise/catalog/{chest_id}"), json!({"force": "push"}))
        .await;
    app.patch(&format!("/exercise/catalog/{back_id}"), json!({"force": "pull"}))
        .await;

    let w_today = app
        .create_workout(json!({
            "date": day(0),
            "title": "Hoy",
            "planned_minutes": 20,
            "estimated_minutes": 20,
            "items": [{"exercise_id": chest_id, "sets": 2, "reps": 10, "target_weight": "10"}]
        }))
        .await;
    let w_yesterday = app
        .create_workout(json!({
            "date": day(-1),
            "title": "Ayer",
            "planned_minutes": 15,
            "estimated_minutes": 15,
            "items": [{"exercise_id": back_id, "sets": 1, "reps": 5}]
        }))
        .await;
    let _w_planned = app
        .create_workout(json!({
            "date": day(-2),
            "title": "Pendiente",
            "items": [{"exercise_id": chest_id, "sets": 1, "reps": 8}]
        }))
        .await;
    let today_id = w_today["id"].as_str().unwrap().to_string();
    let yesterday_id = w_yesterday["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .post(
            &format!("/exercise/workouts/{today_id}/complete"),
            json!({"rpe": 8, "energy": 3}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = app
        .post(
            &format!("/exercise/workouts/{yesterday_id}/complete"),
            json!({"rpe": 6, "energy": 4}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, stats) = app.get("/exercise/stats?range=7d").await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    assert_eq!(stats["range"]["days"], 7);
    assert_eq!(stats["adherence"]["days_7"]["planned"], 3);
    assert_eq!(stats["adherence"]["days_7"]["completed"], 2);
    assert_eq!(stats["adherence"]["days_7"]["percent"], 67);
    assert_eq!(stats["volume"]["total_sets_7d"], 3);
    assert_eq!(stats["volume"]["muscle_volume_7d"]["chest"]["sets"], 2);
    assert_eq!(stats["volume"]["muscle_volume_7d"]["back"]["sets"], 1);
    assert_eq!(stats["variety"]["distinct_exercises_14d"], 2);
    assert_eq!(stats["variety"]["distinct_exercises_30d"], 2);
    assert_eq!(stats["effort"]["avg_rpe_7d"], 7.0);
    assert_eq!(stats["effort"]["avg_energy_7d"], 3.5);
    assert_eq!(stats["balance"]["by_force"]["push"]["sets"], 2);
    assert_eq!(stats["balance"]["by_force"]["pull"]["sets"], 1);
    assert_eq!(stats["balance"]["by_muscle_group"]["chest"]["sets"], 2);
    assert_eq!(stats["progression"].as_array().unwrap().len(), 2);
    assert!(stats["hints"].is_array());

    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(
        context["adherence"], stats["adherence"],
        "context and stats share the exact adherence numbers"
    );
    assert_eq!(
        context["muscle_status"]["chest"]["volume_7d"],
        stats["volume"]["muscle_volume_7d"]["chest"]["sets"]
    );
    assert_eq!(
        context["last_done_by_exercise"], stats["last_done_by_exercise"],
        "last_done_by_exercise comes from the same shared helper"
    );
    assert_eq!(context["profile_complete"], true);
    app.cleanup().await;
}

#[tokio::test]
async fn unauthenticated_exercise_route_is_401() {
    let Some(app) = setup().await else {
        eprintln!("SKIP unauthenticated_exercise_route_is_401: no DATABASE_URL");
        return;
    };
    let response = app
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/exercise/context")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    app.cleanup().await;
}

#[tokio::test]
async fn body_profile_measurements_crud_and_privacy() {
    let Some(app) = setup().await else {
        eprintln!("SKIP body_profile_measurements_crud_and_privacy: no DATABASE_URL");
        return;
    };
    let today = day(0);
    let past = day(-30);

    // Extended profile fields persist; profile_complete still needs a weight measurement.
    let (status, profile) = app
        .put(
            "/exercise/profile",
            json!({
                "level": "beginner",
                "limitations": "Ninguna",
                "equipment": [],
                "height_cm": 175.5,
                "birth_date": "1990-05-10",
                "sex_for_formula": "female",
                "activity_level": "light",
                "target_weight_kg": "65.5",
                "bmr_override_kcal": null
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{profile}");
    assert_eq!(profile["height_cm"], 175.5);
    assert_eq!(profile["birth_date"], "1990-05-10");
    assert_eq!(profile["sex_for_formula"], "female");
    assert_eq!(profile["activity_level"], "light");
    assert_eq!(profile["target_weight_kg"], 65.5);
    assert!(profile["bmr_override_kcal"].is_null());
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], false);

    // Range/enum/date validation.
    for bad in [
        json!({"height_cm": 20}),
        json!({"height_cm": 300}),
        json!({"height_cm": "abc"}),
        json!({"birth_date": "not-a-date"}),
        json!({"birth_date": day(1)}),
        json!({"birth_date": "1899-12-31"}),
        json!({"sex_for_formula": "other"}),
        json!({"activity_level": "extreme"}),
        json!({"target_weight_kg": 5}),
        json!({"target_weight_kg": 600}),
        json!({"bmr_override_kcal": 100}),
        json!({"bmr_override_kcal": 20_000}),
    ] {
        let (status, err) = app.put("/exercise/profile", bad).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    }
    // Failed PUTs never mutated the stored profile.
    let (_, stored) = app.get("/exercise/profile").await;
    assert_eq!(stored["height_cm"], 175.5);
    assert_eq!(stored["activity_level"], "light");

    // PUT measurement defaults to today Bogotá and stores all optional fields.
    let (status, measurement) = app
        .put(
            "/exercise/measurements",
            json!({
                "weight_kg": 68.4,
                "body_fat_pct": 23.5,
                "waist_cm": 78,
                "notes": "  Ayunas  ",
                "source": "agent"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{measurement}");
    assert_eq!(measurement["date"], today);
    assert_eq!(measurement["weight_kg"], 68.4);
    assert_eq!(measurement["body_fat_pct"], 23.5);
    assert_eq!(measurement["waist_cm"], 78.0);
    assert_eq!(measurement["notes"], "Ayunas");
    assert_eq!(measurement["source"], "agent");

    // Upsert by (user, date): PUT replaces optional fields and source defaults manual.
    let (status, upserted) = app
        .put(
            "/exercise/measurements",
            json!({"date": today, "weight_kg": 67.9}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{upserted}");
    assert_eq!(upserted["weight_kg"], 67.9);
    assert!(upserted["body_fat_pct"].is_null());
    assert!(upserted["waist_cm"].is_null());
    assert!(upserted["notes"].is_null());
    assert_eq!(upserted["source"], "manual");
    let (_, list) = app.get("/exercise/measurements").await;
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Second date, then range filtering (ascending) and inclusive bounds.
    let (status, _) = app
        .put(
            "/exercise/measurements",
            json!({"date": past, "weight_kg": 70, "waist_cm": 80, "source": "agent"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, ranged) = app
        .get(&format!("/exercise/measurements?from={past}&to={today}"))
        .await;
    assert_eq!(status, StatusCode::OK, "{ranged}");
    let ranged = ranged.as_array().unwrap();
    assert_eq!(ranged.len(), 2);
    assert_eq!(ranged[0]["date"], past);
    assert_eq!(ranged[1]["date"], today);
    let (status, _) = app
        .get(&format!("/exercise/measurements?from={today}&to={past}"))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Measurement validation: future dates, implausible values, bad source/date.
    for bad in [
        json!({"date": day(1), "weight_kg": 70}),
        json!({"date": "2026-13-40", "weight_kg": 70}),
        json!({"weight_kg": 5}),
        json!({"weight_kg": 600}),
        json!({"weight_kg": "abc"}),
        json!({"weight_kg": 70, "body_fat_pct": 0}),
        json!({"weight_kg": 70, "body_fat_pct": 95}),
        json!({"weight_kg": 70, "waist_cm": 10}),
        json!({"weight_kg": 70, "source": "scale"}),
    ] {
        let (status, err) = app.put("/exercise/measurements", bad).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    }

    // Partial PATCH: update weight/notes/source, clear body_fat_pct, keep waist.
    let (status, patched) = app
        .patch(
            &format!("/exercise/measurements/{past}"),
            json!({
                "weight_kg": 69.5,
                "body_fat_pct": null,
                "notes": "Ajustado",
                "source": "import"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["weight_kg"], 69.5);
    assert!(patched["body_fat_pct"].is_null());
    assert_eq!(patched["waist_cm"], 80.0);
    assert_eq!(patched["notes"], "Ajustado");
    assert_eq!(patched["source"], "import");
    let (status, err) = app
        .patch(&format!("/exercise/measurements/{past}"), json!({}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let (status, err) = app
        .patch(
            &format!("/exercise/measurements/{past}"),
            json!({"weight_kg": null}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let (status, _) = app
        .patch("/exercise/measurements/2020-01-01", json!({"weight_kg": 70}))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // DELETE removes only that date; a repeat is 404.
    let (status, _) = app.delete(&format!("/exercise/measurements/{past}")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = app.delete(&format!("/exercise/measurements/{past}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, list) = app.get("/exercise/measurements").await;
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Completeness: weight present -> true; then BMR override substitutes for sex.
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], true);
    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({
                "level": "beginner",
                "limitations": "Ninguna",
                "height_cm": 175,
                "birth_date": "1990-05-10",
                "sex_for_formula": null,
                "activity_level": "moderate",
                "bmr_override_kcal": 1650
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], true);
    assert_eq!(context["body"]["bmr_kcal"], 1650);
    assert_eq!(context["body"]["bmr_source"], "manual");
    assert_eq!(context["body"]["bmr_label"], "manual");

    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({
                "level": "beginner",
                "limitations": "Ninguna",
                "height_cm": 175,
                "birth_date": "1990-05-10",
                "sex_for_formula": null,
                "activity_level": "moderate",
                "bmr_override_kcal": null
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, context) = app.get("/exercise/context").await;
    assert_eq!(context["profile_complete"], false);

    // Privacy: another user cannot list, patch or delete these measurements.
    let other = setup().await.expect("second test app");
    let (_, other_list) = other.get("/exercise/measurements").await;
    assert!(other_list.as_array().unwrap().is_empty());
    let (_, other_body) = other.get("/exercise/body").await;
    assert!(other_body["current_weight"].is_null());
    let (status, _) = other
        .patch(
            &format!("/exercise/measurements/{today}"),
            json!({"weight_kg": 99}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = other.delete(&format!("/exercise/measurements/{today}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, app_list) = app.get("/exercise/measurements").await;
    assert_eq!(app_list.as_array().unwrap().len(), 1, "foreign writes changed nothing");

    other.cleanup().await;
    app.cleanup().await;
}

#[tokio::test]
async fn body_endpoint_calculations_trend_context_and_missing_fields() {
    let Some(app) = setup().await else {
        eprintln!("SKIP body_endpoint_calculations_trend_context_and_missing_fields: no DATABASE_URL");
        return;
    };
    let today = today_bogota();
    let today_str = day(0);
    let birth = chrono::NaiveDate::from_ymd_opt(1990, 5, 10).unwrap();
    let age = crate::exercise::body::age_years(birth, today);

    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({
                "level": "beginner",
                "limitations": "Ninguna",
                "height_cm": 180,
                "birth_date": "1990-05-10",
                "sex_for_formula": "male",
                "activity_level": "moderate",
                "target_weight_kg": 72
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    for (date, weight, body_fat) in [
        (day(-40), 80.0, Some(25.0)),
        (day(-10), 78.0, Some(24.0)),
        (today_str.clone(), 76.5, None),
    ] {
        let mut payload = json!({"date": date, "weight_kg": weight, "source": "manual"});
        if let Some(body_fat) = body_fat {
            payload["body_fat_pct"] = json!(body_fat);
        }
        let (status, saved) = app.put("/exercise/measurements", payload).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
    }

    let (status, body) = app.get("/exercise/body?range=30d").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["range"]["days"], 30);
    assert_eq!(body["range"]["from"], day(-29));
    assert_eq!(body["range"]["to"], today_str);
    assert_eq!(body["height_cm"], 180.0);
    assert_eq!(body["height"], 180.0);
    assert_eq!(body["age"], age);
    assert_eq!(body["current_weight"], 76.5);
    assert_eq!(body["bmi"], 23.6); // 76.5 / 1.8^2 = 23.61 -> 23.6
    assert_eq!(body["bmi_category"], "normal");
    assert!(body["bmi_note"].is_null());
    let expected_bmr = (10.0 * 76.5 + 6.25 * 180.0 - 5.0 * age as f64 + 5.0).round() as i64;
    let expected_tdee = (expected_bmr as f64 * 1.55).round() as i64;
    assert_eq!(body["bmr_kcal"], expected_bmr);
    assert_eq!(body["bmr_source"], "estimation");
    assert_eq!(body["bmr_label"], "estimación");
    assert_eq!(body["tdee_kcal"], expected_tdee);
    assert_eq!(body["tdee_label"], "estimación");
    assert_eq!(body["activity_factor"], 1.55);
    assert_eq!(body["target_weight"], 72.0);
    assert_eq!(body["distance_to_target"], -4.5);
    // Trend windows: latest vs latest measurement at/before latest - N days.
    assert_eq!(body["trend"]["change_7d"], -1.5);
    assert_eq!(body["trend"]["change_30d"], -3.5);
    assert!(body["trend"]["change_90d"].is_null());
    assert_eq!(body["trend"]["target_weight"], 72.0);
    assert_eq!(body["trend"]["distance_to_target"], -4.5);
    assert_eq!(body["trend"]["latest_date"], today_str);
    assert_eq!(body["trend"]["days_since_last"], 0);
    let moving = body["trend"]["moving_average_7d"].as_array().unwrap();
    assert!(!moving.is_empty());
    assert_eq!(moving.last().unwrap()["weight"], 76.5);
    assert_eq!(body["missing_fields"], json!([]));
    assert_eq!(body["hints"], json!([]));
    assert_eq!(body["profile_complete"], true);

    // History inside the requested 30-day window excludes the -40d measurement.
    let history = body["measurements"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["date"], day(-10));
    assert_eq!(history[0]["weight"], 78.0);
    assert_eq!(history[0]["body_fat"], 24.0);
    assert_eq!(history[0]["source"], "manual");
    assert_eq!(history[1]["date"], today_str);
    assert_eq!(history[1]["weight"], 76.5);

    let (status, body7) = app.get("/exercise/body?range=7d").await;
    assert_eq!(status, StatusCode::OK, "{body7}");
    assert_eq!(body7["measurements"].as_array().unwrap().len(), 1);
    for bad_range in ["0d", "366d", "30", "month"] {
        let (status, _) = app
            .get(&format!("/exercise/body?range={bad_range}"))
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "range {bad_range}");
    }

    // Context/stats expose the same shared body summary.
    let (status, context) = app.get("/exercise/context").await;
    assert_eq!(status, StatusCode::OK, "{context}");
    let (status, stats) = app.get("/exercise/stats?range=30d").await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    for key in [
        "current_weight",
        "bmi",
        "bmi_category",
        "bmr_kcal",
        "bmr_source",
        "tdee_kcal",
        "distance_to_target",
        "trend",
        "missing_fields",
        "hints",
    ] {
        assert_eq!(context["body"][key], body[key], "context body.{key}");
        assert_eq!(stats["body"][key], body[key], "stats body.{key}");
    }

    // Minor (or missing birth date): BMI without category + consultation note.
    let (status, _) = app
        .put(
            "/exercise/profile",
            json!({
                "height_cm": 180,
                "birth_date": day(-4000),
                "sex_for_formula": "male",
                "activity_level": "moderate"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, minor) = app.get("/exercise/body").await;
    assert_eq!(status, StatusCode::OK, "{minor}");
    assert!(minor["age"].as_i64().unwrap() < 18);
    assert!(minor["bmi"].is_number());
    assert!(minor["bmi_category"].is_null());
    let note = minor["bmi_note"].as_str().expect("minor note");
    assert!(note.contains("menores") && note.contains("profesional"));
    assert_eq!(minor["range"]["days"], 90, "default range is 90d");

    // Override wins with missing sex, then a missing activity level nulls TDEE.
    let other = setup().await.expect("second test app");
    let (status, _) = other
        .put(
            "/exercise/profile",
            json!({
                "height_cm": 180,
                "birth_date": "1992-01-01",
                "sex_for_formula": null,
                "activity_level": "high",
                "bmr_override_kcal": 1800
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = other
        .put("/exercise/measurements", json!({"weight_kg": 76.5}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, manual) = other.get("/exercise/body").await;
    assert_eq!(status, StatusCode::OK, "{manual}");
    assert_eq!(manual["bmr_kcal"], 1800);
    assert_eq!(manual["bmr_source"], "manual");
    assert_eq!(manual["bmr_label"], "manual");
    assert_eq!(manual["tdee_kcal"], 3105); // 1800 * 1.725
    assert_eq!(manual["missing_fields"], json!([]));
    assert_eq!(manual["profile_complete"], true);

    let (status, _) = other
        .put(
            "/exercise/profile",
            json!({
                "height_cm": 180,
                "birth_date": "1992-01-01",
                "sex_for_formula": null,
                "activity_level": null,
                "bmr_override_kcal": 1800
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, missing_tdee) = other.get("/exercise/body").await;
    assert_eq!(status, StatusCode::OK, "{missing_tdee}");
    assert_eq!(missing_tdee["bmr_kcal"], 1800);
    assert!(missing_tdee["tdee_kcal"].is_null());
    assert!(missing_tdee["missing_fields"]
        .as_array()
        .unwrap()
        .iter()
        .any(|field| field == "activity_level"));

    // Stale weight (>14 days) triggers the reminder hint.
    let today_measure_date = other
        .put("/exercise/measurements", json!({"date": day(-15), "weight_kg": 76.5}))
        .await;
    assert_eq!(today_measure_date.0, StatusCode::OK);
    // Delete today's measurement so the latest one is 15 days old.
    let (status, _) = other
        .delete(&format!("/exercise/measurements/{}", day(0)))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, stale) = other.get("/exercise/body").await;
    assert_eq!(status, StatusCode::OK, "{stale}");
    assert_eq!(stale["trend"]["days_since_last"], 15);
    assert!(stale["hints"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hint| hint.as_str().unwrap().contains("15 días sin registrar")));

    other.cleanup().await;
    app.cleanup().await;
}

#[tokio::test]
async fn media_catalog_api_visibility_isolation_and_validation() {
    let Some(app) = setup().await else {
        eprintln!("SKIP media_catalog_api_visibility_isolation_and_validation: no DATABASE_URL");
        return;
    };
    let exercise = app
        .create_exercise(exercise_payload("Media Move", vec![], &["Chest"], &[]))
        .await;
    let exercise_id = exercise["id"].as_str().unwrap().to_string();

    // Add media: YouTube normalized, types inferred, positions array order,
    // match_confidence always manual; source defaults manual unless provided.
    let (status, media) = app
        .put(
            &format!("/exercise/catalog/{exercise_id}/media"),
            json!({
                "media": [
                    {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5"},
                    {
                        "url": "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg",
                        "source": "free-exercise-db",
                        "license": "Unlicense",
                        "attribution_text": "free-exercise-db"
                    },
                    {"url": "https://cdn.jsdelivr.net/gh/a/b@main/x.gif"},
                    {
                        "url": "https://upload.wikimedia.org/wikipedia/commons/x/demo.mp4",
                        "license": "CC BY-SA 4.0",
                        "attribution_text": "Autor"
                    }
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{media}");
    let media = media.as_array().unwrap();
    assert_eq!(media.len(), 4);
    assert_eq!(media[0]["type"], "youtube");
    assert_eq!(
        media[0]["url"],
        "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"
    );
    assert_eq!(media[0]["position"], 0);
    assert_eq!(media[0]["source"], "manual");
    assert_eq!(media[0]["match_confidence"], "manual");
    assert!(media[0]["license"].is_null());
    assert_eq!(media[1]["type"], "image");
    assert_eq!(media[1]["position"], 1);
    assert_eq!(media[1]["source"], "free-exercise-db");
    assert_eq!(media[1]["license"], "Unlicense");
    assert_eq!(media[1]["attribution_text"], "free-exercise-db");
    assert_eq!(media[2]["type"], "gif");
    assert_eq!(media[3]["type"], "video");
    assert_eq!(media[3]["license"], "CC BY-SA 4.0");
    for row in media {
        assert_eq!(row["exercise_id"], exercise_id);
        assert_eq!(row["match_confidence"], "manual");
        assert!(row["id"].is_string());
    }

    // Catalog list/detail expose media[] and keep images[] for compatibility.
    let (status, fetched) = app.get(&format!("/exercise/catalog/{exercise_id}")).await;
    assert_eq!(status, StatusCode::OK, "{fetched}");
    assert_eq!(fetched["media"].as_array().unwrap().len(), 4);
    assert!(fetched["images"].is_array());
    let (status, listed) = app.get("/exercise/catalog?q=media%20move").await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let listed_row = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == exercise_id)
        .expect("custom exercise listed");
    assert_eq!(listed_row["media"].as_array().unwrap().len(), 4);

    // Replacing own media drops prior manual rows; empty list clears them.
    let (status, replaced) = app
        .put(
            &format!("/exercise/catalog/{exercise_id}/media"),
            json!({"media": [{"url": "https://youtu.be/dQw4w9WgXcQ", "type": "youtube"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{replaced}");
    assert_eq!(replaced.as_array().unwrap().len(), 1);
    let (status, cleared) = app
        .put(
            &format!("/exercise/catalog/{exercise_id}/media"),
            json!({"media": []}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{cleared}");
    assert!(cleared.as_array().unwrap().is_empty());

    // URL/type validation rejects insecure schemes, disallowed hosts and tricks.
    for bad_media in [
        json!([{"url": "http://cdn.jsdelivr.net/a.jpg"}]),
        json!([{"url": "javascript:alert(1)"}]),
        json!([{"url": "data:image/png;base64,AAAA"}]),
        json!([{"url": "file:///etc/passwd"}]),
        json!([{"url": "https://example.com/a.jpg"}]),
        json!([{"url": "https://evil.youtube.com/watch?v=dQw4w9WgXcQ"}]),
        json!([{"url": "https://cdn.jsdelivr.net.evil.com/a.jpg"}]),
        json!([{"url": "https://raw.githubusercontent.com@evil.com/a.jpg"}]),
        json!([{"url": "https://youtu.be/short"}]),
        json!([{"url": "https://cdn.jsdelivr.net/no-extension"}]),
        json!([{"url": "https://cdn.jsdelivr.net/a.jpg", "type": "youtube"}]),
        json!([{"url": "https://youtu.be/dQw4w9WgXcQ", "type": "image"}]),
        json!([{"url": "https://cdn.jsdelivr.net/a.jpg"}, {"url": "https://cdn.jsdelivr.net/a.jpg"}]),
        json!([{"url": "https://cdn.jsdelivr.net/a.jpg", "type": "audio"}]),
    ] {
        let (status, err) = app
            .put(
                &format!("/exercise/catalog/{exercise_id}/media"),
                json!({"media": bad_media}),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    }
    let (status, _) = app
        .put(
            "/exercise/catalog/missing-exercise/media",
            json!({"media": []}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Global curated media visibility + per-user isolation on a global exercise.
    let dataset_id = format!("test_media_dataset_{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO exercise_catalog (id, name, equipment, primary_muscles, source, user_id) VALUES ($1,'Dataset Media','{}','{chest}','free-exercise-db',NULL)",
    )
    .bind(&dataset_id)
    .execute(&app.pool)
    .await
    .expect("seed dataset row");
    let global_media_id: Uuid = sqlx::query_scalar(
        "INSERT INTO exercise_media (exercise_id, user_id, type, url, position, source, license, attribution_text, match_confidence) VALUES ($1,NULL,'image','https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg',0,'free-exercise-db','Unlicense','free-exercise-db','exact') RETURNING id",
    )
    .bind(&dataset_id)
    .fetch_one(&app.pool)
    .await
    .expect("seed global media");
    let global_media_id = global_media_id.to_string();

    let other = setup().await.expect("second test app");
    for client in [&app, &other] {
        let (status, fetched) = client.get(&format!("/exercise/catalog/{dataset_id}")).await;
        assert_eq!(status, StatusCode::OK, "{fetched}");
        let rows = fetched["media"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], global_media_id);
        assert_eq!(rows[0]["match_confidence"], "exact");
        assert_eq!(rows[0]["source"], "free-exercise-db");
    }

    // App adds own manual media on the global exercise; curated row is preserved
    // and invisible changes do not leak to the other user.
    let (status, app_media) = app
        .put(
            &format!("/exercise/catalog/{dataset_id}/media"),
            json!({"media": [{"url": "https://youtu.be/dQw4w9WgXcQ"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{app_media}");
    let app_media = app_media.as_array().unwrap();
    assert_eq!(app_media.len(), 2);
    let app_media_id = app_media
        .iter()
        .find(|row| row["id"] != global_media_id)
        .expect("own media row")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, other_fetched) = other.get(&format!("/exercise/catalog/{dataset_id}")).await;
    assert_eq!(other_fetched["media"].as_array().unwrap().len(), 1);
    assert_eq!(other_fetched["media"][0]["id"], global_media_id);

    // Foreign user cannot delete someone else's manual media (404) or global (403).
    let (status, err) = other
        .delete(&format!(
            "/exercise/catalog/{dataset_id}/media/{app_media_id}"
        ))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{err}");
    let (status, err) = app
        .delete(&format!(
            "/exercise/catalog/{dataset_id}/media/{global_media_id}"
        ))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{err}");
    let (_, still_two) = app.get(&format!("/exercise/catalog/{dataset_id}")).await;
    assert_eq!(still_two["media"].as_array().unwrap().len(), 2);

    // Other user adds own manual row; app's empty PUT clears only app's row.
    let (status, other_media) = other
        .put(
            &format!("/exercise/catalog/{dataset_id}/media"),
            json!({"media": [{"url": "https://cdn.jsdelivr.net/gh/a/b@main/x.gif"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{other_media}");
    let other_media = other_media.as_array().unwrap();
    assert_eq!(other_media.len(), 2);
    let other_media_id = other_media
        .iter()
        .find(|row| row["id"] != global_media_id)
        .expect("other own media")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, app_after_clear) = app
        .put(
            &format!("/exercise/catalog/{dataset_id}/media"),
            json!({"media": []}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{app_after_clear}");
    assert_eq!(app_after_clear.as_array().unwrap().len(), 1);
    assert_eq!(app_after_clear[0]["id"], global_media_id);
    let (_, other_still) = other.get(&format!("/exercise/catalog/{dataset_id}")).await;
    assert_eq!(other_still["media"].as_array().unwrap().len(), 2);
    // App cannot delete other's row; other can delete its own.
    let (status, _) = app
        .delete(&format!(
            "/exercise/catalog/{dataset_id}/media/{other_media_id}"
        ))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = other
        .delete(&format!(
            "/exercise/catalog/{dataset_id}/media/{other_media_id}"
        ))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, other_one) = other.get(&format!("/exercise/catalog/{dataset_id}")).await;
    assert_eq!(other_one["media"].as_array().unwrap().len(), 1);
    assert_eq!(other_one["media"][0]["id"], global_media_id);

    // Foreign custom exercise is invisible: media GET/PUT/DELETE behave as 404.
    app.put(
        &format!("/exercise/catalog/{exercise_id}/media"),
        json!({"media": [{"url": "https://cdn.jsdelivr.net/a.jpg"}]}),
    )
    .await;
    let (status, _) = other.get(&format!("/exercise/catalog/{exercise_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = other
        .put(
            &format!("/exercise/catalog/{exercise_id}/media"),
            json!({"media": []}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, app_custom) = app.get(&format!("/exercise/catalog/{exercise_id}")).await;
    let app_custom_media_id = app_custom["media"][0]["id"].as_str().unwrap().to_string();
    let (status, _) = other
        .delete(&format!(
            "/exercise/catalog/{exercise_id}/media/{app_custom_media_id}"
        ))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, app_custom_still) = app.get(&format!("/exercise/catalog/{exercise_id}")).await;
    assert_eq!(app_custom_still["media"].as_array().unwrap().len(), 1);

    sqlx::query("DELETE FROM exercise_catalog WHERE id=$1")
        .bind(&dataset_id)
        .execute(&app.pool)
        .await
        .expect("cleanup dataset row");
    other.cleanup().await;
    app.cleanup().await;
}

#[tokio::test]
async fn context_has_media_and_session_weight_snapshot() {
    let Some(app) = setup().await else {
        eprintln!("SKIP context_has_media_and_session_weight_snapshot: no DATABASE_URL");
        return;
    };
    let with_media = app
        .create_exercise(exercise_payload("Press B", vec![], &["Chest"], &[]))
        .await;
    let media_exercise_id = with_media["id"].as_str().unwrap().to_string();
    let without_media = app
        .create_exercise(exercise_payload("Row A", vec![], &["Back"], &[]))
        .await;
    let plain_exercise_id = without_media["id"].as_str().unwrap().to_string();

    let workout = app
        .create_workout(json!({
            "date": day(0),
            "title": "Hoy",
            "items": [
                {"position": 0, "exercise_id": media_exercise_id, "sets": 1, "reps": 5},
                {"position": 1, "exercise_id": plain_exercise_id, "sets": 1, "reps": 5},
                {"position": 2, "custom_name": "Estiramiento", "sets": 1, "duration_seconds": 30}
            ]
        }))
        .await;
    let workout_id = workout["id"].as_str().unwrap().to_string();
    let item_id = workout["items"][0]["id"].as_str().unwrap().to_string();

    let (_, context) = app.get("/exercise/context").await;
    let planned = context["planned_workouts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == workout_id)
        .expect("planned workout in context");
    assert!(planned["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["has_media"] == false));

    let (status, _) = app
        .put(
            &format!("/exercise/catalog/{media_exercise_id}/media"),
            json!({"media": [{"url": "https://cdn.jsdelivr.net/gh/a/b@main/x.gif"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, context) = app.get("/exercise/context").await;
    let planned = context["planned_workouts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == workout_id)
        .expect("planned workout in context");
    let item_by_exercise = |id: &str| {
        planned["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["exercise_id"] == id)
            .expect("exercise item")
    };
    assert_eq!(item_by_exercise(&media_exercise_id)["has_media"], true);
    assert_eq!(item_by_exercise(&plain_exercise_id)["has_media"], false);
    let custom = planned["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["exercise_id"].is_null())
        .unwrap();
    assert_eq!(custom["has_media"], false);

    // Weight snapshot on session_finish path.
    let (status, _) = app
        .put("/exercise/measurements", json!({"weight_kg": 70.5}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, session) = app
        .post("/exercise/sessions", json!({"workout_id": workout_id}))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{session}");
    let session_id = session["id"].as_str().unwrap().to_string();
    let (status, _) = app
        .put(
            &format!("/exercise/sessions/{session_id}/sets"),
            json!({"workout_item_id": item_id, "set_number": 1, "reps": 5}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, finished) = app
        .post(&format!("/exercise/sessions/{session_id}/finish"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{finished}");
    assert_eq!(finished["weight_kg"], 70.5);
    let (_, detail) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    assert_eq!(detail["weight_kg"], 70.5);
    let (_, sessions) = app.get("/exercise/sessions").await;
    assert_eq!(sessions[0]["weight_kg"], 70.5);
    let (_, context) = app.get("/exercise/context").await;
    let context_session = context["recent_sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == session_id)
        .expect("session in context");
    assert_eq!(context_session["weight_kg"], 70.5);
    let (_, history) = app
        .get(&format!("/exercise/history/by-exercise/{media_exercise_id}"))
        .await;
    assert_eq!(history["sessions"][0]["weight_kg"], 70.5);
    let (_, muscle_history) = app.get("/exercise/history/by-muscle/chest").await;
    assert_eq!(muscle_history["sessions"][0]["weight_kg"], 70.5);

    // Later weight changes never rewrite the stored snapshot.
    let (status, _) = app
        .put("/exercise/measurements", json!({"weight_kg": 72}))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, detail_after) = app.get(&format!("/exercise/sessions/{session_id}")).await;
    assert_eq!(detail_after["weight_kg"], 70.5);

    // Quick-complete path snapshots the latest weight at completion time.
    let quick_workout = app
        .create_workout(json!({
            "date": day(1),
            "title": "Mañana",
            "items": [{"custom_name": "Movilidad", "sets": 1, "duration_seconds": 60}]
        }))
        .await;
    let quick_workout_id = quick_workout["id"].as_str().unwrap().to_string();
    let (status, completed) = app
        .post(
            &format!("/exercise/workouts/{quick_workout_id}/complete"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{completed}");
    assert_eq!(completed["status"], "done");
    let (_, sessions) = app.get("/exercise/sessions").await;
    let quick_session = sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["workout_id"] == quick_workout_id)
        .expect("quick session");
    assert_eq!(quick_session["quick_complete"], true);
    assert_eq!(quick_session["weight_kg"], 72.0);
    let (_, context) = app.get("/exercise/context").await;
    let quick_context_session = context["recent_sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["workout_id"] == quick_workout_id)
        .expect("quick session in context");
    assert_eq!(quick_context_session["weight_kg"], 72.0);

    // has_media visibility for another user on a global exercise: only global
    // or own media count, never another user's manual row.
    let dataset_id = format!("test_has_media_dataset_{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO exercise_catalog (id, name, equipment, primary_muscles, source, user_id) VALUES ($1,'Dataset Has Media','{}','{chest}','free-exercise-db',NULL)",
    )
    .bind(&dataset_id)
    .execute(&app.pool)
    .await
    .expect("seed dataset row");
    let (status, _) = app
        .put(
            &format!("/exercise/catalog/{dataset_id}/media"),
            json!({"media": [{"url": "https://cdn.jsdelivr.net/gh/a/b@main/x.gif"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let other = setup().await.expect("second test app");
    let other_workout = other
        .create_workout(json!({
            "date": day(0),
            "title": "Global",
            "items": [{"exercise_id": dataset_id, "sets": 1, "reps": 5}]
        }))
        .await;
    let other_workout_id = other_workout["id"].as_str().unwrap().to_string();
    let (_, other_context) = other.get("/exercise/context").await;
    let other_planned = other_context["planned_workouts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == other_workout_id)
        .expect("other planned workout");
    assert_eq!(other_planned["items"][0]["has_media"], false);
    // Completing without any measurement snapshots NULL (never invented).
    let (status, _) = other
        .post(
            &format!("/exercise/workouts/{other_workout_id}/complete"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, other_sessions) = other.get("/exercise/sessions").await;
    assert!(other_sessions[0]["weight_kg"].is_null());

    let (status, _) = other
        .put(
            &format!("/exercise/catalog/{dataset_id}/media"),
            json!({"media": [{"url": "https://cdn.jsdelivr.net/gh/a/b@main/x.gif"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, other_context) = other.get("/exercise/context").await;
    let other_planned = other_context["planned_workouts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == other_workout_id)
        .expect("other planned workout");
    assert_eq!(other_planned["items"][0]["has_media"], true);

    // Delete the other user first so its workout_items no longer reference the
    // shared dataset row (ON DELETE SET NULL would violate the item CHECK).
    other.cleanup().await;
    sqlx::query("DELETE FROM exercise_catalog WHERE id=$1")
        .bind(&dataset_id)
        .execute(&app.pool)
        .await
        .expect("cleanup dataset row");
    app.cleanup().await;
}
