mod api_rate_limit;
mod auth;
mod config;
mod csp;
mod db;
mod error;
mod exercise;
mod finance;
mod routes;
#[cfg(test)]
mod route_auth_guard_tests;
mod state;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    http::{HeaderName, HeaderValue, StatusCode},
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use serde_json::json;
use tower_http::{
    compression::{
        predicate::{DefaultPredicate, NotForContentType, Predicate},
        CompressionLayer,
    },
    request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer},
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
    timeout::TimeoutLayer,
    trace::TraceLayer,
};
use tracing_subscriber::{filter::LevelFilter, EnvFilter};

use config::Config;
use state::AppState;

/// JSON 404 for unknown `/api/*` suffixes (never the SPA shell).
async fn api_fallback_handler() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(json!({"error": {"code": "NOT_FOUND", "message": "Not found"}})),
    )
}

/// Production budget for a single `/api` request. Generous enough that an
/// Argon2id login is never cut off (DD4 / SEC-003).
const API_TIMEOUT: Duration = Duration::from_secs(15);
/// Hardening round 11 (security audit S5): request body cap for the `/api`
/// subtree (64 KiB). Protected routes extract JSON before their handlers run
/// `require_user_id`, so an unauthenticated client must not be able to force
/// the server to buffer/parse multi-MiB payloads before auth.
const API_BODY_LIMIT_BYTES: usize = 64 * 1024;
/// Hardening round 9 (S2b): `/api/login` only accepts a small credential body.
/// The largest valid login (email <=320, password <=1024 bytes) plus JSON
/// framing fits well under this, so an unauthenticated client cannot make the
/// server parse a large payload just to reject it after validation.
const LOGIN_BODY_LIMIT_BYTES: usize = 8 * 1024;

/// Hardening round 10 (S2): HSTS is emitted only on responses to HTTPS
/// requests, so a plain-HTTP LAN deployment keeps working while an
/// edge-terminated HTTPS deployment gets a one-year HSTS policy. The app
/// only sees TLS termination through `X-Forwarded-Proto: https`.
const HSTS_HEADER_VALUE: &str = "max-age=31536000; includeSubDomains";

/// Hardening round 10 (S2): app-owned Permissions-Policy. The app uses none of
/// these browser features; the policy denies them to the document and any
/// same-origin frame it might ever embed.
const PERMISSIONS_POLICY: &str = "accelerometer=(), camera=(), geolocation=(), gyroscope=(), interest-cohort=(), magnetometer=(), microphone=(), payment=(), usb=()";

/// Whether a request reached the app over HTTPS, directly or via the edge
/// proxy (`X-Forwarded-Proto`, first value, case-insensitive).
fn request_is_https(request: &axum::extract::Request) -> bool {
    let forwarded = request
        .headers()
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"));
    let scheme = request
        .uri()
        .scheme_str()
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https"));
    forwarded || scheme
}

/// Hardening round 10 (S2): add `Strict-Transport-Security` only when the
/// request was HTTPS. A plain-HTTP response must never carry HSTS (browsers
/// ignore it, and emitting it on a LAN HTTP deployment would be misleading).
async fn hsts_middleware(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let https = request_is_https(&request);
    let mut response = next.run(request).await;
    if https {
        response.headers_mut().insert(
            HeaderName::from_static("strict-transport-security"),
            HeaderValue::from_static(HSTS_HEADER_VALUE),
        );
    }
    response
}

/// Test-only slow handler used to prove the `/api` timeout (DD4).
#[cfg(test)]
async fn test_slow_handler() -> &'static str {
    tokio::time::sleep(Duration::from_secs(2)).await;
    "slow"
}

/// Test-only handler that finishes well under an injected budget.
#[cfg(test)]
async fn test_fast_handler() -> &'static str {
    tokio::time::sleep(Duration::from_millis(25)).await;
    "fast"
}

/// Test-only handler mounted at the OUTER level (like `/health`), used to
/// prove that exact routes there escape the nested `/api` timeout budget.
#[cfg(test)]
async fn test_outer_slow_handler() -> &'static str {
    tokio::time::sleep(Duration::from_millis(150)).await;
    "outer-slow"
}

/// Test-only authenticated READ used by the S7 cache-policy assertions.
///
/// It applies the real credential seam (`auth::middleware::extract_bearer`,
/// the same cookie/`Authorization` extraction every handler starts from) but
/// skips the database lookup, so the 200 path of an authenticated read is
/// observable in the DB-free harness. An anonymous request is refused with
/// 401, exactly like the real read handlers.
#[cfg(test)]
async fn test_authed_read_handler(headers: axum::http::HeaderMap) -> axum::response::Response {
    use axum::response::IntoResponse;
    if crate::auth::middleware::extract_bearer(&headers).is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "unauthorized"})),
        )
            .into_response();
    }
    (StatusCode::OK, Json(json!({"ok": true}))).into_response()
}

/// All API routes, mounted under `/api` by [`build_router`].
/// Slice S1 removed the `/transfers` routes (`routes::transfers` deleted);
/// transfers are now recorded as two manual balance edits.
/// Slice S2 removed the `/budgets` routes (`routes::budgets` deleted);
/// no budget endpoint, UI, LED or MCP tool remains.
/// Slice S3a removed the `/transactions` routes (`routes::transactions`
/// deleted, migration 0011 drops the table); `accounts.balance` is now
/// written by hand via `PATCH /api/accounts/{id}`.
fn api_routes() -> Router<AppState> {
    // Round 11 (F-13bb75f504): notes legitimately accept up to 1 MiB bodies
    // (`routes::notes::MAX_BODY_BYTES`). This route-level cap is applied only
    // to the note write methods; the `/api` subtree keeps its 64 KiB cap.
    let note_body_limit = axum::extract::DefaultBodyLimit::max(routes::notes::MAX_BODY_BYTES);
    let router = Router::new()
        .route(
            "/login",
            post(routes::login::login_handler)
                .layer(axum::extract::DefaultBodyLimit::max(LOGIN_BODY_LIMIT_BYTES))
                // Round 10 (S4): reject cross-origin browser login attempts
                // before the body extractor or handler runs. Mounted only on
                // `/login`; API clients without browser headers keep working.
                .layer(axum::middleware::from_fn(
                    auth::csrf::login_csrf_middleware,
                )),
        )
        // Round 10 (S8): second-factor login completion. Same 8 KiB body cap
        // and login CSRF gate as `/login`; authenticated by the single-use
        // challenge token in the JSON body, not by a session cookie.
        .route(
            "/login/mfa",
            post(routes::mfa::login_handler)
                .layer(axum::extract::DefaultBodyLimit::max(LOGIN_BODY_LIMIT_BYTES))
                .layer(axum::middleware::from_fn(
                    auth::csrf::login_csrf_middleware,
                )),
        )
        // Round 10 (S8): session-only MFA management endpoints.
        .route("/mfa/status", get(routes::mfa::status_handler))
        .route("/mfa/setup", post(routes::mfa::setup_handler))
        .route("/mfa/enable", post(routes::mfa::enable_handler))
        .route("/mfa/disable", post(routes::mfa::disable_handler))
        .route("/logout", post(routes::logout::logout_handler))
        .route("/me", get(routes::me::me_handler))
        .route(
            "/me/preferences",
            patch(routes::me::patch_preferences_handler),
        )
        .route(
            "/accounts",
            post(routes::accounts::create_account_handler)
                .get(routes::accounts::list_accounts_handler),
        )
        .route(
            "/accounts/{id}",
            get(routes::accounts::get_account_handler)
                .patch(routes::accounts::patch_account_handler)
                .delete(routes::accounts::delete_account_handler),
        )
        .route(
            "/categories",
            post(routes::categories::create_category_handler)
                .get(routes::categories::list_categories_handler),
        )
        .route(
            "/categories/{id}",
            delete(routes::categories::delete_category_handler),
        )
        // S-A (finance-simplify-movements): movements ledger + atomic
        // balance effect. One request runs one transaction; the frontend
        // never orchestrates a double write.
        .route(
            "/movements",
            post(routes::movements::create_movement_handler)
                .get(routes::movements::list_movements_handler),
        )
        // W2 (accounts-transfers-login-calendar): a transfer is ONE ledger
        // row between two owned accounts. The static `transfer` segment
        // takes priority over `{id}` in matchit, so both routes coexist.
        .route(
            "/movements/transfer",
            post(routes::movements::create_transfer_handler),
        )
        // S1 (T5): static summary route, registered BEFORE `{id}` exactly like
        // `/movements/transfer`; `{id}` would otherwise parse "summary" as a
        // UUID and answer 400.
        .route(
            "/movements/summary",
            get(routes::movements::movement_summary_handler),
        )
        .route(
            "/movements/{id}",
            get(routes::movements::get_movement_handler)
                .patch(routes::movements::patch_movement_handler)
                .delete(routes::movements::delete_movement_handler),
        )
        // S-G (finance-simplify-movements): `/savings-goals*` and `/debts*`
        // routes removed with their tables (gated migration 0013). No
        // savings/debts endpoint, UI, or MCP tool remains.
        .route(
            "/habits",
            post(routes::habits::create_habit_handler).get(routes::habits::list_habits_handler),
        )
        .route(
            "/habits/today",
            get(routes::habits::today_habits_handler),
        )
        .route(
            "/habits/logs",
            get(routes::habits::list_logs_range_handler),
        )
        .route(
            "/habits/{id}",
            get(routes::habits::get_habit_handler)
                .patch(routes::habits::patch_habit_handler)
                .delete(routes::habits::delete_habit_handler),
        )
        .route("/habits/{id}/logs", post(routes::habits::create_log_handler))
        .route(
            "/habits/{id}/logs/{date}",
            patch(routes::habits::patch_log_handler)
                .delete(routes::habits::delete_log_handler),
        )
        .route(
            "/habits/{id}/streak",
            get(routes::habits::get_streak_handler),
        )
        .route(
            "/goals",
            post(routes::goals::create_goal_handler).get(routes::goals::list_goals_handler),
        )
        .route(
            "/goals/{id}",
            get(routes::goals::get_goal_handler)
                .patch(routes::goals::patch_goal_handler)
                .delete(routes::goals::delete_goal_handler),
        )
        .route(
            "/tasks",
            post(routes::tasks::create_task_handler).get(routes::tasks::list_tasks_handler),
        )
        .route(
            "/tasks/{id}",
            get(routes::tasks::get_task_handler)
                .patch(routes::tasks::patch_task_handler)
                .delete(routes::tasks::delete_task_handler),
        )
        .route(
            "/events",
            post(routes::events::create_event_handler).get(routes::events::list_events_handler),
        )
        .route(
            "/events/{id}",
            get(routes::events::get_event_handler)
                .patch(routes::events::patch_event_handler)
                .delete(routes::events::delete_event_handler),
        )
        .route(
            "/notes",
            post(routes::notes::create_note_handler)
                .layer(note_body_limit)
                .get(routes::notes::list_notes_handler),
        )
        .route("/notes/search", get(routes::notes::search_notes_handler))
        .route(
            "/notes/{id}",
            get(routes::notes::get_note_handler)
                .merge(patch(routes::notes::patch_note_handler).layer(note_body_limit))
                .delete(routes::notes::delete_note_handler),
        )
        .route(
            "/subscriptions",
            post(routes::subscriptions::create_subscription_handler)
                .get(routes::subscriptions::list_subscriptions_handler),
        )
        .route(
            "/subscriptions/{id}",
            get(routes::subscriptions::get_subscription_handler)
                .patch(routes::subscriptions::patch_subscription_handler)
                .delete(routes::subscriptions::delete_subscription_handler),
        )
        // S-B (finance-simplify-movements): dedicated pay action. One
        // transaction inserts the audit movement, debits the account, stamps
        // `last_paid_on` and advances `next_billing_on`.
        .route(
            "/subscriptions/{id}/pay",
            post(routes::subscriptions::pay_subscription_handler),
        )
        .route(
            "/assets",
            post(routes::assets::create_asset_handler).get(routes::assets::list_assets_handler),
        )
        .route(
            "/assets/{id}",
            get(routes::assets::get_asset_handler)
                .patch(routes::assets::patch_asset_handler)
                .delete(routes::assets::delete_asset_handler),
        )
        .route(
            "/assets/{id}/valuations",
            post(routes::assets::create_valuation_handler),
        )
        .route("/net-worth", get(routes::assets::get_net_worth_handler))
        // F-13: `DELETE /tokens` is the revoke-all control and lives on the
        // collection path; `/tokens/{id}` below stays the single-token revoke.
        .route(
            "/tokens",
            post(routes::tokens::create_token_handler)
                .get(routes::tokens::list_tokens_handler)
                .delete(routes::tokens::revoke_all_tokens_handler),
        )
        .route("/tokens/{id}", delete(routes::tokens::delete_token_handler))
        // Exercise module (S1/S4/S5/S8/S13): service-backed routines,
        // sessions, catalog, history and the single shared metrics service.
        .route(
            "/exercise/context",
            get(routes::exercise::get_context_handler),
        )
        .route(
            "/exercise/profile",
            get(routes::exercise::get_profile_handler)
                .put(routes::exercise::put_profile_handler),
        )
        .route(
            "/exercise/catalog",
            get(routes::exercise::list_catalog_handler)
                .post(routes::exercise::create_catalog_handler),
        )
        .route(
            "/exercise/catalog/{id}",
            get(routes::exercise::get_catalog_handler)
                .patch(routes::exercise::patch_catalog_handler)
                .delete(routes::exercise::delete_catalog_handler),
        )
        .route(
            "/exercise/catalog/{id}/media",
            put(routes::exercise::put_catalog_media_handler),
        )
        .route(
            "/exercise/catalog/{id}/media/{media_id}",
            delete(routes::exercise::delete_catalog_media_handler),
        )
        .route(
            "/exercise/workouts",
            get(routes::exercise::list_workouts_handler)
                .post(routes::exercise::create_workout_handler),
        )
        .route(
            "/exercise/workouts/{id}",
            get(routes::exercise::get_workout_handler)
                .patch(routes::exercise::patch_workout_handler)
                .delete(routes::exercise::delete_workout_handler),
        )
        .route(
            "/exercise/workouts/{id}/items",
            put(routes::exercise::replace_items_handler)
                .post(routes::exercise::add_item_handler),
        )
        .route(
            "/exercise/workouts/{id}/items/reorder",
            post(routes::exercise::reorder_items_handler),
        )
        .route(
            "/exercise/workouts/{id}/items/{item_id}",
            patch(routes::exercise::patch_item_handler)
                .delete(routes::exercise::delete_item_handler),
        )
        .route(
            "/exercise/workouts/{id}/status",
            patch(routes::exercise::update_workout_status_handler),
        )
        .route(
            "/exercise/workouts/{id}/complete",
            post(routes::exercise::complete_workout_handler),
        )
        .route(
            "/exercise/workouts/{id}/skip",
            post(routes::exercise::skip_workout_handler),
        )
        .route(
            "/exercise/workouts/{id}/duplicate",
            post(routes::exercise::duplicate_workout_handler),
        )
        .route(
            "/exercise/workouts/{id}/save-as-template",
            post(routes::exercise::save_as_template_handler),
        )
        .route(
            "/exercise/templates",
            get(routes::exercise::list_templates_handler),
        )
        .route(
            "/exercise/templates/{id}/create",
            post(routes::exercise::create_from_template_handler),
        )
        .route(
            "/exercise/sessions",
            get(routes::exercise::list_sessions_handler)
                .post(routes::exercise::create_session_handler),
        )
        .route(
            "/exercise/sessions/{id}",
            get(routes::exercise::get_session_handler)
                .patch(routes::exercise::patch_session_handler)
                .delete(routes::exercise::delete_session_handler),
        )
        .route(
            "/exercise/sessions/{session_id}/sets",
            put(routes::exercise::log_set_handler),
        )
        .route(
            "/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}",
            delete(routes::exercise::unlog_set_handler),
        )
        .route(
            "/exercise/sessions/{session_id}/finish",
            post(routes::exercise::finish_session_handler),
        )
        .route(
            "/exercise/history/by-exercise/{exercise_id}",
            get(routes::exercise::history_by_exercise_handler),
        )
        .route(
            "/exercise/history/by-muscle/{muscle}",
            get(routes::exercise::history_by_muscle_handler),
        )
        .route("/exercise/stats", get(routes::exercise::get_stats_handler))
        .route("/exercise/body", get(routes::exercise::get_body_handler))
        .route(
            "/exercise/measurements",
            get(routes::exercise::list_measurements_handler)
                .put(routes::exercise::put_measurement_handler),
        )
        .route(
            "/exercise/measurements/{date}",
            patch(routes::exercise::patch_measurement_handler)
                .delete(routes::exercise::delete_measurement_handler),
        )
        // A5 (login hardening): session listing and revoke-all. Mounted next
        // to `/tokens`; both handlers are session-only (API tokens get 401).
        .route(
            "/sessions",
            get(routes::sessions::list_sessions_handler)
                .delete(routes::sessions::delete_sessions_handler),
        );
    // Test-only routes proving the `/api` timeout placement (DD4) and the
    // header layer's coverage of API error responses.
    #[cfg(test)]
    let router = router
        .route("/__test__/slow", get(test_slow_handler))
        .route("/__test__/fast", get(test_fast_handler))
        .route("/__test__/authed_read", get(test_authed_read_handler));
    router.fallback(api_fallback_handler)
}

/// SEC-006 / Endurecimiento S4 (D4): the Content-Security-Policy for the
/// exported SPA is assembled by [`csp::content_security_policy`].
///
/// `script-src 'unsafe-inline'` is gone: every inline `<script>` in the static
/// export has a fixed body (theme/FOUC guard, Turbopack registry, `__next_f`
/// pushes), so the startup scan of `STATIC_DIR` allow-lists each distinct body
/// by SHA-256 hash. Without a static dir, `script-src` is just `'self'`.
/// `style-src 'unsafe-inline'` is deliberately unchanged: React and recharts
/// write inline `style` attributes at runtime. `'unsafe-eval'` stays absent: no
/// shipped chunk calls `eval` or `new Function` (checked against the deployed
/// bundle). Scripts, fonts, connections and frames stay same-origin except for
/// the exact media hosts/media policy approved for the Exercise module
/// (`img-src`/`media-src` remote media hosts and the `www.youtube-nocookie.com`
/// embed frame), so a compromised third-party asset cannot pull in a remote
/// script, frame the app, rewrite the document base or post a form outwards.
/// Root router: health probes stay at `/`, the API nests under `/api`, and
/// static assets (the exported frontend) serve same-origin with an SPA
/// fallback to `index.html` so the client router owns non-API misses.
/// Assemble the serving router. `api_routes`, `api_timeout` and
/// `api_rate_limit` are parameters so tests can mount extra routes, inject a
/// short timeout (DD4) and a tiny rate-limit budget (S3): the production
/// signature stays [`build_router`]-shaped.
fn assemble(
    state: AppState,
    static_dir: Option<String>,
    api_routes: Router<AppState>,
    api_timeout: Duration,
    api_rate_limit: api_rate_limit::ApiRateLimiter,
) -> Router {
    // SEC-006 / S4 (D4): hash the inline scripts of the static export once.
    // The scan is error-tolerant: a missing or unreadable dir logs and yields
    // an empty list, so the app still starts with `script-src 'self'`.
    let script_hashes = static_dir
        .as_deref()
        .map(|dir| csp::script_hashes_from_dir(std::path::Path::new(dir)))
        .unwrap_or_default();
    if static_dir.is_some() {
        tracing::info!(
            hashes = script_hashes.len(),
            "csp: inline-script hashes collected from the static dir"
        );
    }
    let content_security_policy = csp::content_security_policy(&script_hashes);
    // Round 10 (S7): enforce read/write scopes for bearer API tokens on every
    // `/api` route. Innermost API layer: it runs after the rate-limit/CSRF/
    // body-limit layers and inside the request timeout budget, while cookie
    // sessions and unknown/session bearer tokens pass through to handlers.
    let api_routes = api_routes.layer(axum::middleware::from_fn_with_state(
        state.clone(),
        auth::middleware::api_token_scope_middleware,
    ));
    // Round 11 (F-13bb75f504): validate the presented session/API-token
    // credential before any handler extractor (`Json` included) can buffer
    // and parse the request body. This is a `route_layer`, not a `layer`, so
    // the unknown `/api/*` JSON 404 fallback stays reachable instead of
    // turning into 401. It sits inside the rate-limit, CSRF and timeout
    // layers (CSRF rejects a forged cookie request first, the rate limiter
    // bounds probing, the timeout covers the credential lookup) and before
    // the scope check and route-specific layers. `/api/login` and
    // `/api/login/mfa` skip the gate inside the middleware.
    let api_routes = api_routes.route_layer(axum::middleware::from_fn_with_state(
        state.clone(),
        auth::middleware::api_auth_gate_middleware,
    ));
    // SEC-003: the budget covers the whole `/api` subtree (including its JSON
    // 404 fallback) and nothing else: `/health`, `/ready` and `ServeDir` are
    // deliberately outside it, and the layer is never applied outermost.
    // `TimeoutLayer::with_status_code` is used instead of the deprecated
    // `TimeoutLayer::new`, which would answer 408 instead of the spec's 504.
    let api_routes = api_routes.layer(TimeoutLayer::with_status_code(
        StatusCode::GATEWAY_TIMEOUT,
        api_timeout,
    ));
    // Endurecimiento S5: make the request body cap explicit instead of relying
    // on axum's implicit 2 MiB default; round 11 (audit S5) lowers and pins it
    // to 64 KiB for the whole `/api` subtree. The auth gate above rejects
    // unauthenticated callers before extraction; authenticated requests over
    // this cap are answered 413 (`api_request_body_over_64_kib_is_413`). Note
    // routes override it locally for their 1 MiB note limit.
    let api_routes = api_routes.layer(axum::extract::DefaultBodyLimit::max(API_BODY_LIMIT_BYTES));
    // Endurecimiento S5 (D1): CSRF for cookie-authenticated unsafe methods.
    // Placement decision (documented in `auth::csrf`): one layer over the whole
    // `/api` subtree, innermost of the API layers so a forged request is
    // refused before the body limit, timeout or handler machinery, and never
    // outside the nest where `/health`, `/ready` and the static files live.
    let api_routes = api_routes.layer(axum::middleware::from_fn(
        auth::csrf::csrf_middleware,
    ));
    // Endurecimiento S3 (D5): the global per-IP budget for the whole `/api`
    // subtree — reads and the JSON 404 fallback included. Same placement rule
    // as the timeout above: inside the nest, so `/health`, `/ready` and the
    // static files never see it; and outermost of the three API layers, so a
    // refused request never enters the body-limit or timeout machinery.
    let api_routes = api_routes.layer(axum::middleware::from_fn_with_state(
        api_rate_limit,
        api_rate_limit::api_rate_limit_middleware,
    ));
    // Round 3 (S7): every `/api` response produced for a request that
    // presented a credential is `private, no-store` (plus `Vary: Cookie`).
    // Applied last, i.e. OUTERMOST of the API layers, so the errors the layers
    // above can generate (429, 504, 413) are stamped too; and still inside the
    // nest, so `/health`, `/ready` and the static export never see it. The
    // security-header layers below run further out but only override their own
    // header names, and compression appends `accept-encoding` to `Vary`
    // afterwards. See `routes::private_cache_control_middleware`.
    let api_routes = api_routes.layer(axum::middleware::from_fn(
        routes::private_cache_control_middleware,
    ));
    let api: Router<AppState> = Router::new()
        .route("/health", get(routes::health::health_handler))
        .route("/ready", get(routes::ready::ready_handler))
        .nest("/api", api_routes);
    // Exact outer route, outside the nested router that carries the 15 s
    // budget: it exists to prove SEC-003's budget is not applied out there.
    #[cfg(test)]
    let api = api.route("/api/__test__/outer_slow", get(test_outer_slow_handler));
    let api = api.with_state(state);

    let app = if let Some(dir) = static_dir {
        tracing::info!("serving static dir: {dir}");
        // The API router must be MERGED, not parked in a fallback chain:
        // `tower_http::ServeDir` answers 405 (allow: GET, HEAD) for POST/PUT/
        // DELETE/PATCH without ever consulting its own fallback, so wiring
        // the API under ServeDir's fallback silently breaks every mutating
        // endpoint when static serving is on. Merged routes win over the
        // fallback for /api/* (unknown /api/* suffixes still hit the JSON
        // 404 in `api_routes`), and ServeDir's own `fallback` serves
        // `index.html` (200) for the SPA router on non-API misses.
        let svc = ServeDir::new(&dir).fallback(ServeFile::new(format!("{dir}/index.html")));
        Router::new().merge(api).fallback_service(svc)
    } else {
        api
    };

    // SEC-006: app-owned security headers. `overriding` guarantees exactly
    // one copy of each header even if a handler ever sets one. The layer sits
    // on the outer assembled router, so API JSON, error responses (401/404),
    // the SPA fallback and `ServeDir` are all covered; the request-id/trace
    // layers stay outermost in `main`. `Permissions-Policy` is app-owned as of
    // round 10 (S2); HSTS is added conditionally by `hsts_middleware` below
    // only for HTTPS requests. The CSP below is the full policy instead of
    // the previous `frame-ancestors 'none'` placeholder.
    //
    // General hardening pass: the cross-origin isolation headers below are
    // app-owned. The app is same-origin end to end — the backend serves both
    // the exported frontend and the API, and every font is self-hosted — so
    // `same-origin` breaks nothing, while it denies another origin the ability
    // to embed or open our documents. `X-XSS-Protection: 0` disables the
    // retired legacy XSS auditors, whose filters introduced their own
    // vulnerabilities; the CSP is the real XSS defense.
    // `X-Permitted-Cross-Domain-Policies: none` closes the legacy Flash/PDF
    // crossdomain.xml channel.
    //
    // CORS is deliberately absent: the browser app is served same-origin by
    // this same server, so no `Access-Control-Allow-*` header is ever emitted
    // and cross-origin reads stay blocked by the browser.
    // `no_cors_headers_on_api_response` pins that, and the unused
    // `tower-http/cors` feature was dropped from the manifest.
    app.layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("x-permitted-cross-domain-policies"),
        HeaderValue::from_static("none"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("x-xss-protection"),
        HeaderValue::from_static("0"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(PERMISSIONS_POLICY),
    ))
    .layer(SetResponseHeaderLayer::overriding(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::try_from(content_security_policy.as_str())
            .expect("the assembled CSP is a valid header value"),
    ))
    // Round 10 (S2): HSTS only on HTTPS requests (direct TLS scheme or
    // `X-Forwarded-Proto: https` from the edge). It sits outside the header
    // overrides, so every response path gets it exactly when TLS is in use.
    .layer(axum::middleware::from_fn(hsts_middleware))
    // PERF: negotiate gzip/brotli from the client's `Accept-Encoding` for every
    // compressible response — the exported frontend's JS/CSS/HTML, the SPA
    // fallback and the API JSON — instead of shipping them raw. Measured on a
    // cold `/dashboard/` load before this layer existed: 729.7 KB transferred
    // (680.7 KB of it JavaScript, 64 requests) with **no** `content-encoding`,
    // i.e. the server ignored `Accept-Encoding: gzip, br` entirely. `tower-http`
    // skips formats that do not benefit (images, fonts, archives) via its
    // default predicate. It is applied outermost in `assemble`, after the
    // security headers, so a compressed body never loses a response header.
    // Media streams are already compressed (MP4/MP3) and must keep their
    // Content-Length so the browser can seek; gzipping a 50 MB video burns CPU
    // and drops the length. The default predicate only skips images/fonts.
    // Optimization pass (S3): path-based `Cache-Control` for the static
    // serving path. Inside the compression layer so the header is set before
    // the body is encoded, and it never touches `/api` or the probes.
    .layer(axum::middleware::from_fn(
        routes::static_cache_control_middleware,
    ))
    .layer(
        CompressionLayer::new().compress_when(
            DefaultPredicate::new()
                .and(NotForContentType::const_new("video/"))
                .and(NotForContentType::const_new("audio/"))
                // SSE frames must reach the browser as they arrive: buffering
                // them behind gzip would kill the live timer and accordion.
                .and(NotForContentType::const_new("text/event-stream")),
        ),
    )
}

/// Root router: health probes stay at `/`, the API nests under `/api`, and
/// static assets (the exported frontend) serve same-origin with an SPA
/// fallback to `index.html` so the client router owns non-API misses.
fn build_router(state: AppState, static_dir: Option<String>) -> Router {
    assemble(
        state,
        static_dir,
        api_routes(),
        API_TIMEOUT,
        api_rate_limit::ApiRateLimiter::from_env(),
    )
}

/// Minimum password length for `--create-user`, counted in characters (round
/// 3, S8). A one-shot provisioning CLI is the only place a password is chosen
/// by an operator rather than by the app, so the floor lives here.
pub const CREATE_USER_PASSWORD_MIN_CHARS: usize = 12;

/// The single rejection message for an unacceptable `--create-user` password.
///
/// Round 3 (S8) spec: blank/whitespace-only and too-short are rejected with
/// the same text, so one string describes the one rule. It replaces the old
/// `a password is required: …` message rather than adding a second one.
pub const CREATE_USER_PASSWORD_REQUIRED: &str = "a password of at least 12 characters is required: set PERSONAL_DASHBOARD_NEW_USER_PASSWORD or pipe it on stdin";

/// Enforce the `--create-user` password rule on an already line-ending-stripped
/// value: blank/whitespace-only is refused, and so is anything shorter than
/// [`CREATE_USER_PASSWORD_MIN_CHARS`] characters.
///
/// Measured exactly on the value that will be hashed: surrounding spaces are
/// neither trimmed away nor allowed to stand in for a password on their own,
/// and a multi-byte character counts as the one character it is.
fn validate_create_user_password(value: String) -> Result<String, &'static str> {
    if value.trim().is_empty() || value.chars().count() < CREATE_USER_PASSWORD_MIN_CHARS {
        return Err(CREATE_USER_PASSWORD_REQUIRED);
    }
    Ok(value)
}

/// Resolve the `--create-user` password without ever reading it from argv.
///
/// Environment first (unattended provisioning), then one line of stdin (the
/// interactive path), unchanged (F-07). A blank or missing value falls through
/// to the next source; a value that is present but unacceptable is a usage
/// error, never a silent fallback — so a too-short environment value cannot be
/// repaired by piping a good password on stdin.
fn resolve_create_user_password(
    env_value: Option<String>,
    stdin_value: Option<String>,
) -> Result<String, &'static str> {
    let from_env = env_value
        .map(|value| value.trim_end_matches(['\n', '\r']).to_string())
        // A whitespace-only value is not a password: it would silently become
        // "   ". Only the line ending is stripped from the value itself.
        .filter(|value| !value.trim().is_empty());
    if let Some(value) = from_env {
        return validate_create_user_password(value);
    }
    let from_stdin = stdin_value
        .map(|value| value.trim_end_matches(['\n', '\r']).to_string())
        .filter(|value| !value.trim().is_empty());
    from_stdin
        .ok_or(CREATE_USER_PASSWORD_REQUIRED)
        .and_then(validate_create_user_password)
}

/// Secure default when `RUST_LOG` is absent or blank: the historical ERROR
/// level for every other target, plus the `security` audit target at INFO, so
/// login/throttle/logout/session/token events are never silently dropped. An
/// operator-supplied `RUST_LOG` still wins unchanged.
const DEFAULT_LOG_FILTER: &str = "error,security=info";

/// Build the process log filter from an explicit `RUST_LOG` value.
///
/// Extracted from `main` so the production filter (not a copy of it) can be
/// exercised by tests without mutating the process environment or installing a
/// global subscriber.
///
/// `None` or a blank value selects the scoped [`DEFAULT_LOG_FILTER`]; a
/// non-blank value is parsed exactly as the operator wrote it (lossy, like
/// `EnvFilter::from_default_env`), including settings that hide `security`
/// events again.
fn log_filter_from(raw: Option<&str>) -> EnvFilter {
    let raw = raw.map(str::trim).filter(|value| !value.is_empty());
    EnvFilter::builder()
        .with_default_directive(LevelFilter::ERROR.into())
        .parse_lossy(raw.unwrap_or(DEFAULT_LOG_FILTER))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(log_filter_from(std::env::var("RUST_LOG").ok().as_deref()))
        .init();

    let config = Config::from_env().unwrap_or_else(|e| {
        eprintln!("config error: {e}");
        std::process::exit(1);
    });

    let pool = db::create_pool(&config.database_url).expect("failed to create pool");

    // One-shot CLI: --create-user <email> <display_name>
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 && args[1] == "--create-user" {
        // Audit F-07: a password in argv is visible to `ps`, the shell history
        // and the system logs. It now comes from the environment or stdin, and
        // the legacy four-argument form is rejected instead of accepted.
        if args.len() != 4 {
            eprintln!(
                "usage: --create-user <email> <display_name>  (password via PERSONAL_DASHBOARD_NEW_USER_PASSWORD or stdin)"
            );
            std::process::exit(2);
        }
        let email = args[2].clone();
        let display_name = args[3].clone();
        let password = {
            let mut stdin_line = String::new();
            let stdin_value = if std::io::stdin().read_line(&mut stdin_line).is_ok() {
                Some(stdin_line)
            } else {
                None
            };
            match resolve_create_user_password(
                std::env::var("PERSONAL_DASHBOARD_NEW_USER_PASSWORD").ok(),
                stdin_value,
            ) {
                Ok(password) => password,
                Err(message) => {
                    eprintln!("{message}");
                    std::process::exit(2);
                }
            }
        };
        // S4 (round 3): Argon2 hashing runs on a blocking thread, so the
        // async `#[tokio::main]` worker is never parked for the whole hash
        // while this one-shot CLI path waits.
        let hash = auth::password::hash_password_blocking(password)
            .await
            .unwrap_or_else(|e| {
                eprintln!("hash error: {e}");
                std::process::exit(1);
            });
        // Insert user + default preferences
        let res = sqlx::query(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(&email)
        .bind(&hash)
        .bind(&display_name)
        .fetch_one(&pool)
        .await;
        match res {
            Ok(row) => {
                use sqlx::Row;
                let id: uuid::Uuid = row.get("id");
                let _ = sqlx::query("INSERT INTO user_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING")
                    .bind(id)
                    .execute(&pool)
                    .await;
                println!("created user {email} id={id}");
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("create user failed: {e}");
                std::process::exit(1);
            }
        }
    }

    let state = AppState {
        pool,
        session_ttl_hours: config.session_ttl_hours,
        rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
    };

    // Layer order outermost -> innermost: RequestId -> Trace -> CORS -> routes
    // Axum layers: last .layer is outermost, so reverse order
    let app = build_router(state, config.static_dir.clone())
        .layer(TraceLayer::new_for_http())
        .layer(PropagateRequestIdLayer::x_request_id())
        .layer(SetRequestIdLayer::x_request_id(MakeRequestUuid));

    let addr = format!("0.0.0.0:{}", config.port);
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap_or_else(|e| {
        eprintln!("bind error on {addr}: {e}");
        std::process::exit(1);
    });
    tracing::info!("listening on {addr}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .unwrap();
}

#[cfg(test)]
mod api_nest_tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt;

    fn lazy_state() -> AppState {
        use std::sync::Arc;
        AppState {
            pool: sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
        }
    }

    /// S3: a tiny budget keeps the over-budget branch reachable without a
    /// 600-request burst. The clock is the real one and the window is the
    /// production 60 s; the reset path is pinned by
    /// `api_rate_limit::tests::the_window_resets_after_sixty_seconds`.
    fn api_limiter(budget: u32) -> api_rate_limit::ApiRateLimiter {
        api_rate_limit::ApiRateLimiter::for_tests(
            budget,
            api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
        )
    }

    /// One GET built the way the `oneshot` harness sees it: no connect info
    /// unless a test adds it, which is exactly the 127.0.0.1 fallback case.
    fn api_request(uri: &str) -> Request<Body> {
        Request::builder().uri(uri).body(Body::empty()).unwrap()
    }

    fn api_request_from(uri: &str, peer: SocketAddr) -> Request<Body> {
        let mut req = api_request(uri);
        req.extensions_mut()
            .insert(axum::extract::ConnectInfo(peer));
        req
    }

    async fn seed_router_session(pool: &sqlx::PgPool, tag: &str) -> (uuid::Uuid, String) {
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("router-{tag}-{}@example.com", uuid::Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("router body-limit test")
        .fetch_one(pool)
        .await
        .expect("seed user");
        let raw = auth::tokens::generate_token();
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(auth::tokens::hash_token(&raw))
        .execute(pool)
        .await
        .expect("seed session");
        (user_id, raw)
    }

    async fn cleanup_router_user(pool: &sqlx::PgPool, user_id: uuid::Uuid) {
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(pool)
            .await
            .expect("cleanup user");
    }

    // -- S3 (endurecimiento fase 2): global per-IP rate limit on /api --

    #[tokio::test]
    async fn api_rate_limit_over_budget_is_429_with_retry_after_and_json_body() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(2),
        );
        // Reads count: two GETs fit the budget.
        for _ in 0..2 {
            let res = app
                .clone()
                .oneshot(api_request("/api/__test__/fast"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "a read within budget must pass");
        }
        let res = app
            .clone()
            .oneshot(api_request("/api/__test__/fast"))
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the request past the budget must be 429"
        );
        let retry = res
            .headers()
            .get(axum::http::header::RETRY_AFTER)
            .expect("429 must carry Retry-After")
            .to_str()
            .expect("Retry-After must be ASCII")
            .to_string();
        assert!(
            retry.parse::<u64>().expect("Retry-After is integer seconds") >= 1,
            "Retry-After must be at least 1 s, got {retry:?}"
        );
        let body = axum::body::to_bytes(res.into_body(), 64 * 1024)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value, serde_json::json!({ "error": "rate_limited" }));

        // The JSON 404 fallback lives inside the limited subtree too.
        let fallback = app
            .clone()
            .oneshot(api_request("/api/does-not-exist"))
            .await
            .unwrap();
        assert_eq!(
            fallback.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the /api 404 fallback must be rate limited as well"
        );
    }

    #[tokio::test]
    async fn api_rate_limit_keeps_a_separate_budget_per_ip() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(1),
        );
        let first = SocketAddr::from(([10, 1, 0, 1], 40000));
        let second = SocketAddr::from(([10, 1, 0, 2], 40000));

        let ok = app
            .clone()
            .oneshot(api_request_from("/api/__test__/fast", first))
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let blocked = app
            .clone()
            .oneshot(api_request_from("/api/__test__/fast", first))
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
        let other = app
            .clone()
            .oneshot(api_request_from("/api/__test__/fast", second))
            .await
            .unwrap();
        assert_eq!(
            other.status(),
            StatusCode::OK,
            "a different IP must keep its own budget"
        );
    }

    #[tokio::test]
    async fn api_rate_limit_resolves_the_client_behind_a_trusted_proxy() {
        let trusted = vec![
            crate::config::TrustedProxy::parse("10.9.0.1").expect("test proxy literal"),
        ];
        let limiter = api_rate_limit::ApiRateLimiter::for_tests_with_trusted_proxies(
            1,
            api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
            trusted,
        );
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            limiter,
        );
        let proxy = SocketAddr::from(([10, 9, 0, 1], 40000));
        let proxied = |client: &'static str| {
            let mut req = api_request_from("/api/__test__/fast", proxy);
            req.headers_mut().insert(
                "x-forwarded-for",
                axum::http::HeaderValue::from_static(client),
            );
            req
        };

        let first = app
            .clone()
            .oneshot(proxied("203.0.113.9"))
            .await
            .unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let repeated = app
            .clone()
            .oneshot(proxied("203.0.113.9"))
            .await
            .unwrap();
        assert_eq!(repeated.status(), StatusCode::TOO_MANY_REQUESTS);
        let neighbour = app
            .clone()
            .oneshot(proxied("203.0.113.10"))
            .await
            .unwrap();
        assert_eq!(
            neighbour.status(),
            StatusCode::OK,
            "the forwarded client, not the trusted proxy, owns the budget"
        );
    }

    #[tokio::test]
    async fn api_rate_limit_resolves_the_client_ip_header_behind_a_trusted_proxy() {
        let trusted = vec![
            crate::config::TrustedProxy::parse("10.9.0.1").expect("test proxy literal"),
        ];
        let limiter = api_rate_limit::ApiRateLimiter::for_tests_with_trusted_proxies(
            1,
            api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
            trusted,
        );
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            limiter,
        );
        let proxy = SocketAddr::from(([10, 9, 0, 1], 40000));
        let proxied = |client: &'static str, spoofed_xff: &'static str| {
            let mut req = api_request_from("/api/__test__/fast", proxy);
            req.headers_mut().insert(
                "cf-connecting-ip",
                axum::http::HeaderValue::from_static(client),
            );
            req.headers_mut().insert(
                "x-forwarded-for",
                axum::http::HeaderValue::from_static(spoofed_xff),
            );
            req
        };

        let first = app
            .clone()
            .oneshot(proxied("203.0.113.9", "192.0.2.200"))
            .await
            .unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let repeated = app
            .clone()
            .oneshot(proxied("203.0.113.9", "192.0.2.201"))
            .await
            .unwrap();
        assert_eq!(
            repeated.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the Cloudflare visitor, not the edge, owns the budget"
        );
        let neighbour = app
            .clone()
            .oneshot(proxied("203.0.113.10", "192.0.2.200"))
            .await
            .unwrap();
        assert_eq!(
            neighbour.status(),
            StatusCode::OK,
            "a different visitor must keep its own budget, and the header must win over XFF"
        );
    }

    #[tokio::test]
    async fn api_rate_limit_ignores_a_forged_client_ip_header_from_an_untrusted_peer() {
        let trusted = vec![
            crate::config::TrustedProxy::parse("10.9.0.1").expect("test proxy literal"),
        ];
        let limiter = api_rate_limit::ApiRateLimiter::for_tests_with_trusted_proxies(
            1,
            api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
            trusted,
        );
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            limiter,
        );
        let client = SocketAddr::from(([198, 51, 100, 4], 50000));
        let forged = |header: &'static str| {
            let mut req = api_request_from("/api/__test__/fast", client);
            req.headers_mut()
                .insert("cf-connecting-ip", axum::http::HeaderValue::from_static(header));
            req
        };

        assert_eq!(
            app.clone()
                .oneshot(forged("203.0.113.7"))
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            app.clone()
                .oneshot(forged("203.0.113.8"))
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS,
            "rotating a forged header from an untrusted peer must not mint a new bucket"
        );
    }

    #[tokio::test]
    async fn api_rate_limit_reads_the_configured_client_ip_header() {
        let trusted = vec![
            crate::config::TrustedProxy::parse("10.9.0.1").expect("test proxy literal"),
        ];
        let limiter = api_rate_limit::ApiRateLimiter::for_tests_with_proxy_policy(
            1,
            api_rate_limit::WINDOW,
            Arc::new(std::time::Instant::now),
            trusted,
            "x-client-ip",
        );
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            limiter,
        );
        let proxy = SocketAddr::from(([10, 9, 0, 1], 40000));
        let proxied = |client_ip: &'static str, cloudflare: &'static str| {
            let mut req = api_request_from("/api/__test__/fast", proxy);
            req.headers_mut().insert(
                "x-client-ip",
                axum::http::HeaderValue::from_static(client_ip),
            );
            req.headers_mut().insert(
                "cf-connecting-ip",
                axum::http::HeaderValue::from_static(cloudflare),
            );
            req
        };

        assert_eq!(
            app.clone()
                .oneshot(proxied("203.0.113.9", "198.18.0.1"))
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            app.clone()
                .oneshot(proxied("203.0.113.9", "198.18.0.2"))
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the configured header owns the bucket; cloudflare's must be ignored"
        );
        assert_eq!(
            app.clone()
                .oneshot(proxied("203.0.113.10", "198.18.0.1"))
                .await
                .unwrap()
                .status(),
            StatusCode::OK,
            "a new configured-header address keeps its own budget"
        );
    }

    #[tokio::test]
    async fn health_and_ready_stay_outside_the_api_rate_limit() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(1),
        );
        assert_eq!(
            app.clone()
                .oneshot(api_request("/api/__test__/fast"))
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            app.clone()
                .oneshot(api_request("/api/__test__/fast"))
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the /api budget must be exhausted before probing /health"
        );
        let health = app
            .clone()
            .oneshot(api_request("/health"))
            .await
            .unwrap();
        assert_eq!(
            health.status(),
            StatusCode::OK,
            "/health must never be rate limited"
        );
        let ready = app
            .clone()
            .oneshot(api_request("/ready"))
            .await
            .unwrap();
        assert_ne!(
            ready.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "/ready must never be rate limited"
        );
    }

    /// S4 (odd/tasks/hermes-purge.md): the Hermes module is gone, so every route
    /// it used to own must fall through to the `/api` JSON 404 instead of hitting
    /// a leftover handler, and the outer `/health` route must keep answering.
    /// The assertion is on the body too: a 404 that leaked the SPA shell would
    /// still leave the browser on a dead page.
    #[tokio::test]
    async fn purged_hermes_routes_answer_the_json_404() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let purged = [
            (Method::POST, "/api/hermes/runs"),
            (Method::GET, "/api/hermes/runs/run-1"),
            (Method::GET, "/api/hermes/runs/run-1/events"),
            (Method::POST, "/api/hermes/runs/run-1/approval"),
            (Method::POST, "/api/uploads"),
            (Method::GET, "/api/uploads/file-1"),
            (Method::GET, "/api/hermes/media/file-1"),
        ];
        for (method, uri) in purged {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri(uri)
                        .body(Body::empty())
                        .expect("request"),
                )
                .await
                .expect("infallible");
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{method} {uri} must be gone");
            let body = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .expect("body");
            let body = String::from_utf8_lossy(&body).to_lowercase();
            assert!(
                body.contains("not_found"),
                "{method} {uri} must answer the API JSON 404, got: {body}"
            );
        }
        let health = app
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(health.status(), StatusCode::OK);
    }

    /// Literal copy of the policy, deliberately NOT the production builder:
    /// editing `csp::content_security_policy` (dropping a directive, widening a
    /// source list) must fail here instead of agreeing with itself. This is the
    /// no-static-dir shape: `script-src` is just `'self'` because there is
    /// nothing to hash.
    const EXPECTED_CSP: &str = "default-src 'self'; script-src 'self'; \
        style-src 'self' 'unsafe-inline'; \
        img-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org; \
        font-src 'self' data:; connect-src 'self'; \
        media-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org; \
        frame-src https://www.youtube-nocookie.com; object-src 'none'; \
        base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

    /// Hardening round 11 (security audit S5): the `/api` subtree keeps an
    /// explicit 64 KiB request body cap. An AUTHENTICATED body over the cap is
    /// refused with 413 before the handler runs. DB-backed so the real auth
    /// gate plus real api-token scope/route stack is exercised; honest SKIP
    /// without a database.
    #[tokio::test]
    async fn api_request_body_over_64_kib_is_413() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!("SKIP api_request_body_over_64_kib_is_413: no DATABASE_URL");
            return;
        };
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let (user_id, raw) = seed_router_session(&pool, "categories-body-limit").await;
        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let oversized = vec![b'a'; 64 * 1024 + 1];
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {raw}"),
                    )
                    .body(Body::from(oversized))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        let status = res.status();
        cleanup_router_user(&pool, user_id).await;
        assert_eq!(
            status,
            StatusCode::PAYLOAD_TOO_LARGE,
            "an authenticated body over the global 64 KiB /api cap must be 413"
        );
    }

    /// Hardening round 11 (F-13bb75f504): an unauthenticated oversized body on
    /// a protected `/api` route is answered 401 by the auth gate BEFORE the
    /// JSON extractor/body limit can run (so it is not 413/422/400 and no
    /// handler work happens). A malformed JSON body would be a 400/422/415 if
    /// extraction ran, so 401 on both shapes proves the ordering.
    #[tokio::test]
    async fn unauthenticated_oversized_protected_body_is_401_before_json_extraction() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let oversized = vec![b'{'; 2 * 1024 * 1024 + 1];
        for uri in ["/api/categories", "/api/notes"] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::POST)
                        .uri(uri)
                        .header(axum::http::header::CONTENT_TYPE, "text/plain")
                        .body(Body::from(oversized.clone()))
                        .expect("request"),
                )
                .await
                .expect("infallible");
            assert_eq!(
                res.status(),
                StatusCode::UNAUTHORIZED,
                "unauthenticated oversized {uri} must be 401 before extraction, not 413/415"
            );
            let value = body_json(res).await;
            assert_eq!(value["error"]["code"], "UNAUTHORIZED");
            assert_eq!(value["error"]["message"], "Invalid credentials");
        }
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{not valid json"))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "malformed JSON on a protected route must still be rejected by auth first"
        );
    }

    /// Round 11: the auth gate returns the standard AppError envelopes:
    /// missing/malformed credentials are 401 UNAUTHORIZED without touching the
    /// database, and a credential that cannot be resolved because the database
    /// is unreachable is 500 INTERNAL_ERROR (never disguised as 401).
    #[tokio::test]
    async fn api_auth_gate_returns_standard_401_and_500_envelopes() {
        // A closed pool makes the credential lookup fail immediately with a
        // database error, without waiting for the API timeout on a dead socket.
        let pool = sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
            .expect("lazy pool construction must succeed");
        pool.close().await;
        let app = assemble(
            AppState {
                pool,
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        for req in [
            api_request("/api/me"),
            Request::builder()
                .uri("/api/me")
                .header(axum::http::header::AUTHORIZATION, "Basic abc123")
                .body(Body::empty())
                .unwrap(),
        ] {
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
            let value = body_json(res).await;
            assert_eq!(
                value,
                serde_json::json!({
                    "error": {"code": "UNAUTHORIZED", "message": "Invalid credentials"}
                })
            );
        }
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/me")
                    .header(
                        axum::http::header::COOKIE,
                        format!("{}={}", auth::middleware::SESSION_COOKIE_NAME, "unreachable"),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "a database failure in credential resolution must surface as 500"
        );
        let value = body_json(res).await;
        assert_eq!(
            value,
            serde_json::json!({
                "error": {"code": "INTERNAL_ERROR", "message": "Internal server error"}
            })
        );
    }

    /// Hardening round 9 (S2b): `/api/login` carries its own 8 KiB body cap,
    /// so an oversized credential payload is refused with 413 before the
    /// handler/JSON validation sees it. A body under the cap still reaches the
    /// handler (422 for an over-long password, never 413), and a sibling `/api`
    /// route keeps accepting bodies above 8 KiB up to the global 64 KiB cap (401
    /// without credentials, never 413).
    #[tokio::test]
    async fn login_body_limit_is_8_kib() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let oversized = format!(
            r#"{{"email":"u@example.com","password":"{}"}}"#,
            "a".repeat(8 * 1024)
        );
        assert!(oversized.len() > 8 * 1024);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(oversized))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "a login body over 8 KiB must be refused with 413"
        );

        let under = format!(
            r#"{{"email":"u@example.com","password":"{}"}}"#,
            "a".repeat(1500)
        );
        assert!(under.len() < 8 * 1024);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(under))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "a login body under the cap must reach handler validation (422), not 413"
        );

        let sibling = format!(r#"{{"name":"{}","kind":"finance"}}"#, "a".repeat(9 * 1024));
        assert!(sibling.len() > 8 * 1024 && sibling.len() < 64 * 1024);
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(sibling))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "a sibling route must keep the global 64 KiB cap (reaches auth, not 413)"
        );
    }

    /// Round 11: `/api/login/mfa` stays public like `/api/login` and keeps
    /// its route-level 8 KiB cap: an oversized body is 413 (so the auth gate
    /// was skipped and the limit applied), and an under-cap request reaches
    /// the handler rather than returning the gate's UNAUTHORIZED envelope.
    #[tokio::test]
    async fn login_mfa_stays_public_and_keeps_8_kib_cap() {
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let oversized = format!(
            r#"{{"challenge_token":"{}","code":"000000"}}"#,
            "a".repeat(8 * 1024)
        );
        assert!(oversized.len() > 8 * 1024);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login/mfa")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(oversized))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "/api/login/mfa must skip the auth gate and keep its 8 KiB body cap"
        );

        let under = r#"{"challenge_token":"not-a-real-challenge","code":"000000"}"#;
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login/mfa")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(Body::from(under))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        let status = res.status();
        let value = body_json(res).await;
        assert_ne!(
            status,
            StatusCode::UNAUTHORIZED,
            "/api/login/mfa must reach its handler without a session: {value}"
        );
    }

    /// Round 11 (F-13bb75f504): notes legitimately accept up to 1 MiB bodies.
    /// With real auth, a >64 KiB note body is accepted by the route-level cap
    /// on both POST `/api/notes` and PATCH `/api/notes/{id}`, while the global
    /// `/api` cap stays 64 KiB.
    #[tokio::test]
    async fn authenticated_note_bodies_over_64_kib_are_accepted() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!("SKIP authenticated_note_bodies_over_64_kib_are_accepted: no DATABASE_URL");
            return;
        };
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let (user_id, raw) = seed_router_session(&pool, "notes-body-limit").await;
        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );

        let create_body = serde_json::json!({
            "title": "large note",
            "body": "x".repeat(256 * 1024),
        })
        .to_string();
        assert!(create_body.len() > 64 * 1024);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/notes")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {raw}"),
                    )
                    .body(Body::from(create_body))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        let status = res.status();
        let created = body_json(res).await;
        assert_eq!(status, StatusCode::CREATED, "create body: {created}");
        let note_id = created["id"].as_str().expect("note id").to_string();

        let patch_body = serde_json::json!({
            "body": "y".repeat(192 * 1024),
        })
        .to_string();
        assert!(patch_body.len() > 64 * 1024);
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::PATCH)
                    .uri(format!("/api/notes/{note_id}"))
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {raw}"),
                    )
                    .body(Body::from(patch_body))
                    .expect("request"),
            )
            .await
            .expect("infallible");
        let status = res.status();
        let patched = body_json(res).await;
        cleanup_router_user(&pool, user_id).await;
        assert_eq!(status, StatusCode::OK, "patch body: {patched}");
        assert_eq!(patched["body"].as_str().map(str::len), Some(192 * 1024));
    }

    /// SEC-006 plus the hardening pass: the app-owned headers must be present
    /// with exactly these values. Round 10 (S2): `Permissions-Policy` is now
    /// app-owned and HSTS is absent on plain-HTTP requests (pinned separately
    /// by `hsts_header_only_on_https_requests`). The CSP must be the full
    /// policy, not the old `frame-ancestors`-only one.
    fn assert_security_headers(res: &axum::http::Response<Body>, context: &str) {
        let headers = res.headers();
        assert_eq!(
            headers
                .get("x-content-type-options")
                .unwrap_or_else(|| panic!("{context}: missing x-content-type-options")),
            "nosniff",
            "{context}: x-content-type-options"
        );
        assert_eq!(
            headers
                .get("x-frame-options")
                .unwrap_or_else(|| panic!("{context}: missing x-frame-options")),
            "DENY",
            "{context}: x-frame-options"
        );
        assert_eq!(
            headers
                .get("referrer-policy")
                .unwrap_or_else(|| panic!("{context}: missing referrer-policy")),
            "no-referrer",
            "{context}: referrer-policy"
        );
        let csp = headers
            .get("content-security-policy")
            .unwrap_or_else(|| panic!("{context}: missing content-security-policy"));
        assert_eq!(
            csp, EXPECTED_CSP,
            "{context}: content-security-policy"
        );
        let csp = csp.to_str().unwrap();
        assert_eq!(
            csp.matches(';').count(),
            11,
            "{context}: the policy must keep exactly twelve directives"
        );
        for directive in [
            "default-src 'self'",
            "script-src 'self'",
            "connect-src 'self'",
            "img-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org",
            "media-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org",
            "frame-src https://www.youtube-nocookie.com",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'none'",
        ] {
            assert!(
                csp.contains(directive),
                "{context}: CSP must declare {directive}"
            );
        }
        // Endurecimiento S4: `'unsafe-inline'` may only survive in style-src.
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("script-src "))
            .unwrap_or_else(|| panic!("{context}: missing script-src directive"));
        assert!(
            !script_src.contains("'unsafe-inline'"),
            "{context}: script-src must not allow 'unsafe-inline': {script_src}"
        );
        assert!(
            !script_src.contains("'unsafe-eval'"),
            "{context}: script-src must not allow eval"
        );
        assert!(
            !csp.contains("unsafe-eval"),
            "{context}: CSP must not allow eval"
        );
        assert!(
            !csp.contains('*'),
            "{context}: CSP must not use wildcard sources"
        );
        assert_eq!(
            headers
                .get("cross-origin-opener-policy")
                .unwrap_or_else(|| panic!("{context}: missing cross-origin-opener-policy")),
            "same-origin",
            "{context}: cross-origin-opener-policy"
        );
        assert_eq!(
            headers
                .get("cross-origin-resource-policy")
                .unwrap_or_else(|| panic!("{context}: missing cross-origin-resource-policy")),
            "same-origin",
            "{context}: cross-origin-resource-policy"
        );
        assert_eq!(
            headers
                .get("x-permitted-cross-domain-policies")
                .unwrap_or_else(|| panic!("{context}: missing x-permitted-cross-domain-policies")),
            "none",
            "{context}: x-permitted-cross-domain-policies"
        );
        assert_eq!(
            headers
                .get("x-xss-protection")
                .unwrap_or_else(|| panic!("{context}: missing x-xss-protection")),
            "0",
            "{context}: x-xss-protection"
        );
        assert_eq!(
            headers
                .get("permissions-policy")
                .unwrap_or_else(|| panic!("{context}: missing permissions-policy")),
            "accelerometer=(), camera=(), geolocation=(), gyroscope=(), interest-cohort=(), magnetometer=(), microphone=(), payment=(), usb=()",
            "{context}: permissions-policy"
        );
        assert!(
            headers.get("strict-transport-security").is_none(),
            "{context}: a plain-HTTP request must not carry HSTS"
        );
        assert!(
            headers.get("access-control-allow-origin").is_none(),
            "{context}: the app must not emit a cross-origin CORS policy"
        );
    }

    /// Round 10 (S2): HSTS is emitted exactly when the request is HTTPS —
    /// directly or via `X-Forwarded-Proto: https` — and never for plain HTTP.
    #[tokio::test]
    async fn hsts_header_only_on_https_requests() {
        let app = build_router(lazy_state(), None);

        let plain = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            plain.headers().get("strict-transport-security").is_none(),
            "plain HTTP must not receive HSTS"
        );

        let https = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .header("x-forwarded-proto", "https")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            https
                .headers()
                .get("strict-transport-security")
                .expect("an HTTPS request must receive HSTS"),
            "max-age=31536000; includeSubDomains"
        );
        assert_eq!(
            https.headers().get("permissions-policy").unwrap(),
            "accelerometer=(), camera=(), geolocation=(), gyroscope=(), interest-cohort=(), magnetometer=(), microphone=(), payment=(), usb=()"
        );

        let forwarded_http = app
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .header("x-forwarded-proto", "http")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            forwarded_http
                .headers()
                .get("strict-transport-security")
                .is_none(),
            "X-Forwarded-Proto: http must not receive HSTS"
        );
    }

    /// Endurecimiento S4 (D4): with a static dir, the CSP emitted by the real
    /// router carries the SHA-256 of each inline script body and no
    /// `'unsafe-inline'` inside `script-src`; `style-src` keeps its value.
    #[tokio::test]
    async fn csp_header_lists_inline_script_hashes_and_drops_unsafe_inline() {
        let dir = std::env::temp_dir().join(format!("csp-router-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("index.html"),
            r#"<html><head><script>self.__next_f.push([1,"router-vector"])</script><script src="/x.js"></script></head><body>csp</body></html>"#,
        )
        .unwrap();

        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let csp = res
            .headers()
            .get("content-security-policy")
            .expect("content-security-policy")
            .to_str()
            .unwrap();
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("script-src "))
            .expect("script-src directive");
        // Independent vector for `self.__next_f.push([1,"router-vector"])`.
        assert_eq!(
            script_src,
            "script-src 'self' 'sha256-/Sl3v9ylOHtDLY2NtOB7v+ELPOox/L+7JGYoxBkeSFE='"
        );
        assert!(!csp.contains("script-src 'self' 'unsafe-inline'"));
        assert!(csp.contains("style-src 'self' 'unsafe-inline'"));

        std::fs::remove_dir_all(&dir).ok();
    }

    // -- Task 0.13 RED: /api nest does not exist yet --
    #[tokio::test]
    async fn protected_routes_live_under_api_prefix() {
        // No Authorization header: reaching the handler yields 401 (not 404),
        // which proves the /api nest routes to the API router.
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn routes_mounted_at_the_outer_level_escape_the_api_budget() {
        // The nested `/api` router gets a 20 ms budget; an exact outer route
        // (same mounting shape as `/health`) must run for 150 ms and still
        // answer 200. A route inside the budget would answer 504.
        let app = assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_millis(20),
            api_limiter(600),
        );
        let started = std::time::Instant::now();
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/__test__/outer_slow")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");
        assert_eq!(res.status(), StatusCode::OK);
        assert!(started.elapsed() >= Duration::from_millis(140));
    }

    #[tokio::test]
    async fn legacy_root_paths_are_gone() {
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/accounts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn api_unknown_suffix_is_json_404() {
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/no-such-route")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], serde_json::Value::String("NOT_FOUND".into()));
    }

    #[tokio::test]
    async fn p9_finanzas_write_routes_are_wired() {
        // Slice S3a: transactions gone with the ledger; budgets gone (S2).
        // S-G (finance-simplify-movements): savings-goals and debts gone
        // with gated migration 0013. Las rutas supervivientes deben existir:
        // sin sesion llegan al handler (401), no a 404/405.
        let _app = build_router(lazy_state(), None);
        let id = uuid::Uuid::new_v4();
        let pid = uuid::Uuid::new_v4();
        for (method, uri) in [
            ("PATCH", format!("/api/assets/{id}")),
            // S-A (finance-simplify-movements): the movements ledger must
            // be reachable — without a session every route answers 401.
            ("GET", "/api/movements".to_string()),
            // S1 (T5): the static `/movements/summary` route must beat the
            // `{id}` matcher. If `{id}` captured "summary", `Path<Uuid>`
            // would reject with 400 before auth; 401 proves the summary
            // handler itself was reached.
            ("GET", "/api/movements/summary".to_string()),
            ("GET", format!("/api/movements/{id}")),
            ("PATCH", format!("/api/movements/{id}")),
            ("DELETE", format!("/api/movements/{id}")),
        ] {
            let app = build_router(lazy_state(), None);
            let res = app
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from("{}"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {uri} must reach the handler (401), proving the route is wired"
            );
        }
        // S3a atomicity: the manual balance write lands in the same slice
        // as the removal. Axum deserializes `Json` before the handler runs
        // `require_user_id`, so a 401 (not 422) proves `balance` is an
        // accepted PATCH field on a mounted route.
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri(format!("/api/accounts/{id}"))
                    .header("content-type", "application/json")
                    .body(Body::from("{\"balance\": \"-750.50\"}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "PATCH /api/accounts/{{id}} with balance must reach the handler (401), proving the balance write is wired"
        );
        // S-A atomicity: the movement write lands in the same slice as the
        // ledger removal it reverses. Axum deserializes `Json` before the
        // handler runs `require_user_id`, so a 401 (not 422) on a VALID
        // body proves `POST /api/movements` is mounted and its DTO accepts
        // exactly the movement fields; `{}` alone would 422 on the missing
        // fields instead of proving the wiring.
        let app = build_router(lazy_state(), None);
        let movement_body = serde_json::json!({
            "direction": "expense",
            "amount": "25000.00",
            "account_id": id,
            "category_id": id,
            "occurred_on": "2026-09-24"
        });
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/movements")
                    .header("content-type", "application/json")
                    .body(Body::from(movement_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "POST /api/movements with a valid body must reach the handler (401), proving the route is wired"
        );
        // W2 atomicity: the transfer write lands with the third movement
        // direction. A 401 (not 422) on a VALID body proves
        // `POST /api/movements/transfer` is mounted and its DTO accepts
        // exactly the transfer fields.
        let app = build_router(lazy_state(), None);
        let transfer_body = serde_json::json!({
            "from_account_id": id,
            "to_account_id": uuid::Uuid::new_v4(),
            "amount": "25000.00",
            "occurred_on": "2026-10-04"
        });
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/movements/transfer")
                    .header("content-type", "application/json")
                    .body(Body::from(transfer_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "POST /api/movements/transfer with a valid body must reach the handler (401), proving the route is wired"
        );
        // S-B atomicity: the pay action lands in the same chain as the
        // ledger it writes to. Axum deserializes `Json` before the handler
        // runs `require_user_id`, so a 401 (not 422) on a VALID body proves
        // `POST /api/subscriptions/{id}/pay` is mounted and its DTO accepts
        // exactly `{account_id}`; `{}` alone would 422 on the missing field
        // instead of proving the wiring.
        let app = build_router(lazy_state(), None);
        let pay_body = serde_json::json!({ "account_id": id });
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/subscriptions/{id}/pay"))
                    .header("content-type", "application/json")
                    .body(Body::from(pay_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "POST /api/subscriptions/{{id}}/pay with a valid body must reach the handler (401), proving the route is wired"
        );
        // Removed routes resolve to the JSON 404 fallback, never to a
        // handler: no /api/transactions, /api/transfers or /api/budgets
        // path may survive S3a; no /api/savings-goals* or /api/debts* path
        // may survive S-G (movements + pay still mounted above).
        for (method, uri) in [
            ("GET", "/api/savings-goals".to_string()),
            ("POST", "/api/savings-goals".to_string()),
            ("GET", format!("/api/savings-goals/{id}")),
            ("PATCH", format!("/api/savings-goals/{id}")),
            ("DELETE", format!("/api/savings-goals/{id}")),
            ("POST", format!("/api/savings-goals/{id}/movements")),
            (
                "DELETE",
                format!("/api/savings-goals/{id}/movements/{pid}"),
            ),
            ("GET", "/api/debts".to_string()),
            ("POST", "/api/debts".to_string()),
            ("GET", format!("/api/debts/{id}")),
            ("PATCH", format!("/api/debts/{id}")),
            ("DELETE", format!("/api/debts/{id}")),
            ("GET", format!("/api/debts/{id}/payments")),
            ("POST", format!("/api/debts/{id}/payments")),
            ("DELETE", format!("/api/debts/{id}/payments/{pid}")),
            ("GET", "/api/transactions".to_string()),
            ("POST", "/api/transactions".to_string()),
            (
                "GET",
                "/api/transactions/stats/by-category".to_string(),
            ),
            (
                "GET",
                "/api/transactions/stats/monthly-flow".to_string(),
            ),
            ("PATCH", format!("/api/transactions/{id}")),
            ("DELETE", format!("/api/transactions/{id}")),
            ("GET", "/api/transfers".to_string()),
            ("GET", "/api/budgets".to_string()),
        ] {
            let app = build_router(lazy_state(), None);
            let res = app
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(&uri)
                        .header("content-type", "application/json")
                        .body(Body::from("{}"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::NOT_FOUND,
                "{method} {uri} must be gone (404), proving the removal"
            );
        }
        // The wiring pair in one assertion: the PATCH DTO accepts
        // `balance` while the transaction routes above are gone.
        let body: crate::routes::accounts::PatchAccountRequest =
            serde_json::from_value(serde_json::json!({"balance": "-750.50"}))
                .expect("PATCH accounts must accept balance");
        assert_eq!(body.balance.as_deref(), Some("-750.50"));
        let _ = app;
    }

    #[tokio::test]
    async fn sessions_routes_are_wired_for_get_and_delete() {
        // A5: GET/DELETE /api/sessions must reach the handler (401) instead
        // of the JSON 404 fallback.
        for method in ["GET", "DELETE"] {
            let app = build_router(lazy_state(), None);
            let res = app
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/api/sessions")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::UNAUTHORIZED,
                "{method} /api/sessions must reach the handler (401), proving the route is wired"
            );
        }
    }

    #[tokio::test]
    async fn login_limiter_gates_login_only() {
        // A2: the failure buckets gate POST /api/login and nothing else. With
        // the local-fallback key fully blocked, login is 429 while an
        // authenticated-route miss stays the ordinary 401 (never 429).
        use crate::routes::login::LOCAL_PEER_FALLBACK;
        use std::sync::Arc;
        let limiter = Arc::new(auth::rate_limit::LoginRateLimiter::with_trusted_proxies(
            Vec::new(),
        ));
        for i in 0..10 {
            limiter.record_failure(LOCAL_PEER_FALLBACK, &format!("blocker-{i}@example.com"));
        }
        let state = AppState {
            pool: sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
                .expect("lazy pool construction must succeed"),
            session_ttl_hours: 24,
            rate_limiter: limiter,
        };

        let app = build_router(state.clone(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"email":"user@example.com","password":"whatever"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "a blocked IP must get the generic 429 from /api/login"
        );
        assert!(res.headers().get("retry-after").is_some());

        let app = build_router(state, None);
        let res = app
            .oneshot(Request::builder().uri("/api/me").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "an authenticated route must never consult the login limiter"
        );
    }

    // -- S7 (round 3): cache policy of credential-derived responses --

    /// The exact policy S7 requires, written as a literal on purpose: the
    /// assertion must pin the value, not mirror an implementation constant.
    const PRIVATE_NO_STORE: &str = "private, no-store";

    /// `Cookie` header naming the session the way `auth::middleware` accepts
    /// it in the current cookie mode (Secure `__Host-pd_session` by default,
    /// `pd_session` under the explicit `COOKIE_SECURE=false` LAN opt-out).
    fn session_cookie() -> String {
        let secure = crate::config::cookie_secure_from_env().unwrap_or(true);
        format!(
            "{}={}",
            crate::auth::middleware::session_cookie_name(secure),
            "s7-test-session-token"
        )
    }

    fn cache_control(res: &axum::response::Response) -> Option<String> {
        res.headers()
            .get(axum::http::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    }

    /// `Vary` tokens as a client sees them: the header is a list, and the
    /// compression layer appends `accept-encoding` next to ours.
    fn vary_tokens(res: &axum::response::Response) -> Vec<String> {
        res.headers()
            .get_all(axum::http::header::VARY)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .map(|token| token.trim().to_ascii_lowercase())
            .collect()
    }

    fn credentialed_request(uri: &str) -> Request<Body> {
        let mut req = api_request(uri);
        req.headers_mut().insert(
            axum::http::header::COOKIE,
            axum::http::HeaderValue::from_str(&session_cookie())
                .expect("the test cookie is header-safe"),
        );
        req
    }

    #[tokio::test]
    async fn authenticated_api_reads_are_stamped_private_no_store() {
        // S7: a `/api` response produced for a request that presented a
        // credential can carry that user's data, so no cache may store it.
        // The 200 path is observed through `/api/__test__/authed_read`, which
        // applies the real credential seam without the database lookup.
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(credentialed_request("/api/__test__/authed_read"))
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::OK,
            "the credentialed read must reach the handler"
        );
        assert_eq!(
            cache_control(&res).as_deref(),
            Some(PRIVATE_NO_STORE),
            "an authenticated /api read must not be cacheable by any cache"
        );
        assert!(
            vary_tokens(&res).iter().any(|token| token == "cookie"),
            "the credentialed response must declare its variance on Cookie, got {:?}",
            vary_tokens(&res)
        );
        assert_eq!(
            res.headers()
                .get_all(axum::http::header::CACHE_CONTROL)
                .iter()
                .count(),
            1,
            "the policy must be emitted exactly once"
        );

        // The other accepted credential shape — the personal API token / MCP
        // / CLI header — must be stamped by the same layer.
        let app = build_router(lazy_state(), None);
        let mut bearer = api_request("/api/__test__/authed_read");
        bearer.headers_mut().insert(
            axum::http::header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer pd_s7_test_token"),
        );
        let res = app.oneshot(bearer).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            cache_control(&res).as_deref(),
            Some(PRIVATE_NO_STORE),
            "a bearer-authenticated /api read must not be cacheable either"
        );
        assert!(
            vary_tokens(&res).iter().all(|token| token != "cookie"),
            "a bearer request consulted no cookie, so it must not claim Cookie variance"
        );

        // The policy is a property of the nest, not of this handler: one
        // `from_fn` layer sits over every `/api` route, so the test route above
        // is the 200 case of the same code path the real reads take. A real
        // read with a credential walks the database in this harness (and would
        // have to be DB-gated), which is why the 200 evidence comes from here
        // while the anonymous 401 path is pinned in the test below.
    }

    #[tokio::test]
    async fn public_endpoints_and_anonymous_api_reads_are_never_stamped() {
        // S7: the *private* API policy belongs to credentialed `/api` traffic
        // only. `/health` and `/ready` keep their own (absent) policy, the
        // static export now carries its path-based static policy (optimization
        // pass S3), and anonymous API reads are never stamped with the private
        // one even when the request presents a session cookie (a browser loads
        // the SPA shell with its cookies attached).
        let dir = std::env::temp_dir().join(format!("s7-public-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();

        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));
        let health = app
            .clone()
            .oneshot(credentialed_request("/health"))
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(
            cache_control(&health),
            None,
            "/health must never be stamped with the private API policy"
        );
        let ready = app
            .clone()
            .oneshot(credentialed_request("/ready"))
            .await
            .unwrap();
        assert_eq!(
            ready.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "the lazy pool keeps /ready at its own status"
        );
        assert_eq!(
            cache_control(&ready),
            None,
            "/ready must never be stamped with the private API policy"
        );
        let shell = app
            .clone()
            .oneshot(credentialed_request("/"))
            .await
            .unwrap();
        assert_eq!(shell.status(), StatusCode::OK);
        assert_eq!(
            cache_control(&shell).as_deref(),
            Some("public, max-age=0, must-revalidate"),
            "the static shell carries the static revalidate policy, never the private API one"
        );

        // Anonymous API traffic keeps whatever its handler chose: no blanket
        // stamping of responses that were never derived from a credential.
        for uri in ["/api/me", "/api/movements", "/api/does-not-exist"] {
            let app = build_router(lazy_state(), None);
            let res = app.oneshot(api_request(uri)).await.unwrap();
            assert_eq!(
                cache_control(&res),
                None,
                "{uri} without a credential must not be blanket-stamped"
            );
            assert!(
                vary_tokens(&res).iter().all(|token| token != "cookie"),
                "{uri} without a credential must not claim Cookie variance"
            );
        }
    }

    #[tokio::test]
    async fn habits_logs_range_route_is_wired_before_id_capture() {
        // GET /api/habits/logs sin sesion debe llegar al handler (401):
        // ni 404 (ruta ausente) ni 422 (captura por /habits/{id} con Uuid).
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/habits/logs?from=2026-09-01&to=2026-09-30")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn no_cors_headers_on_api_response() {
        // SEC-002: same-origin only. A cross-origin caller must get no
        // `Access-Control-*` headers, and a preflight-shaped OPTIONS must not
        // be answered with an allow decision. A same-origin request (no
        // Origin header) still reaches the handler normally.
        const CORS_HEADERS: [&str; 6] = [
            "access-control-allow-origin",
            "access-control-allow-methods",
            "access-control-allow-headers",
            "access-control-expose-headers",
            "access-control-max-age",
            "access-control-allow-credentials",
        ];

        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .header("origin", "http://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        for name in CORS_HEADERS {
            assert!(
                res.headers().get(name).is_none(),
                "cross-origin response must not emit {name}"
            );
        }

        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/api/accounts")
                    .header("origin", "http://evil.example")
                    .header("access-control-request-method", "POST")
                    .header(
                        "access-control-request-headers",
                        "authorization,content-type",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        for name in CORS_HEADERS {
            assert!(
                res.headers().get(name).is_none(),
                "preflight-shaped OPTIONS must not emit {name}"
            );
        }

        // Same-origin: no Origin header, normal handler outcome, still no
        // CORS headers (they were never needed for same-origin access).
        let app = build_router(lazy_state(), None);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert!(res.headers().get("access-control-allow-origin").is_none());
    }

    #[tokio::test]
    async fn api_nest_times_out_but_probes_and_static_do_not() {
        // The production budget is 15 s: far above an Argon2id login, so a
        // real login is never cut off by the timeout layer.
        assert_eq!(API_TIMEOUT, Duration::from_secs(15));
        let dir = std::env::temp_dir().join(format!("s1-timeout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();
        std::fs::write(dir.join("asset.txt"), "static-body").unwrap();

        let budget = Duration::from_millis(250);
        let app = assemble(
            lazy_state(),
            Some(dir.to_string_lossy().into_owned()),
            api_routes(),
            budget,
            api_limiter(600),
        );

        // A slow `/api` request is in flight while probes and static serving
        // are exercised; none of those may be affected by the API timeout.
        let slow = tokio::spawn({
            let app = app.clone();
            async move {
                app.oneshot(
                    Request::builder()
                        .uri("/api/__test__/slow")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap()
            }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;

        let health = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            health.status(),
            StatusCode::OK,
            "GET /health must stay outside the API timeout"
        );

        let ready = app
            .clone()
            .oneshot(Request::builder().uri("/ready").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            ready.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "GET /ready must answer with its own status, never the API timeout"
        );

        let asset = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/asset.txt")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            asset.status(),
            StatusCode::OK,
            "ServeDir must stay outside the API timeout"
        );
        let bytes = axum::body::to_bytes(asset.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"static-body".as_slice());

        let slow = slow.await.unwrap();
        assert_eq!(
            slow.status(),
            StatusCode::GATEWAY_TIMEOUT,
            "a handler stalling past the budget must return 504"
        );

        // A handler finishing under the budget is never cut off (an
        // Argon2id-length login must not be affected by the 15s budget).
        let fast = app
            .oneshot(
                Request::builder()
                    .uri("/api/__test__/fast")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fast.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(fast.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), b"fast".as_slice());

        std::fs::remove_dir_all(&dir).ok();
    }

    /// The flagship property of the API 404: a missing upload is a real JSON
    /// 404, never the static build's `index.html` with a 200.
    ///
    /// The handler-level tests mount a bare router, which cannot tell whether
    /// `assemble` really keeps this route out of `ServeDir`'s fallback. This
    /// one mounts the production shape — static dir plus SPA shell — so moving
    /// `/api/uploads` under the nest's fallback turns it red. No credential is
    /// sent: this test pins JSON-404 routing, while the bearer scope fail-closed
    /// tests cover credentialed error paths; the id is a well-formed UUID
    /// nobody uploaded.
    #[tokio::test]
    async fn uploads_route_answers_a_real_json_404_instead_of_the_spa_shell() {
        let dir = std::env::temp_dir().join(format!("files-404-spa-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();
        std::fs::write(dir.join("asset.txt"), "static-body").unwrap();

        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));

        let missing = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/uploads/00000000-0000-0000-0000-000000000000")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        let content_type = missing
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        assert!(
            content_type.contains("application/json"),
            "an upload miss must be JSON, not the SPA: {content_type}"
        );
        let body = axum::body::to_bytes(missing.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body).to_lowercase();
        assert!(!body.contains("spa-shell"), "SPA html leaked: {body}");
        assert!(body.contains("not_found"), "expected JSON 404: {body}");

        // The fallback still serves the shell and the static assets, so this
        // test cannot pass by breaking `ServeDir` altogether.
        let shell = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dashboard/")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(shell.status(), StatusCode::OK);
        let asset = app
            .oneshot(
                Request::builder()
                    .uri("/asset.txt")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(asset.status(), StatusCode::OK);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn security_headers_on_static_api_error_and_fallback() {
        let dir = std::env::temp_dir().join(format!("s1-headers-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();
        std::fs::write(dir.join("asset.txt"), "static-body").unwrap();

        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));

        // (i) ServeDir static asset.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/asset.txt")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_security_headers(&res, "static asset");

        // (ii) API JSON error envelope (401).
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/accounts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_security_headers(&res, "401 API response");
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "UNAUTHORIZED");

        // (iii) API 404 error response (JSON fallback inside /api).
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/no-such-route")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_security_headers(&res, "404 API response");

        // (iv) SPA fallback document served by ServeDir.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/dashboard/finance")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_security_headers(&res, "SPA fallback");
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8(bytes.to_vec())
            .unwrap()
            .contains("spa-shell"));

        std::fs::remove_dir_all(&dir).ok();
    }

    /// Optimization pass (S3): the static serving layer caches by path — the
    /// content-hashed Next.js export under `/_next/static/` is immutable for a
    /// year, every other static response revalidates, and `/api`,
    /// `/health`/`/ready` stay untouched. Conditional requests keep answering
    /// 304 from `ServeDir`'s ETag.
    #[tokio::test]
    async fn static_responses_cache_by_path_and_keep_conditional_requests() {
        let dir = std::env::temp_dir().join(format!("static-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("_next/static/chunks")).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();
        std::fs::write(dir.join("_next/static/chunks/app.js"), "console.log('app')").unwrap();
        std::fs::write(dir.join("asset.txt"), "static-body").unwrap();

        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));

        // (i) Content-hashed build output under `/_next/static/`: immutable.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/_next/static/chunks/app.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            cache_control(&res).as_deref(),
            Some("public, max-age=31536000, immutable")
        );
        let etag = res
            .headers()
            .get(axum::http::header::ETAG)
            .cloned()
            .expect("ServeDir keeps emitting a strong ETag");
        assert!(
            res.headers()
                .get(axum::http::header::LAST_MODIFIED)
                .is_some(),
            "ServeDir keeps emitting Last-Modified"
        );

        // A conditional revalidation still answers 304 and keeps the policy.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/_next/static/chunks/app.js")
                    .header(axum::http::header::IF_NONE_MATCH, etag)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            cache_control(&res).as_deref(),
            Some("public, max-age=31536000, immutable")
        );

        // (ii) The SPA fallback document and non-hashed files revalidate.
        for uri in ["/dashboard/", "/asset.txt"] {
            let res = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            assert_eq!(
                cache_control(&res).as_deref(),
                Some("public, max-age=0, must-revalidate"),
                "{uri}"
            );
        }

        // (iii) Probes and `/api` are not stamped by the static layer.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(cache_control(&res).is_none(), "health must stay unstamped");
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/me")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            cache_control(&res).is_none(),
            "an anonymous /api response keeps its own policy"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn health_stays_at_root_and_spa_fallback_serves_index() {
        let dir = std::env::temp_dir().join(format!("p6-spa-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<html>spa-shell</html>").unwrap();
        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));
        // Health probes stay at the root (never under /api).
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        // Unknown non-API paths fall back to index.html for the SPA router.
        let app = build_router(lazy_state(), Some(dir.to_string_lossy().into_owned()));
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/dashboard/finance")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(String::from_utf8(bytes.to_vec()).unwrap().contains("spa-shell"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // -- S5 (D1) RED: CSRF for cookie-authenticated unsafe requests --

    /// Router with the production `/api` layer stack and no DATABASE_URL: the
    /// credential never resolves, so a CSRF block is distinguishable from the
    /// handler's own answer (401/422/500) without any database access.
    fn csrf_app() -> Router {
        assemble(
            lazy_state(),
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        )
    }

    fn login_request(method: Method) -> axum::http::request::Builder {
        Request::builder()
            .method(method)
            .uri("/api/login")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .header(axum::http::header::HOST, "dashboard.example")
            .header(
                axum::http::header::COOKIE,
                format!("{}={}", auth::middleware::SESSION_COOKIE_NAME, "some-session-token"),
            )
    }

    fn empty_login_body() -> Body {
        Body::from(r#"{"email":"","password":""}"#)
    }

    async fn body_json(res: axum::http::Response<Body>) -> serde_json::Value {
        let bytes = axum::body::to_bytes(res.into_body(), 4 * 1024 * 1024)
            .await
            .expect("read body");
        serde_json::from_slice(&bytes).expect("JSON body")
    }

    #[tokio::test]
    async fn csrf_blocks_a_cookie_authenticated_post_from_a_foreign_origin() {
        let app = csrf_app();
        let res = app
            .oneshot(
                login_request(Method::POST)
                    .header(axum::http::header::ORIGIN, "http://evil.example")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "a cookie-authenticated POST from a foreign origin must be 403"
        );
        let value = body_json(res).await;
        assert_eq!(
            value["error"]["code"], "CSRF_FORBIDDEN",
            "the CSRF rejection needs a JSON error body: {value}"
        );
    }

    #[tokio::test]
    async fn csrf_blocks_cookie_authenticated_patch_and_delete_too() {
        for (method, uri) in [
            (Method::PATCH, "/api/me/preferences"),
            (Method::DELETE, "/api/sessions"),
            (Method::PUT, "/api/me/preferences"),
        ] {
            let app = csrf_app();
            let res = app
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri(uri)
                        .header(axum::http::header::HOST, "dashboard.example")
                        .header(
                            axum::http::header::COOKIE,
                            format!(
                                "{}={}",
                                auth::middleware::SESSION_COOKIE_NAME,
                                "some-session-token"
                            ),
                        )
                        .header(axum::http::header::ORIGIN, "https://evil.example")
                        .body(Body::from("{}"))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "{method} {uri} from a foreign origin must be 403"
            );
        }
    }

    #[tokio::test]
    async fn csrf_allows_a_same_origin_cookie_post() {
        let app = csrf_app();
        let res = app
            .oneshot(
                login_request(Method::POST)
                    .header(axum::http::header::ORIGIN, "http://dashboard.example")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        // The CSRF gate passes; the handler then rejects the empty credentials
        // before any database work.
        assert_eq!(
            res.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "a same-origin cookie POST must reach the handler"
        );
    }

    #[tokio::test]
    async fn csrf_allows_sec_fetch_site_same_origin_without_an_origin_header() {
        let app = csrf_app();
        let res = app
            .oneshot(
                login_request(Method::POST)
                    .header("sec-fetch-site", "same-origin")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "Sec-Fetch-Site: same-origin must satisfy the CSRF gate"
        );
    }

    #[tokio::test]
    async fn csrf_blocks_a_cookie_request_with_neither_origin_nor_sec_fetch_site() {
        let app = csrf_app();
        let res = app
            .oneshot(login_request(Method::POST).body(empty_login_body()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "fail closed: no origin evidence must be rejected"
        );
    }

    #[tokio::test]
    async fn csrf_never_blocks_get_requests() {
        let app = csrf_app();
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/sessions")
                    .header(axum::http::header::HOST, "dashboard.example")
                    .header(
                        axum::http::header::COOKIE,
                        format!(
                            "{}={}",
                            auth::middleware::SESSION_COOKIE_NAME,
                            "some-session-token"
                        ),
                    )
                    .header(axum::http::header::ORIGIN, "http://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_ne!(
            res.status(),
            StatusCode::FORBIDDEN,
            "GET is never blocked by the CSRF check"
        );
    }

    #[tokio::test]
    async fn csrf_leaves_bearer_requests_alone() {
        // D1: the check is about cookie authentication. An Authorization header
        // (MCP/API tokens included) skips it entirely, while the same request
        // with only the cookie is rejected. Round 10 (S4): `/api/login` has its
        // own origin gate independent of bearer auth, so this cookie-CSRF test
        // uses a normal mutating API route.
        let app = csrf_app();
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::HOST, "dashboard.example")
                    .header(
                        axum::http::header::COOKIE,
                        format!(
                            "{}={}",
                            auth::middleware::SESSION_COOKIE_NAME,
                            "some-session-token"
                        ),
                    )
                    .header(axum::http::header::AUTHORIZATION, "Bearer pd_api_token")
                    .header(axum::http::header::ORIGIN, "http://evil.example")
                    .body(Body::from(r#"{"name":"c","kind":"finance"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_ne!(
            res.status(),
            StatusCode::FORBIDDEN,
            "a bearer request must not be subject to the cookie CSRF check"
        );
        let app = csrf_app();
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::HOST, "dashboard.example")
                    .header(
                        axum::http::header::COOKIE,
                        format!(
                            "{}={}",
                            auth::middleware::SESSION_COOKIE_NAME,
                            "some-session-token"
                        ),
                    )
                    .header(axum::http::header::ORIGIN, "http://evil.example")
                    .body(Body::from(r#"{"name":"c","kind":"finance"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "the same request authenticated by cookie alone is rejected"
        );
    }

    #[tokio::test]
    async fn login_csrf_blocks_cross_origin_requests_without_a_session_cookie() {
        // Round 10 (S4): login CSRF protection does not depend on a cookie.
        // A cross-origin browser POST is rejected 403 before the handler,
        // while a header-less non-browser request still reaches validation.
        let app = csrf_app();
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::ORIGIN, "http://evil.example")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let value = body_json(res).await;
        assert_eq!(value["error"]["code"], "CSRF_FORBIDDEN");

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header("sec-fetch-site", "cross-site")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::HOST, "dashboard.example")
                    .header(axum::http::header::ORIGIN, "http://dashboard.example")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "same-origin browser login must reach handler validation"
        );

        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/login")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "a header-less non-browser login keeps working"
        );
    }

    #[tokio::test]
    async fn csrf_allows_a_same_origin_with_an_explicit_https_scheme() {
        let app = csrf_app();
        let res = app
            .oneshot(
                login_request(Method::POST)
                    .header("x-forwarded-proto", "https")
                    .header(axum::http::header::ORIGIN, "https://dashboard.example")
                    .body(empty_login_body())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn the_session_cookie_authenticates_a_session_only_endpoint() {
        // Real database, real router: the browser credential is the cookie and
        // `/api/sessions` (session-only) must answer 200 with `current: true`.
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!("SKIP the_session_cookie_authenticates_a_session_only_endpoint: no DATABASE_URL");
            return;
        };
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("router-cookie-{}@example.com", uuid::Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("router cookie test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let raw = auth::tokens::generate_token();
        sqlx::query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 hour')",
        )
        .bind(user_id)
        .bind(auth::tokens::hash_token(&raw))
        .execute(&pool)
        .await
        .expect("seed session");

        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/sessions")
                    .header(
                        axum::http::header::COOKIE,
                        format!("{}={raw}", auth::middleware::SESSION_COOKIE_NAME),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = res.status();
        let value = body_json(res).await;
        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
        assert_eq!(status, StatusCode::OK, "body: {value}");
        assert_eq!(
            value[0]["current"], true,
            "the cookie session must be the current one: {value}"
        );
    }

    #[tokio::test]
    async fn bearer_api_token_scopes_are_enforced_on_real_api_routes() {
        // Round 10 (S7): real database + real router. A read-only token can
        // GET /api/tokens but its POST /api/categories is refused with 403
        // INSUFFICIENT_SCOPE before the handler; a read+write token passes the
        // scope gate and the handler creates the category (201).
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!(
                "SKIP bearer_api_token_scopes_are_enforced_on_real_api_routes: no DATABASE_URL"
            );
            return;
        };
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let user_id: uuid::Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("router-scopes-{}@example.com", uuid::Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("router scopes test")
        .fetch_one(&pool)
        .await
        .expect("seed user");

        let read_raw = crate::routes::tokens::mint_raw_token();
        let write_raw = crate::routes::tokens::mint_raw_token();
        for (name, raw, scopes) in [
            ("readonly", &read_raw, serde_json::json!(["read"])),
            (
                "readwrite",
                &write_raw,
                serde_json::json!(["read", "write"]),
            ),
        ] {
            sqlx::query(
                "INSERT INTO api_tokens (user_id, name, token_hash, prefix, scopes, expires_at) VALUES ($1,$2,$3,$4,$5::jsonb, now() + interval '30 days')",
            )
            .bind(user_id)
            .bind(name)
            .bind(auth::tokens::hash_token(raw))
            .bind(crate::routes::tokens::token_prefix(raw))
            .bind(scopes)
            .execute(&pool)
            .await
            .expect("seed scoped api token");
        }

        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );

        // Safe GET: the read-only token is allowed through to the handler.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/tokens")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {read_raw}"),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::OK,
            "read-only GET /api/tokens must be allowed"
        );
        let value = body_json(res).await;
        assert!(
            value
                .as_array()
                .is_some_and(|tokens| tokens
                    .iter()
                    .any(|token| token["scopes"] == serde_json::json!(["read"]))),
            "list must include the read-only token scopes: {value}"
        );

        // Unsafe POST with the read-only token: scope gate rejects before handler.
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {read_raw}"),
                    )
                    .body(Body::from(r#"{"name":"scope-readonly","kind":"finance"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let value = body_json(res).await;
        assert_eq!(value["error"]["code"], "INSUFFICIENT_SCOPE");
        assert_eq!(value["error"]["message"], "Insufficient token scope");

        // Same POST with read+write: not blocked by the scope middleware; the
        // real handler creates the category (201).
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/categories")
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(
                        axum::http::header::AUTHORIZATION,
                        format!("Bearer {write_raw}"),
                    )
                    .body(Body::from(r#"{"name":"scope-readwrite","kind":"finance"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::CREATED,
            "read+write token must pass the scope gate"
        );
        let value = body_json(res).await;
        assert_eq!(value["name"], "scope-readwrite");

        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup user");
    }

    // -- Round 12 (S5): logout bypasses the pre-extraction auth gate --

    fn logout_request(cookie_value: &str) -> Request<Body> {
        Request::builder()
            .method(Method::POST)
            .uri("/api/logout")
            .header(
                axum::http::header::COOKIE,
                format!("{}={cookie_value}", auth::middleware::SESSION_COOKIE_NAME),
            )
            .header("sec-fetch-site", "same-origin")
            .body(Body::empty())
            .expect("logout request")
    }

    fn assert_logout_clears_both_cookie_names(res: &axum::response::Response) {
        let cookies: Vec<String> = res
            .headers()
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .map(|value| value.to_str().expect("ASCII Set-Cookie").to_string())
            .collect();
        assert_eq!(
            cookies.len(),
            2,
            "logout must clear exactly both accepted cookie names: {cookies:?}"
        );
        for name in ["__Host-pd_session=;", "pd_session=;"] {
            let cookie = cookies
                .iter()
                .find(|cookie| cookie.starts_with(name))
                .unwrap_or_else(|| panic!("logout must clear {name}: {cookies:?}"));
            for attribute in [
                "; HttpOnly",
                "; SameSite=Strict",
                "; Path=/",
                "; Max-Age=0",
            ] {
                assert!(
                    cookie.contains(attribute),
                    "{name} clear must keep {attribute}: {cookie}"
                );
            }
        }
        let host_clear = cookies
            .iter()
            .find(|cookie| cookie.starts_with("__Host-pd_session=;"))
            .expect("__Host clear present");
        assert!(
            host_clear.contains("; Secure"),
            "the cleared __Host cookie must keep Secure: {host_clear}"
        );
    }

    #[tokio::test]
    // `COOKIE_SECURE` is process-wide; hold the lock across the router calls.
    #[allow(clippy::await_holding_lock)]
    async fn logout_route_bypasses_gate_and_clears_cookies_for_invalid_deactivated_and_expired_cookies_db() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!(
                "SKIP logout_route_bypasses_gate_and_clears_cookies_for_invalid_deactivated_and_expired_cookies_db: no DATABASE_URL"
            );
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );

        // Invalid credential: the handler (not the gate) returns the generic
        // 401 envelope and still clears both accepted cookie names.
        let res = app
            .clone()
            .oneshot(logout_request("not-a-real-session-token"))
            .await
            .expect("infallible");
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_logout_clears_both_cookie_names(&res);
        let value = body_json(res).await;
        assert_eq!(
            value,
            serde_json::json!({
                "error": {"code": "UNAUTHORIZED", "message": "Invalid credentials"}
            })
        );

        // Deactivated user: same generic 401 plus both cookie deletions.
        let (user_id, raw) = seed_router_session(&pool, "logout-deactivated").await;
        sqlx::query("UPDATE users SET is_active = FALSE WHERE id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("deactivate user");
        let res = app
            .clone()
            .oneshot(logout_request(&raw))
            .await
            .expect("infallible");
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_logout_clears_both_cookie_names(&res);
        let value = body_json(res).await;
        assert_eq!(
            value,
            serde_json::json!({
                "error": {"code": "UNAUTHORIZED", "message": "Invalid credentials"}
            })
        );
        let revoked: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
            "SELECT revoked_at FROM sessions WHERE token_hash = $1",
        )
        .bind(auth::tokens::hash_token(&raw))
        .fetch_one(&pool)
        .await
        .expect("read deactivated session");
        assert!(
            revoked.is_none(),
            "a deactivated user's logout must not revoke the session row"
        );
        cleanup_router_user(&pool, user_id).await;

        // Expired session of an active owner keeps the existing idempotent
        // logout behavior (204, revoked=false) but must still clear both
        // accepted cookies instead of being intercepted by the gate.
        let (expired_user, expired_raw) = seed_router_session(&pool, "logout-expired").await;
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 hour' WHERE token_hash = $1",
        )
        .bind(auth::tokens::hash_token(&expired_raw))
        .execute(&pool)
        .await
        .expect("expire session");
        let res = app
            .clone()
            .oneshot(logout_request(&expired_raw))
            .await
            .expect("infallible");
        assert_eq!(
            res.status(),
            StatusCode::NO_CONTENT,
            "logout of an expired active-owner session remains idempotent 204"
        );
        assert_logout_clears_both_cookie_names(&res);
        sqlx::query("DELETE FROM security_events WHERE user_id = $1")
            .bind(expired_user)
            .execute(&pool)
            .await
            .expect("cleanup expired events");
        cleanup_router_user(&pool, expired_user).await;
    }

    #[tokio::test]
    // `COOKIE_SECURE` is process-wide; hold the lock across the router calls.
    #[allow(clippy::await_holding_lock)]
    async fn logout_route_bypasses_gate_revokes_and_clears_cookies_for_active_session_db() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!(
                "SKIP logout_route_bypasses_gate_revokes_and_clears_cookies_for_active_session_db: no DATABASE_URL"
            );
            return;
        };
        let _guard = crate::config::cookie_env_test_lock();
        let _env = crate::config::CookieSecureEnv::set(Some("true"));
        let pool = sqlx::PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let (user_id, raw) = seed_router_session(&pool, "logout-active").await;
        let app = assemble(
            AppState {
                pool: pool.clone(),
                session_ttl_hours: 24,
                rate_limiter: Arc::new(auth::rate_limit::LoginRateLimiter::new()),
            },
            None,
            api_routes(),
            Duration::from_secs(15),
            api_limiter(600),
        );

        let res = app
            .oneshot(logout_request(&raw))
            .await
            .expect("infallible");
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_logout_clears_both_cookie_names(&res);
        let revoked: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
            "SELECT revoked_at FROM sessions WHERE token_hash = $1",
        )
        .bind(auth::tokens::hash_token(&raw))
        .fetch_one(&pool)
        .await
        .expect("read active session");
        assert!(
            revoked.is_some(),
            "logout of an active session must revoke the session row"
        );
        sqlx::query("DELETE FROM security_events WHERE user_id = $1")
            .bind(user_id)
            .execute(&pool)
            .await
            .expect("cleanup logout events");
        cleanup_router_user(&pool, user_id).await;
    }
}

#[cfg(test)]
mod create_user_password_tests {
    use super::resolve_create_user_password;

    /// S8 (round 3): one rule, one message. Blank/whitespace-only and
    /// too-short are the same rejection text (the spec lists this exact
    /// string for both cases), so the operator never has to reconcile two
    /// descriptions of one rule.
    const REQUIRED: &str = "a password of at least 12 characters is required: set PERSONAL_DASHBOARD_NEW_USER_PASSWORD or pipe it on stdin";

    #[test]
    fn prefers_the_environment_and_trims_the_newline() {
        assert_eq!(
            resolve_create_user_password(
                Some("s3cret-env-password\n".to_string()),
                Some("otra-que-no-importa".to_string())
            )
            .unwrap(),
            "s3cret-env-password"
        );
        // Precedence is unchanged: a too-short environment value is a
        // rejection, never a silent fallback to a valid stdin line.
        assert_eq!(
            resolve_create_user_password(
                Some("short\n".to_string()),
                Some("stdin-value-ok".to_string())
            ),
            Err(REQUIRED)
        );
    }

    #[test]
    fn falls_back_to_stdin() {
        assert_eq!(
            resolve_create_user_password(None, Some("desde-stdin-ok\r\n".to_string())).unwrap(),
            "desde-stdin-ok"
        );
        assert_eq!(
            resolve_create_user_password(Some("   ".to_string()), Some("x".to_string())),
            Err(REQUIRED),
            "a blank environment value still falls through to stdin"
        );
    }

    #[test]
    fn refuses_a_password_shorter_than_twelve_characters() {
        assert_eq!(
            resolve_create_user_password(Some("once chars".to_string()), None),
            Err(REQUIRED),
            "10 characters must be rejected"
        );
        assert_eq!(
            resolve_create_user_password(None, Some("eleven char\n".to_string())),
            Err(REQUIRED),
            "11 characters must be rejected"
        );
    }

    #[test]
    fn refuses_a_blank_or_whitespace_only_password() {
        assert_eq!(resolve_create_user_password(None, None), Err(REQUIRED));
        assert_eq!(
            resolve_create_user_password(Some(String::new()), Some("\n".to_string())),
            Err(REQUIRED)
        );
        assert_eq!(
            resolve_create_user_password(Some("            ".to_string()), None),
            Err(REQUIRED),
            "twelve spaces are long enough but still not a password"
        );
        assert_eq!(
            resolve_create_user_password(Some("   ".to_string()), Some("short".to_string())),
            Err(REQUIRED),
            "whitespace-only must be refused, not trimmed into a one-char password"
        );
    }

    #[test]
    fn accepts_a_password_of_exactly_twelve_characters() {
        assert_eq!(
            resolve_create_user_password(Some("doce chars!!".to_string()), None).unwrap(),
            "doce chars!!"
        );
        assert_eq!(
            resolve_create_user_password(None, Some("doce chars!!\r\n".to_string())).unwrap(),
            "doce chars!!"
        );
    }
}

/// B1: the production log filter must never silently drop the `security`
/// audit target. `EnvFilter::from_default_env()` defaulted to ERROR, so every
/// `security` INFO/WARN event (login, throttle, logout, token lifecycle)
/// disappeared unless an operator set `RUST_LOG`.
#[cfg(test)]
mod log_filter_tests {
    use super::log_filter_from;
    use std::sync::{Arc, Mutex};
    use tracing_subscriber::EnvFilter;

    #[derive(Clone, Default)]
    struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for CapturedLogs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .expect("log buffer lock")
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl CapturedLogs {
        fn contents(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().expect("log buffer lock")).to_string()
        }
    }

    /// What reached the sink for one INFO and one WARN event on the `security`
    /// target, through a subscriber built from the real production filter.
    fn security_output(filter: EnvFilter) -> (bool, bool) {
        // Keep the process-wide max-level hint at INFO while parallel tests
        // install and drop their scoped capture subscribers.
        crate::auth::security_events::install_test_log_floor();
        let sink = CapturedLogs::default();
        let writer = sink.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .with_env_filter(filter)
            .finish();
        // Thread-local dispatch: parallel tests never share this subscriber and
        // no global subscriber is installed (main() is never called here).
        let _guard = tracing::subscriber::set_default(subscriber);
        tracing::info!(target: "security", event = "login.success", "probe info");
        tracing::warn!(target: "security", event = "login.throttled", "probe warn");
        let captured = sink.contents();
        (
            captured.contains("login.success"),
            captured.contains("login.throttled"),
        )
    }

    #[test]
    fn missing_rust_log_keeps_security_events_visible() {
        assert_eq!(
            security_output(log_filter_from(None)),
            (true, true),
            "without RUST_LOG the scoped default must admit security info+warn"
        );
    }

    #[test]
    fn blank_rust_log_is_treated_as_absent() {
        assert_eq!(
            security_output(log_filter_from(Some("   "))),
            (true, true),
            "a blank RUST_LOG is not an operator setting"
        );
    }

    #[test]
    fn explicit_operator_filters_are_respected() {
        // Explicit configuration always wins, including levels that hide
        // security events again; the default must never override it.
        assert_eq!(security_output(log_filter_from(Some("error"))), (false, false));
        assert_eq!(security_output(log_filter_from(Some("warn"))), (false, true));
        assert_eq!(
            security_output(log_filter_from(Some("security=info"))),
            (true, true)
        );
        assert_eq!(
            security_output(log_filter_from(Some("security=debug"))),
            (true, true)
        );
        // A directive for another target only: unmatched targets keep the
        // builder default (ERROR), so security stays disabled by choice.
        assert_eq!(
            security_output(log_filter_from(Some("sqlx=debug"))),
            (false, false)
        );
    }
}
