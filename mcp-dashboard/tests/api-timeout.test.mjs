// Behavior tests for the outbound deadline (hardening round 5, spec S2).
//
// Every fetch the MCP server makes to the backend must be bounded, so a
// backend that accepts a connection and then stalls cannot park admitted
// /mcp requests: each one holds a socket and a pending promise with no
// server-side cancellation. Node's undici default is ~300 s, which is not
// the backend's 15 s API timeout.
//
// Assertions go through the public functions a real request path uses, and
// against real sockets so the deadline is exercised end to end.

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  ApiTimeoutError,
  DEFAULT_API_TIMEOUT_MS,
  MAX_API_TIMEOUT_MS,
  apiGet,
  resolveTimeoutMs,
} from "../dist/client.js";

const TIMEOUT_ENV = "PERSONAL_DASHBOARD_API_TIMEOUT_MS";
const API_URL_ENV = "PERSONAL_DASHBOARD_API_URL";

/** Run `fn` with the given env values, restoring the previous ones after. */
async function withEnv(env, fn) {
  const previous = {};
  for (const key of Object.keys(env)) {
    previous[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Start a server whose handler decides how each request ends. */
async function startBackend(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("resolveTimeoutMs defaults to a bound below the backend API timeout", async () => {
  await withEnv({ [TIMEOUT_ENV]: undefined }, () => {
    assert.equal(resolveTimeoutMs(), DEFAULT_API_TIMEOUT_MS);
    assert.ok(
      DEFAULT_API_TIMEOUT_MS <= MAX_API_TIMEOUT_MS,
      "the default must fit inside the backend's 15 s API timeout",
    );
    assert.equal(MAX_API_TIMEOUT_MS, 15_000);
  });
});

test("resolveTimeoutMs accepts a positive value and clamps it to the backend ceiling", async () => {
  await withEnv({ [TIMEOUT_ENV]: "250" }, () => {
    assert.equal(resolveTimeoutMs(), 250);
  });
  await withEnv({ [TIMEOUT_ENV]: "600000" }, () => {
    assert.equal(resolveTimeoutMs(), MAX_API_TIMEOUT_MS);
  });
});

test("resolveTimeoutMs ignores values the operator cannot mean", async () => {
  for (const raw of ["", "   ", "abc", "0", "-5", "NaN", "12.5"]) {
    await withEnv({ [TIMEOUT_ENV]: raw }, () => {
      assert.equal(resolveTimeoutMs(), DEFAULT_API_TIMEOUT_MS, `raw value ${JSON.stringify(raw)}`);
    });
  }
});

test("a stalled backend rejects with a timeout error instead of hanging", async (t) => {
  const backend = await startBackend(() => {
    // Accept the request and never answer: exactly the stall the deadline is for.
  });
  t.after(() => backend.close());

  await withEnv({ [API_URL_ENV]: backend.url, [TIMEOUT_ENV]: "150" }, async () => {
    const startedAt = Date.now();
    await assert.rejects(
      () => apiGet("/me", undefined, "token"),
      (err) => {
        assert.ok(err instanceof ApiTimeoutError, `expected ApiTimeoutError, got ${err?.name}`);
        assert.equal(err.name, "ApiTimeoutError");
        assert.ok(err.timeoutMs > 0, "the error carries the deadline it applied");
        assert.ok(err.path.includes("/me"), "the error names the call that timed out");
        return true;
      },
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 5_000, `rejected in ${elapsed} ms, far below undici's own bound`);
  });
});

test("a response inside the deadline is returned unchanged and is not a timeout", async (t) => {
  const backend = await startBackend((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "u1", email: "owner@example.test", path: req.url }));
  });
  t.after(() => backend.close());

  await withEnv({ [API_URL_ENV]: backend.url, [TIMEOUT_ENV]: "5000" }, async () => {
    const me = await apiGet("/me", undefined, "token");
    assert.equal(me.id, "u1");
    assert.equal(me.email, "owner@example.test");
  });
});
