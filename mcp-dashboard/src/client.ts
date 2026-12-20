// Typed fetch wrapper for the personal-dashboard Axum backend.
//
// Auth: POST /api/login { email, password } -> { token, expires_at }.
// Everything else uses `Authorization: Bearer <token>`.
//
// Token resolution is per-request: callers pass the token explicitly
// (taken from the incoming MCP request's `Authorization` header) and it is
// only used after `GET /api/me` validated it (audit F-09, in auth.ts). There
// is no environment fallback and no mutable process-global token state, so a
// request without a credential is never authenticated and concurrent MCP
// clients cannot leak credentials into each other (audit F-10).
//
// Every call is bounded (hardening round 5, spec S2): a backend that accepts
// a connection and then stalls must not park admitted `/mcp` requests, because
// each one holds a socket and a pending promise with no server-side
// cancellation. Undici's own bound is ~300 s, which is not the backend's 15 s.
//
// Env:
//   PERSONAL_DASHBOARD_API_URL default http://localhost:3001/api
//   PERSONAL_DASHBOARD_API_TIMEOUT_MS default 10000, clamped to 15000

const DEFAULT_API_URL = "http://localhost:3001/api";

/** Ceiling for an outbound call: the backend answers `/api` within 15 s. */
export const MAX_API_TIMEOUT_MS = 15_000;
/** Default deadline, comfortably inside the backend's own ceiling. */
export const DEFAULT_API_TIMEOUT_MS = 10_000;

const TIMEOUT_ENV = "PERSONAL_DASHBOARD_API_TIMEOUT_MS";

/**
 * The configured deadline in milliseconds. A value the operator cannot mean
 * (empty, non-numeric, zero, negative, fractional) falls back to the default
 * instead of disabling the bound, and a larger value is clamped to the
 * backend's own timeout so a deadline can never outlive the call it guards.
 */
export function resolveTimeoutMs(): number {
  const raw = process.env[TIMEOUT_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_API_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_API_TIMEOUT_MS;
  return Math.min(parsed, MAX_API_TIMEOUT_MS);
}

/** Explicit per-request token. `undefined` means "send no credential". */
export type RequestToken = string | undefined;

export function getApiBaseUrl(): string {
  const raw = process.env.PERSONAL_DASHBOARD_API_URL?.trim();
  const base = raw && raw.length > 0 ? raw : DEFAULT_API_URL;
  return base.replace(/\/+$/, "");
}

/**
 * The explicit per-request token, or nothing. There is deliberately no
 * environment fallback: an absent header must never authenticate (audit F-10).
 */
export function resolveToken(explicit: RequestToken): string | undefined {
  const t = explicit?.trim();
  return t && t.length > 0 ? t : undefined;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(formatApiError(status, body));
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Surface the backend's structured error message (and code, when present)
 * instead of only the raw JSON body, so an MCP client receives the actionable
 * instruction the API returned (for example a 422 validation message or a 409
 * conflict's corrective hint). Falls back to the raw body for non-JSON or
 * unexpected payloads, preserving the previous error format.
 */
function formatApiError(status: number, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const error = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  const message = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : typeof (parsed as { message?: unknown } | undefined)?.message === "string"
      ? (parsed as { message: string }).message
      : undefined;
  if (message === undefined) return `personal-dashboard API ${status}: ${body}`;
  const code = typeof error?.code === "string" && error.code.length > 0 ? error.code : undefined;
  return `personal-dashboard API ${status}: ${code ? `${code}: ` : ""}${message}`;
}

/**
 * The call did not finish inside its deadline. Distinguished from `ApiError`
 * on purpose: a timeout says nothing about the credential, so `auth.ts` must
 * keep treating it as an undetermined verdict instead of a rejection.
 */
export class ApiTimeoutError extends Error {
  readonly path: string;
  readonly timeoutMs: number;
  constructor(path: string, timeoutMs: number) {
    super(`personal-dashboard API ${path} timed out after ${timeoutMs} ms`);
    this.name = "ApiTimeoutError";
    this.path = path;
    this.timeoutMs = timeoutMs;
  }
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

type FetchInit = {
  method: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  auth?: boolean;
  token?: RequestToken;
};

export function buildPath(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  return qs.length > 0 ? `${path}?${qs}` : path;
}

export async function apiFetch<T>(path: string, init: FetchInit): Promise<T> {
  const url = `${getApiBaseUrl()}${buildPath(path, init.query)}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (init.auth !== false) {
    const token = resolveToken(init.token);
    if (token) headers["Authorization"] = `Bearer ${token}`;
  }
  const timeoutMs = resolveTimeoutMs();
  let res: Response;
  let text: string;
  try {
    // The signal covers the body read too: a stalled body is the same stall.
    res = await fetch(url, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    if (isTimeoutError(err)) throw new ApiTimeoutError(path, timeoutMs);
    throw err;
  }
  if (!res.ok) {
    throw new ApiError(res.status, text.length > 0 ? text : res.statusText);
  }
  if (text.length === 0 || res.status === 204) {
    return undefined as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

export function apiGet<T>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  token?: RequestToken,
): Promise<T> {
  return apiFetch<T>(path, { method: "GET", query, token });
}

export function apiPost<T>(path: string, body?: unknown, token?: RequestToken): Promise<T> {
  return apiFetch<T>(path, { method: "POST", body: body ?? {}, token });
}

export function apiPatch<T>(path: string, body: unknown, token?: RequestToken): Promise<T> {
  return apiFetch<T>(path, { method: "PATCH", body, token });
}

export function apiPut<T>(path: string, body: unknown, token?: RequestToken): Promise<T> {
  return apiFetch<T>(path, { method: "PUT", body, token });
}

export function apiDelete<T>(path: string, token?: RequestToken): Promise<T> {
  return apiFetch<T>(path, { method: "DELETE", token });
}
