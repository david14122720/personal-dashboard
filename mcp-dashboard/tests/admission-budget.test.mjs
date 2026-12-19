// Behavior tests for the /mcp admission budget (hardening round 4, spec S2).
//
// The gate answers 429 before the credential validator runs, so a hostile
// source cannot spend the backend's shared /api budget or open sessions with
// random bearers. Assertions go through the public HTTP surface a real MCP
// client uses, plus a direct unit test of the bounded limiter.

import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../dist/index.js";
import { AdmissionLimiter } from "../dist/admission.js";
import {
  INITIALIZE,
  closeSessions,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

/** Validator that records every credential it was asked to check. */
function countingValidator() {
  const calls = [];
  return {
    calls,
    validate: async (token) => {
      calls.push(token);
      return { token, userId: "u1" };
    },
  };
}

async function boot(t, options = {}) {
  const validator = countingValidator();
  const { app, sessions } = createApp({ validateToken: validator.validate, ...options });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });
  return { base: server.base, sessions, calls: validator.calls };
}

test("S2: the request past the budget answers 429 and never reaches the validator", async (t) => {
  const { base, sessions, calls } = await boot(t, {
    admissionPerWindow: 2,
    admissionWindowMs: 60_000,
  });

  const first = await readResponse(await postRpc(base, { body: INITIALIZE, token: "pd_one" }));
  assert.equal(first.status, 200);
  const second = await readResponse(await postRpc(base, { body: INITIALIZE, token: "pd_two" }));
  assert.equal(second.status, 200);
  assert.equal(calls.length, 2);
  const opened = sessions.ids().length;
  assert.equal(opened, 2, "each admitted initialize opens its own session");

  const refused = await postRpc(base, { body: INITIALIZE, token: "pd_three" });
  assert.equal(refused.status, 429, "over-budget request must be refused");
  assert.ok(refused.headers.get("retry-after"), "the refusal must carry Retry-After");
  assert.equal(calls.length, 2, "a refused request must not reach the credential validator");
  await refused.text();
  assert.equal(
    sessions.ids().length,
    opened,
    "a refused request must not open a session",
  );
});

test("S2: inside the budget the handshake is unchanged", async (t) => {
  const { base, calls } = await boot(t, { admissionPerWindow: 5, admissionWindowMs: 60_000 });

  const first = await readResponse(await postRpc(base, { body: INITIALIZE, token: "pd_one" }));
  assert.equal(first.status, 200);
  assert.ok(first.sessionId, "an admitted initialize still opens a session");
  assert.deepEqual(calls, ["pd_one"]);
});

test("S2: the budget is per source and refills after the window", () => {
  let nowMs = 0;
  const limiter = new AdmissionLimiter({
    perWindow: 2,
    windowMs: 1_000,
    maxKeys: 8,
    now: () => nowMs,
  });

  assert.deepEqual(limiter.admit("192.0.2.10"), { ok: true });
  assert.deepEqual(limiter.admit("192.0.2.10"), { ok: true });
  const refused = limiter.admit("192.0.2.10");
  assert.equal(refused.ok, false);
  assert.ok(refused.retryAfterMs > 0 && refused.retryAfterMs <= 1_000);

  assert.deepEqual(limiter.admit("192.0.2.11"), { ok: true }, "another source keeps its own budget");

  nowMs = 1_000;
  assert.deepEqual(limiter.admit("192.0.2.10"), { ok: true }, "the window refills");
});

test("S2: the limiter stays bounded under distinct sources", () => {
  const limiter = new AdmissionLimiter({
    perWindow: 1,
    windowMs: 60_000,
    maxKeys: 2,
    now: () => 0,
  });

  for (const source of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
    limiter.admit(source);
  }
  assert.equal(limiter.size, 2, "the key table must not grow past its cap");
});

test("S9: admission refusals log at most once per 60 seconds", async (t) => {
  let clock = 0;
  const { base } = await boot(t, {
    admissionPerWindow: 1,
    admissionWindowMs: 60_000,
    now: () => clock,
  });
  const originalError = console.error;
  const refusalLogs = [];
  console.error = (...args) => {
    const message = args.map(String).join(" ");
    if (message.includes("admission refused")) refusalLogs.push(message);
  };
  try {
    const admitted = await readResponse(
      await postRpc(base, { body: INITIALIZE, token: "pd_one" }),
    );
    assert.equal(admitted.status, 200);
    assert.equal(refusalLogs.length, 0, "an admitted request logs no refusal");

    const refusedOnce = await postRpc(base, { body: INITIALIZE, token: "pd_two" });
    assert.equal(refusedOnce.status, 429);
    await refusedOnce.text();
    assert.equal(refusalLogs.length, 1, "the first refusal logs once");

    const refusedTwice = await postRpc(base, { body: INITIALIZE, token: "pd_three" });
    assert.equal(refusedTwice.status, 429);
    await refusedTwice.text();
    assert.equal(
      refusalLogs.length,
      1,
      "a second refusal inside the same 60 s window is not logged again",
    );

    clock += 60_001;
    const refilled = await readResponse(
      await postRpc(base, { body: INITIALIZE, token: "pd_four" }),
    );
    assert.equal(refilled.status, 200, "the admission window refills after 60 s");
    assert.equal(refusalLogs.length, 1, "an admitted request still logs no refusal");

    const refusedAfterWindow = await postRpc(base, {
      body: INITIALIZE,
      token: "pd_five",
    });
    assert.equal(refusedAfterWindow.status, 429);
    await refusedAfterWindow.text();
    assert.equal(
      refusalLogs.length,
      2,
      "the first refusal after the 60 s log window is logged again",
    );
  } finally {
    console.error = originalError;
  }
});
