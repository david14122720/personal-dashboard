pub mod accounts;
pub mod assets;
pub mod categories;
pub mod events;
pub mod goals;
pub mod habits;
pub mod health;
pub mod login;
pub mod logout;
pub mod me;
pub mod movements;
pub mod notes;
pub mod ready;
pub mod sessions;
pub mod subscriptions;
pub mod tasks;
pub mod tokens;

use axum::{
    extract::Request,
    http::{header, HeaderMap, HeaderValue},
    middleware::Next,
    response::Response,
};

use crate::error::AppError;

/// Round 3 (S7): the cache policy carried by every `/api` response that was
/// produced for a request presenting a credential.
pub const PRIVATE_CACHE_CONTROL: &str = "private, no-store";

/// The `Vary` token a cookie-authenticated `/api` response declares next to
/// the policy above.
pub const COOKIE_VARY: &str = "Cookie";

/// Whether the request presents a session cookie under one of the two names
/// the auth seam accepts (`__Host-pd_session`, or `pd_session` under the
/// explicit `COOKIE_SECURE=false` LAN opt-out).
///
/// Round 3 (S7): the cache layer keys on *presented* credentials, not on the
/// handler's verdict. The verdict is only known inside the handler, after the
/// body, the timeout and the database work, while a response that was computed
/// from a credential must never be stored — including the 401, the 404 from
/// the JSON fallback and the 429 from the rate limiter, which is why this
/// predicate is deliberately the conservative one.
pub fn presents_session_cookie(headers: &HeaderMap) -> bool {
    crate::auth::middleware::extract_cookie_session(headers).is_some()
}

/// Round 3 (S7): stamp `Cache-Control: private, no-store` (and
/// `Vary: Cookie`) on the response of a request that presented a credential.
///
/// ## Placement
///
/// This is a `from_fn` middleware over the whole `/api` subtree, installed in
/// **one place** (`main.rs::assemble`, inside the `nest("/api")`) and
/// outermost of the API layers. Consequences of that placement:
///
/// - Every current and future `/api` handler is covered once; no handler has
///   to remember the header, and none can ship without it.
/// - `/health`, `/ready` and the `ServeDir` static export live outside the
///   nest, so they are never stamped — the SPA shell stays CDN-cacheable even
///   though the browser loads it with its session cookie attached.
/// - Being outside the timeout, body-limit, CSRF and rate-limit layers, the
///   responses those layers generate (504, 413/400, 403, 429) are stamped too
///   when the request carried a credential: they are still derived from it.
/// - The app-owned security headers (CSP, `X-Content-Type-Options`, …) are
///   applied later, on the outer assembled router, and use `overriding` only
///   for their own header names, so `Cache-Control` is untouched by them;
///   `CompressionLayer` appends `Vary: accept-encoding` after this layer, so
///   the final `Vary` is the two-token list a client expects.
///
/// ## Why `Vary: Cookie` too
///
/// `no-store` alone is sufficient for a conformant cache: it must not store
/// the response at all, so no other user can be served it. `Vary: Cookie` is
/// the cheap second barrier and a truthful declaration — a cookie-authenticated
/// response does vary by the session cookie — so a cache that honours `Vary`
/// but mis-implements `no-store` still keys per cookie instead of reusing one
/// user's body for another request. It is emitted only where the response
/// really varies by the cookie: bearer (`Authorization`) requests get the
/// policy alone, because RFC 9111 §3.5 already forbids a shared cache from
/// storing their response and no cookie was consulted for them.
///
/// `insert`, not `append`, so a handler that already set `Cache-Control`
/// (`POST /api/login` and `POST /api/tokens` set `no-store`) still emits
/// exactly one value instead of a duplicated header.
pub async fn private_cache_control_middleware(request: Request, next: Next) -> Response {
    let carries_cookie = presents_session_cookie(request.headers());
    // An `Authorization` header counts by presence, exactly as the auth seam
    // decides it (D2): a malformed header still wins over the cookie there.
    let credentialed = carries_cookie
        || crate::auth::middleware::has_authorization_header(request.headers());
    let mut response = next.run(request).await;
    if credentialed {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(PRIVATE_CACHE_CONTROL),
        );
        if carries_cookie {
            response
                .headers_mut()
                .append(header::VARY, HeaderValue::from_static(COOKIE_VARY));
        }
    }
    response
}

/// Read shape of a list endpoint the SPA renders.
///
/// `?shape=brief` returns exactly the fields the browser view reads, so the
/// response carries no field the page cannot use (owner spec S6/S8, acceptance
/// criterion 3). The parameter is absent for every other consumer — the MCP
/// server passes each API response through to the agent — so that contract is
/// untouched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadShape {
    /// Every column the resource serializes (today's response).
    Full,
    /// Only the fields with a frontend read site, measured per endpoint.
    Brief,
}

impl ReadShape {
    pub fn is_brief(self) -> bool {
        matches!(self, ReadShape::Brief)
    }
}

/// Query struct for list endpoints that take nothing but the read shape.
///
/// Unknown query parameters stay ignored here, exactly as these endpoints
/// behaved before the shape existed: only the `shape` value itself is
/// validated by [`parse_read_shape`] (422). A caller that already appends a
/// stray parameter — a cache-buster, for instance — must not start failing.
#[derive(Debug, serde::Deserialize)]
pub struct ShapeQuery {
    pub shape: Option<String>,
}

/// Parse the `shape` query parameter. Absent means [`ReadShape::Full`]; any
/// value other than `brief` is a strict-read 422, never silently ignored.
pub fn parse_read_shape(raw: Option<&str>) -> Result<ReadShape, AppError> {
    match raw {
        None => Ok(ReadShape::Full),
        Some("brief") => Ok(ReadShape::Brief),
        Some(other) => Err(AppError::Validation(format!(
            "shape must be one of: brief (got `{other}`)"
        ))),
    }
}
