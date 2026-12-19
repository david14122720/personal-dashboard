/**
 * API client: base URL, cookie-backed session, and single-flight 401 handling
 * (redirect once).
 *
 * S5: the browser session lives in the HttpOnly `pd_session` cookie set by
 * `POST /login`. This module never stores a session credential in JS and never
 * sends an `Authorization` header for the browser session; the browser attaches
 * the cookie itself on same-origin requests. Personal API tokens (`pd_...`) are
 * a separate credential and are never used by this client.
 *
 * Money coercion lives in `lib/api/money.ts` — this module never parses
 * decimal strings itself; callers coerce at the boundary only.
 */

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Server codes whose messages are written in Spanish and may be shown to the
 * user as-is; every other code (NOT_FOUND, INTERNAL_ERROR, UNAUTHORIZED,
 * REQUEST_FAILED) falls back to the caller's Spanish copy. */
export const SPANISH_SERVER_CODES = new Set(["VALIDATION_ERROR", "CONFLICT"]);

/** Return the server's Spanish message for a gated ApiError, else `fallback`. */
export function serverMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && SPANISH_SERVER_CODES.has(err.code) && err.message) {
    return err.message;
  }
  return fallback;
}

/** Base prefix for every API call.
 *
 * S3c: only a root-relative prefix is honoured. The shipped CSP pins
 * `connect-src 'self'` and the backend's CSRF defence requires same-origin
 * requests, so an absolute `NEXT_PUBLIC_API_URL` can only produce requests the
 * browser blocks (or sends to an origin that has no session cookie).
 *
 * S12 (review finding L1): `startsWith("/")` alone is not enough, because the
 * WHATWG parser can normalize an accepted-looking value into an off-origin
 * target — `\` is a path separator for special schemes (`/\evil.com` parses as
 * `//evil.com`) and tab/CR/LF are stripped from the input before parsing, so
 * `/<TAB>/evil.com` also parses as `//evil.com`. Every such shape, every
 * protocol-relative value, any absolute URL (even a same-origin one), and any
 * value carrying control or whitespace characters falls back to the
 * same-origin `/api` prefix. */
export function apiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL;
  if (!configured || !isSameOriginPathPrefix(configured)) {
    return "/api";
  }
  // A trailing slash would make the request path `//login`, which some proxies
  // treat as protocol-relative.
  const trimmed = configured.replace(/\/+$/, "");
  return trimmed === "" ? "/api" : trimmed;
}

/** Fixed origin used only to resolve a candidate base path. A valid base is a
 * root-relative path, so it must resolve to exactly this origin; the sentinel
 * is a bare `https` origin with no port, so `URL.origin` serializes it
 * verbatim. */
const API_BASE_SENTINEL = "https://same-origin.invalid";

/** `true` when `value` carries a character that a URL parser drops or
 * reinterprets: ASCII tab/CR/LF are removed from the input before parsing,
 * other C0 controls and DEL/C1 controls are invalid in a path, ASCII space is
 * not part of a configured prefix, and a backslash is a path separator for
 * special schemes. */
function hasUnsafeBaseChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || char === "\\") return true;
  }
  return false;
}

/** `true` when `value` is a same-origin root-relative path prefix: exactly one
 * leading `/`, no character the parser strips or reinterprets, and a parse
 * against `API_BASE_SENTINEL` that keeps the sentinel origin and leaves a
 * plain path (no query, no fragment, no `//`-leading normalized pathname that
 * would serialize protocol-relative when used as a prefix). */
function isSameOriginPathPrefix(value: string): boolean {
  // `//` is protocol-relative: it names another origin, not a local path.
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (hasUnsafeBaseChar(value)) return false;

  let parsed: URL;
  try {
    parsed = new URL(value, API_BASE_SENTINEL);
  } catch {
    return false;
  }
  // Control-character and backslash forms above are already rejected; this
  // catches whatever the parser normalizes off-origin before the explicit
  // checks see it, and keeps the guard meaningful if those checks are ever
  // relaxed.
  if (parsed.origin !== API_BASE_SENTINEL) return false;
  // A query or fragment would be appended before the request path, and a
  // pathname starting with `//` (e.g. from `/api/../..//host`) is exactly the
  // protocol-relative shape this gate exists to reject.
  if (parsed.search !== "" || parsed.hash !== "") return false;
  if (parsed.pathname.startsWith("//")) return false;
  return true;
}

/** Single-flight guard: concurrent 401s trigger exactly one redirect. */
let redirectInFlight = false;

/**
 * Navigation seam for the login redirect. Defaults to a full-page
 * `location.assign` (correct for a static export with no server router);
 * callers may inject a client-side router navigation instead.
 */
let navigateToLogin: (url: string) => void = (url) => {
  if (typeof window !== "undefined") {
    window.location.assign(url);
  }
};

export function setLoginNavigator(fn: (url: string) => void): void {
  navigateToLogin = fn;
}

export function resetLoginNavigator(): void {
  navigateToLogin = (url) => {
    if (typeof window !== "undefined") {
      window.location.assign(url);
    }
  };
}

export function resetAuthRedirectForTests(): void {
  redirectInFlight = false;
  resetLoginNavigator();
}

function loginPath(): string {
  return "/login/";
}

/** Exact paths that render the login screen. A prefix test (`startsWith`)
 * would also exempt `/login-anything`, leaving a real expiry unredirected. */
const LOGIN_PATHS = new Set(["/login", "/login/"]);

/** True when the browser is already on the login route. Re-assigning
 * `/login/` from `/login/` would reload the page forever, so a 401 raised by
 * the login page's own session probe navigates nowhere. */
function alreadyOnLoginPath(): boolean {
  return typeof window !== "undefined" && LOGIN_PATHS.has(window.location.pathname);
}

export function handleUnauthorized(): void {
  if (redirectInFlight) return;
  // A 401 on the login route is the probe's expected answer: navigate nowhere
  // and latch nothing, so a later real expiry in this tab still redirects.
  if (alreadyOnLoginPath()) return;
  redirectInFlight = true;
  navigateToLogin(loginPath());
}

/** `POST /login` success (S5): the session token never reaches JS, it only
 * arrives in the HttpOnly `pd_session` cookie. */
export interface LoginSuccessResponse {
  expires_at: string;
}

/** `POST /login` challenge for an MFA-enabled account (S8): no session cookie
 * is set yet; `POST /login/mfa` must complete the challenge. */
export interface LoginMfaChallengeResponse {
  mfa_required: true;
  challenge_token: string;
}

export type LoginResponse = LoginSuccessResponse | LoginMfaChallengeResponse;

export function isMfaChallenge(res: LoginResponse): res is LoginMfaChallengeResponse {
  return "mfa_required" in res && res.mfa_required === true;
}

/**
 * Authenticate. `rememberMe` widens the server-side session TTL to 72h; the
 * default keeps the configured 24h. The `pd_session` cookie is stored by the
 * browser from the response headers — nothing is persisted by this module.
 *
 * Login endpoints deliberately use raw `fetch`, not `apiFetch`: a 401 here is
 * bad credentials (or a bad MFA code), not an expired session, so it must not
 * trigger the global 401 redirect loop.
 */
export async function login(
  email: string,
  password: string,
  rememberMe = false,
): Promise<LoginResponse> {
  const res = await fetch(`${apiBaseUrl()}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, remember_me: rememberMe }),
  });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as LoginResponse;
}

/**
 * Complete an MFA login challenge (`POST /login/mfa`, S8). Accepts a TOTP code
 * or a single-use recovery code. Like `login`, this uses raw `fetch` so a 401
 * (generic invalid code) never triggers the global session-expiry redirect.
 */
export async function loginMfa(
  challengeToken: string,
  code: string,
): Promise<LoginSuccessResponse> {
  const res = await fetch(`${apiBaseUrl()}/login/mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ challenge_token: challengeToken, code }),
  });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as LoginSuccessResponse;
}

/** How long `logout` waits for the server to revoke the session before
 * navigating anyway: a slow or unreachable backend must not trap the user. */
export const LOGOUT_TIMEOUT_MS = 3000;

/** Logout outcome. `revoked: false` means the server did not confirm the
 * revocation (network failure or timeout); the flow still leaves for /login/,
 * and a successful revoke clears the cookie in its `Set-Cookie` response. */
export interface LogoutResult {
  revoked: boolean;
}

/**
 * End the session. The server revoke request is awaited (bounded by
 * `LOGOUT_TIMEOUT_MS`) before navigating, so a cancelled navigation cannot
 * leave the session cookie usable until it expires. The credential itself is
 * carried by the cookie, never by JS; a failed revoke can still be remediated
 * from the sessions page.
 */
export async function logout(): Promise<LogoutResult> {
  let revoked = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGOUT_TIMEOUT_MS);
  try {
    const res = await fetch(`${apiBaseUrl()}/logout`, {
      method: "POST",
      signal: controller.signal,
    });
    revoked = res.ok;
  } catch {
    revoked = false;
  } finally {
    clearTimeout(timer);
  }
  navigateToLogin(loginPath());
  return { revoked };
}

/** How long the session probe (`GET /me`) may take before it is treated as a
 * failure. A hung request must not park the dashboard placeholder forever, so
 * the probe aborts itself and resolves false once this bound elapses. */
export const SESSION_PROBE_TIMEOUT_MS = 8000;

/** Cookie-backed session probe (S5). `GET /me` succeeds only when the
 * `pd_session` cookie resolves to a live session, in which case the parsed
 * payload is returned so a caller can reuse it (S6 seeds the dashboard's
 * preferences cache with this exact body, so a navigation pays one request
 * instead of two). A 401 already triggers the single-flight login redirect
 * inside `apiFetch`; a transient failure (network/5xx) or a probe that
 * outlives `SESSION_PROBE_TIMEOUT_MS` (S9) resolves `null` instead of
 * redirecting, so the caller sees a failed probe instead of a request that
 * never answers. Each call owns its controller, so one timeout never aborts a
 * later probe. */
export async function probeSession(): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_PROBE_TIMEOUT_MS);
  try {
    return await apiGet<unknown>("/me", { signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Boolean session probe (S5). Thin wrapper over `probeSession`, so the abort
 * bound, the central 401 redirect and the payload are shared with every
 * caller; callers that only need "is there a live session" keep using this.
 * A `200` carrying a JSON `null` body also reads as no session, because there
 * is no identity to consume. */
export async function checkSession(): Promise<boolean> {
  return (await probeSession()) !== null;
}

export async function toApiError(res: Response): Promise<ApiError> {
  let code = "REQUEST_FAILED";
  let message = `Request failed with status ${res.status}`;
  try {
    const body = (await res.json()) as {
      code?: string;
      message?: string;
      error?: { code?: string; message?: string };
    };
    code = body.code ?? body.error?.code ?? code;
    message = body.message ?? body.error?.message ?? message;
  } catch {
    // Non-JSON error body: keep the status-derived defaults.
  }
  return new ApiError(res.status, code, message);
}

/**
 * Session fetch. Uses the browser's default same-origin credentials (the
 * `pd_session` cookie is attached by the browser) and never sets an
 * `Authorization` header; on 401 it single-flights to /login.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${apiBaseUrl()}${path}`, init);
  if (res.status === 401) {
    handleUnauthorized();
    throw new ApiError(401, "UNAUTHORIZED", "Session expired. Redirecting to login.");
  }
  return res;
}

export async function apiGet<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, { ...init, method: "GET" });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as T;
}

/**
 * Authenticated POST with a JSON body. Reuses `apiFetch` (cookie credentials
 * + single-flight 401) and `toApiError` for failures. Money travels as
 * decimal strings; this helper never coerces amounts.
 */
export async function apiPost<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await apiFetch(path, { ...init, method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as T;
}

/**
 * Authenticated PATCH with a JSON body. Mirrors `apiPost` (cookie credentials
 * + single-flight 401 via `apiFetch`, `toApiError` for failures). Used for
 * `PATCH /me/preferences { dashboard_layout }`. Money travels as decimal
 * strings; this helper never coerces amounts.
 */
export async function apiPatch<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await apiFetch(path, { ...init, method: "PATCH", headers, body: JSON.stringify(body) });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as T;
}

/**
 * Authenticated PUT with a JSON body. Mirrors `apiPost`/`apiPatch` (cookie
 * credentials + single-flight 401 via `apiFetch`, `toApiError` for failures).
 * Used by the exercise session set log (`PUT /exercise/sessions/{id}/sets`).
 */
export async function apiPut<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await apiFetch(path, { ...init, method: "PUT", headers, body: JSON.stringify(body) });
  if (!res.ok) {
    throw await toApiError(res);
  }
  return (await res.json()) as T;
}

/**
 * Authenticated DELETE. Reuses `apiFetch` + `toApiError`. A 204 (no content)
 * resolves to void without parsing a body.
 */
export async function apiDelete(path: string, init: RequestInit = {}): Promise<void> {
  const res = await apiFetch(path, { ...init, method: "DELETE" });
  if (!res.ok) {
    throw await toApiError(res);
  }
}
