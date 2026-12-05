import type { Page } from "@playwright/test";

/** True only when the smoke run targets a live backend. */
export const liveSmoke = process.env.E2E_SMOKE_LIVE === "1";

/**
 * Session cookie set by `POST /api/login` in the fail-closed `Secure` default
 * (round 3, S3). The `__Host-` prefix is only valid with `Secure`, no `Domain`
 * and `Path=/`, and a browser silently drops a prefixed cookie that breaks
 * those rules; the backend therefore falls back to the unprefixed `pd_session`
 * name under the `COOKIE_SECURE=false` LAN opt-out instead of shipping a cookie
 * the browser would discard.
 */
export const SESSION_COOKIE_NAME = "__Host-pd_session";

export function credentials(): { email?: string; password?: string } {
  return { email: process.env.E2E_USER, password: process.env.E2E_PASSWORD };
}

/**
 * Authenticate through the real API (`POST /api/login`). S5: the response sets
 * the HttpOnly session cookie and carries only `{ expires_at }`; the browser
 * context stores the cookie, JS stores nothing. `page.request` shares that
 * cookie jar with the page, so later navigations are already logged in.
 */
export async function loginViaApi(page: Page): Promise<void> {
  const { email, password } = credentials();
  if (!email || !password) {
    throw new Error("Set E2E_USER and E2E_PASSWORD to run the authenticated smoke specs.");
  }
  // Start from an anonymous context so a stale cookie cannot mask a failure.
  await page.context().clearCookies();
  const res = await page.request.post("/api/login", { data: { email, password } });
  if (!res.ok()) {
    throw new Error(`Login API returned ${res.status()} for the smoke user.`);
  }
  const body = (await res.json()) as { expires_at?: string; token?: string };
  if (body.token) {
    throw new Error("Login body still carries a token; S5 expects the session cookie only.");
  }
  const cookies = await page.context().cookies();
  const session = cookies.find((cookie) => cookie.name === SESSION_COOKIE_NAME);
  if (!session) {
    throw new Error(
      `Login API did not set the ${SESSION_COOKIE_NAME} cookie for the browser context.`,
    );
  }
  // The `__Host-` contract (round 3, S3). Chromium enforces the "no Domain"
  // rule itself by rejecting a prefixed cookie that carries one, so the cookie
  // existing already proves that attribute is absent.
  if (!session.secure) {
    throw new Error(`${SESSION_COOKIE_NAME} must be Secure in the default mode.`);
  }
  if (session.path !== "/") {
    throw new Error(`${SESSION_COOKIE_NAME} must use Path=/ (got ${session.path}).`);
  }
  if (!session.httpOnly) {
    throw new Error(`${SESSION_COOKIE_NAME} must stay HttpOnly.`);
  }
}
