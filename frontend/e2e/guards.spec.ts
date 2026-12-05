import { test, expect } from "@playwright/test";
import { liveSmoke } from "./helpers";

test.skip(!liveSmoke, "Set E2E_SMOKE_LIVE=1 with a live backend to run smoke specs.");

for (const route of [
  "/dashboard/",
  "/dashboard/finance/",
  "/dashboard/finance/compare/",
  "/dashboard/habitos/",
  "/dashboard/productivity/",
  "/dashboard/progreso/",
  "/dashboard/reportes/",
  "/dashboard/ajustes/",
  "/dashboard/ajustes/tokens/",
  "/dashboard/ajustes/sesiones/",
]) {
  test(`unauthenticated visit to ${route} guards back to login`, async ({ page }) => {
    await page.goto(route);
    await expect(page).toHaveURL(/\/login\/?/);
    await expect(page.locator("#login-heading")).toBeVisible();
  });
}

/**
 * S3(f): the dashboard routes used to paint the shell before `GET /me`
 * answered, so an anonymous visitor saw the sidebar, the primary nav and the
 * session controls for as long as the probe took. The probe is held open here
 * instead, which makes the pending window observable: only the neutral
 * placeholder may exist until it answers.
 */
test("dashboard chrome stays out of the DOM until the session probe answers", async ({ page }) => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/me", async (route) => {
    await held;
    // The real unauthenticated answer: the central single-flight 401 redirect
    // still has to leave for /login/ once the probe resolves.
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ code: "UNAUTHORIZED", message: "no session" }),
    });
  });

  try {
    await page.goto("/dashboard/");

    // Pending probe: placeholder only, no shell of any kind.
    await expect(page.getByRole("main")).toHaveText("Cargando…");
    await expect(page.locator("#app-sidebar")).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Navegación principal" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cerrar sesión" })).toHaveCount(0);

    release();
    await expect(page).toHaveURL(/\/login\/?/);
    await expect(page.locator("#login-heading")).toBeVisible();
  } finally {
    release();
  }
});
