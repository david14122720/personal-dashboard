// Runtime configuration bounds for the MCP server (hardening round 9, S2c).
//
// `main()` builds its process config from MCP_MAX_SESSIONS, MCP_SESSION_TTL_MS
// and MCP_ADMISSION_PER_MINUTE. Before this change any finite positive number
// was accepted verbatim, so a bad environment value could make session
// retention or the admission budget effectively unbounded. The exported
// parser is the single source of truth for those bounds.

import test from "node:test";
import assert from "node:assert/strict";

import { runtimeConfigFromEnv } from "../dist/index.js";

// Defaults and bounds are written as literals on purpose so the test pins the
// contract instead of mirroring an implementation constant.
test("S2c: missing, malformed and non-positive values fall back to the defaults", () => {
  for (const env of [
    {},
    { MCP_MAX_SESSIONS: "", MCP_SESSION_TTL_MS: "", MCP_ADMISSION_PER_MINUTE: "" },
    { MCP_MAX_SESSIONS: "abc", MCP_SESSION_TTL_MS: "NaN", MCP_ADMISSION_PER_MINUTE: "Infinity" },
    { MCP_MAX_SESSIONS: "0", MCP_SESSION_TTL_MS: "-1", MCP_ADMISSION_PER_MINUTE: "-120" },
  ]) {
    assert.deepEqual(runtimeConfigFromEnv(env), {
      maxSessions: 64,
      ttlMs: 30 * 60 * 1000,
      admissionPerWindow: 120,
      validationPerWindow: 240,
    });
  }
});

test("S2c: valid values inside the bounds are honored", () => {
  assert.deepEqual(
    runtimeConfigFromEnv({
      MCP_MAX_SESSIONS: "128",
      MCP_SESSION_TTL_MS: "60000",
      MCP_ADMISSION_PER_MINUTE: "300",
      MCP_VALIDATION_PER_MINUTE: "200",
    }),
    {
      maxSessions: 128,
      ttlMs: 60_000,
      admissionPerWindow: 300,
      validationPerWindow: 200,
    },
  );
});

test("S2c: out-of-range values are clamped to the documented ceilings and floors", () => {
  assert.deepEqual(
    runtimeConfigFromEnv({
      MCP_MAX_SESSIONS: "999999",
      MCP_SESSION_TTL_MS: "999999999999",
      MCP_ADMISSION_PER_MINUTE: "999999999",
      MCP_VALIDATION_PER_MINUTE: "999999999",
    }),
    {
      maxSessions: 512,
      ttlMs: 86_400_000,
      admissionPerWindow: 10_000,
      validationPerWindow: 480,
    },
  );
  assert.deepEqual(
    runtimeConfigFromEnv({
      MCP_MAX_SESSIONS: "1",
      MCP_SESSION_TTL_MS: "1",
      MCP_ADMISSION_PER_MINUTE: "1",
      MCP_VALIDATION_PER_MINUTE: "1",
    }),
    {
      maxSessions: 1,
      ttlMs: 1_000,
      admissionPerWindow: 1,
      validationPerWindow: 1,
    },
  );
  // Fractional input floors before clamping, so 0.5 never yields a zero cap.
  assert.deepEqual(
    runtimeConfigFromEnv({
      MCP_MAX_SESSIONS: "0.5",
      MCP_SESSION_TTL_MS: "1500.9",
      MCP_ADMISSION_PER_MINUTE: "2.9",
      MCP_VALIDATION_PER_MINUTE: "2.9",
    }),
    { maxSessions: 1, ttlMs: 1_500, admissionPerWindow: 2, validationPerWindow: 2 },
  );
});

test("S5: the default outbound validation budget stays below the backend /api default (600/min)", () => {
  const config = runtimeConfigFromEnv({});
  assert.equal(config.validationPerWindow, 240);
  assert.ok(config.validationPerWindow < 600, "must leave headroom below 600/min");
  // Even the clamped ceiling keeps headroom below the backend default.
  assert.ok(
    runtimeConfigFromEnv({ MCP_VALIDATION_PER_MINUTE: "10000" }).validationPerWindow < 600,
  );
});
