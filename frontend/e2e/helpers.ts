import type { Page } from "@playwright/test";

/** True only when the smoke run targets a live backend. */
export const liveSmoke = process.env.E2E_SMOKE_LIVE === "1";

export function credentials(): { email?: string; password?: string } {
  return { email: process.env.E2E_USER, password: process.env.E2E_PASSWORD };
}

/**
 * Authenticate through the real API (`POST /api/login`). S5: the response sets
 * the HttpOnly `pd_session` cookie and carries only `{ expires_at }`; the
 * browser context stores the cookie, JS stores nothing. `page.request` shares
 * that cookie jar with the page, so later navigations are already logged in.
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
    throw new Error("Login body still carries a token; S5 expects the pd_session cookie only.");
  }
  const cookies = await page.context().cookies();
  if (!cookies.some((cookie) => cookie.name === "pd_session")) {
    throw new Error("Login API did not set the pd_session cookie for the browser context.");
  }
}
