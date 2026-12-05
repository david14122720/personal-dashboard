import { test, expect } from "@playwright/test";
import { liveSmoke, credentials, SESSION_COOKIE_NAME } from "./helpers";

test.skip(!liveSmoke, "Set E2E_SMOKE_LIVE=1 with a live backend to run smoke specs.");

test("login with valid credentials redirects to the dashboard", async ({ page }) => {
  const { email, password } = credentials();
  test.skip(!email || !password, "Set E2E_USER and E2E_PASSWORD to run the login smoke.");

  await page.goto("/login/");
  await page.getByLabel("Correo electrónico").fill(email as string);
  // `exact: true` skips the «Mostrar contraseña» toggle, whose aria-label also contains the word.
  await page.getByLabel("Contraseña", { exact: true }).fill(password as string);
  await page.getByRole("button", { name: "Iniciar sesión" }).click();

  await expect(page).toHaveURL(/\/dashboard\/?$/);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  // S5: the session is an HttpOnly cookie set by POST /api/login; no token is
  // readable (or storable) from JS. Round 3 (S3): the Secure default uses the
  // `__Host-` name, whose contract is Secure, Path=/ and no Domain.
  const cookies = await page.context().cookies();
  const session = cookies.find((cookie) => cookie.name === SESSION_COOKIE_NAME);
  expect(session, `session cookie ${SESSION_COOKIE_NAME} set by POST /api/login`).toBeTruthy();
  expect(session?.httpOnly, "session cookie is HttpOnly").toBe(true);
  // Chromium itself rejects a prefixed cookie that carries a Domain, so the
  // cookie existing already proves that attribute is absent; these assertions
  // keep a future attribute edit from silently degrading the prefix contract.
  expect(session?.secure, "session cookie is Secure").toBe(true);
  expect(session?.path, "session cookie uses Path=/").toBe("/");
  expect(session?.sameSite, "session cookie is SameSite=Strict").toBe("Strict");

  const stored = await page.evaluate(() => localStorage.getItem("dashboard-token"));
  expect(stored, "no session token in localStorage").toBeNull();
});
