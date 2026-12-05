import { defineConfig } from "@playwright/test";
import { playwrightOutputDir } from "./lib/e2e-evidence";

/**
 * Smoke suite for the P6 dashboard.
 *
 * The specs run against a locally started backend that serves the static
 * export (`frontend/out`) same-origin and nests the API under `/api`:
 *
 *   1. Build the export:            npm run build            (in frontend/)
 *   2. Start the backend:           STATIC_DIR=$PWD/frontend/out \
 *                                   DATABASE_URL=... PORT=3000 SESSION_TTL_HOURS=24 \
 *                                   ./personal-dashboard-backend
 *   3. Run the live smoke:          E2E_SMOKE_LIVE=1 E2E_USER=... E2E_PASSWORD=... \
 *                                   npm run test:e2e
 *
 * Without `E2E_SMOKE_LIVE=1` every spec skips cleanly (exit 0, reported as
 * skipped) instead of failing against a backend that is not there. This is
 * deliberate: smoke tests must never fake-pass, and must never fail for
 * missing live infrastructure.
 *
 * S6/S12: traces persist request headers and bodies, which include the
 * HttpOnly `pd_session` cookie and the `/api/auth/login` password, so tracing
 * is off outright and never lands inside the checkout.
 *
 * `retries` is 0, but tracing must not depend on that: `trace: "on-first-retry"`
 * becomes active the moment a CLI/env override enables retries, and the trace
 * would be written to `outputDir` - which `playwrightOutputDir()` resolves
 * outside the repository (default:
 * `os.tmpdir()/personal-dashboard-playwright/test-results`). With
 * `trace: "off"` no retry override can record cookies or credentials.
 * `lib/e2e-evidence.test.ts` asserts this value so a config edit cannot
 * silently re-enable tracing.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  outputDir: playwrightOutputDir(),
  fullyParallel: false,
  // The live smoke drives one shared user whose dashboard layout is persisted
  // server-side, so two spec files running concurrently can race on the same
  // layout (a widget hidden by one spec while another re-enables it). Serial
  // execution keeps the smoke deterministic; CI only lists the specs.
  workers: 1,
  retries: 0,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "off",
  },
});
