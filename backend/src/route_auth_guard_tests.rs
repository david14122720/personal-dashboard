//! Guard for the per-handler authentication convention (hardening round 5, S5).
//!
//! Authentication here is applied by each handler, not by a layer or an
//! extractor: every handler opens with `require_user_id` or
//! `require_session_user_id`. That holds today, but it holds by convention,
//! so a new route that forgets the call would ship unauthenticated and no
//! test would notice.
//!
//! This module reads the registrations out of `src/main.rs` instead of listing
//! them by hand, so a new route is covered the moment it is mounted. Two
//! independent assertions:
//!
//! 1. **Static**: every handler mounted on the API router, except the two
//!    documented public ones, authenticates through one of the two shipped
//!    shapes: a shared helper, or bearer extraction plus the token resolver.
//! 2. **Dynamic**: no mounted route answers any unauthenticated request with a
//!    2xx, whatever its method or body contract.
//!
//! Both are needed. The static one catches the forgotten call even when body
//! extraction would fail first (which is exactly how a 400 can mask a missing
//! check), and the dynamic one catches a route that serves data to anyone.

use std::collections::BTreeSet;

use axum::{
    body::Body,
    http::{Method, Request},
};
use tower::ServiceExt;

use crate::state::AppState;

/// The only routes that may answer without a credential: login issues one and
/// logout clears it, so both must work with an expired or absent session.
const PUBLIC_HANDLERS: &[&str] = &["login_handler", "logout_handler"];

/// Test-only helpers used to prove layer placement, not part of the surface.
const TEST_ONLY_PREFIX: &str = "/__test__";

fn repo_file(relative: &str) -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|err| panic!("cannot read {path:?}: {err}"))
}

/// The body of `fn api_routes()`, which is where every API route is mounted.
fn api_router_source(main_rs: &str) -> &str {
    let start = main_rs
        .find("fn api_routes()")
        .expect("api_routes must exist in main.rs");
    let rest = &main_rs[start..];
    let end = rest
        .find("\n}\n")
        .expect("api_routes must have a closing brace at column 0");
    &rest[..end]
}

struct MountedRoute {
    path: String,
    methods: Vec<Method>,
    /// `(module, handler)` pairs this route names, e.g. `("accounts",
    /// "list_accounts_handler")`, read from the registration itself so no
    /// global search can drift onto a comment.
    handlers: Vec<(String, String)>,
}

/// Every `.route("/path", ...)` call in the API router, with the methods and
/// the handlers it names.
fn mounted_routes(source: &str) -> Vec<MountedRoute> {
    let stripped = without_line_comments(source);
    let source = stripped.as_str();
    let mut routes = Vec::new();
    let mut cursor = 0usize;

    while let Some(found) = source[cursor..].find(".route(") {
        let call_start = cursor + found + ".route(".len() - 1;
        let call_end = closing_paren(source, call_start);
        let call = &source[call_start..=call_end];

        let path = quoted_string(call);
        let mut methods = Vec::new();
        for (token, method) in [
            ("get(", Method::GET),
            ("post(", Method::POST),
            ("patch(", Method::PATCH),
            ("delete(", Method::DELETE),
            ("put(", Method::PUT),
        ] {
            if call.contains(token) {
                methods.push(method);
            }
        }
        let mut handlers = BTreeSet::new();
        for part in call.split("routes::").skip(1) {
            let mut pieces = part.splitn(2, "::");
            let module = leading_ident(pieces.next().unwrap_or_default());
            let handler = leading_ident(pieces.next().unwrap_or_default());
            if !module.is_empty() && !handler.is_empty() {
                handlers.insert((module, handler));
            }
        }

        routes.push(MountedRoute {
            path,
            methods,
            handlers: handlers.into_iter().collect(),
        });
        cursor = call_end + 1;
    }

    routes
        .into_iter()
        .filter(|route| !route.path.starts_with(TEST_ONLY_PREFIX))
        .collect()
}

/// Index of the `)` that closes the `(` at `open`.
fn closing_paren(source: &str, open: usize) -> usize {
    let mut depth = 0usize;
    let mut in_string = false;
    for (offset, ch) in source[open..].char_indices() {
        match ch {
            '"' => in_string = !in_string,
            '(' if !in_string => depth += 1,
            ')' if !in_string => {
                depth -= 1;
                if depth == 0 {
                    return open + offset;
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced parentheses in a route registration");
}

/// The first quoted string inside `slice` (the route path).
fn quoted_string(slice: &str) -> String {
    let start = slice.find('"').expect("a route always names a path") + 1;
    let rest = &slice[start..];
    let end = rest.find('"').expect("a route path is closed");
    rest[..end].to_string()
}

fn leading_ident(text: &str) -> String {
    text.chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect()
}

/// Drop `//` comments so a route or method mentioned in prose is never read as
/// a registration.
fn without_line_comments(source: &str) -> String {
    source
        .lines()
        .map(|line| match line.find("//") {
            Some(at) => &line[..at],
            None => line,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The body of `pub async fn <name>` in `source`, up to the next item.
fn handler_body<'a>(source: &'a str, name: &str) -> Option<&'a str> {
    let needle = format!("pub async fn {name}(");
    let start = source.find(&needle)?;
    let rest = &source[start..];
    let end = rest
        .find("\npub async fn ")
        .or_else(|| rest.find("\npub fn "))
        .or_else(|| rest.find("\n#[cfg(test)]"))
        .unwrap_or(rest.len());
    Some(&rest[..end])
}

fn calls_an_auth_helper(body: &str) -> bool {
    // Two accepted shapes: the shared helpers, and the token-management
    // handlers that authenticate an API-token credential inline (bearer
    // extraction that answers 401 when absent, then the resolver).
    let shared = body.contains("require_user_id(") || body.contains("require_session_user_id(");
    let api_token = body.contains("extract_bearer(") && body.contains("resolve_token_user_id(");
    shared || api_token
}

#[test]
fn every_non_public_handler_authenticates_before_it_works() {
    let main_rs = repo_file("src/main.rs");
    let routes = mounted_routes(api_router_source(&main_rs));

    // A parse that silently found nothing would make this test vacuous.
    assert!(
        routes.len() >= 25,
        "expected the API surface to mount at least 25 routes, parsed {}",
        routes.len()
    );

    let mut failures = Vec::new();
    let mut checked = 0usize;
    for route in &routes {
        for (module, handler) in &route.handlers {
            if PUBLIC_HANDLERS.contains(&handler.as_str()) {
                continue;
            }
            let source = repo_file(&format!("src/routes/{module}.rs"));
            let body = handler_body(&source, handler).unwrap_or_else(|| {
                panic!("handler {handler} has no definition in src/routes/{module}.rs")
            });
            checked += 1;
            if !calls_an_auth_helper(body) {
                failures.push(format!("{} {handler} ({module})", route.path));
            }
        }
    }

    assert!(checked >= 25, "expected to inspect at least 25 handlers, inspected {checked}");
    assert!(
        failures.is_empty(),
        "these handlers never call the authentication helper: {failures:?}"
    );
}

fn lazy_state() -> AppState {
    use std::sync::Arc;
    AppState {
        pool: sqlx::PgPool::connect_lazy("postgres://localhost:1/unused")
            .expect("lazy pool construction must succeed"),
        session_ttl_hours: 24,
        rate_limiter: Arc::new(crate::auth::rate_limit::LoginRateLimiter::new()),
    }
}

fn request_for(method: &Method, path: &str) -> Request<Body> {    // Handlers that take a path id extract it before they authenticate, so the
    // probe must present a value that parses, otherwise a 400 would hide the
    // answer this test is asking about.
    let concrete: String = path
        .split('/')
        .map(|segment| {
            if segment.starts_with('{') {
                "3f2504e0-4f89-41d3-9a0c-0305e82c3301"
            } else {
                segment
            }
        })
        .collect::<Vec<_>>()
        .join("/");

    let mut builder = Request::builder()
        .method(method.clone())
        .uri(format!("/api{concrete}"));
    if matches!(*method, Method::POST | Method::PATCH | Method::PUT) {
        builder = builder.header("content-type", "application/json");
        builder.body(Body::from("{}")).expect("request must build")
    } else {
        builder.body(Body::empty()).expect("request must build")
    }
}

#[tokio::test]
async fn no_route_answers_an_unauthenticated_request() {
    let main_rs = repo_file("src/main.rs");
    let routes = mounted_routes(api_router_source(&main_rs));
    let app = crate::build_router(lazy_state(), None);

    let mut served = Vec::new();
    for route in &routes {
        let public = route
            .handlers
            .iter()
            .any(|(_, handler)| PUBLIC_HANDLERS.contains(&handler.as_str()));
        if public {
            continue;
        }
        for method in &route.methods {
            let response = app
                .clone()
                .oneshot(request_for(method, &route.path))
                .await
                .expect("the router must answer");
            if response.status().is_success() {
                served.push(format!("{method} {} -> {}", route.path, response.status()));
            }
        }
    }

    assert!(
        served.is_empty(),
        "these routes served an unauthenticated request: {served:?}"
    );
}
