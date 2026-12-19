// Behavior tests for the bounded outbound validation budget and 503/stale
// handling (security round 11, S5 / X-3ed6ea89b8).
//
// Per-source admission alone allowed ~5 sources * 120/min to spend the
// backend's shared default 600/min /api bucket with random Bearer tokens. The
// MCP now caps outbound validation calls below that budget, fails fast without
// calling the backend when exhausted, and answers 503 (Retry-After) rather
// than 401 when validation is indeterminate/unavailable.

import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../dist/index.js";
import { TokenValidationCache } from "../dist/auth.js";
import { ApiError } from "../dist/client.js";
import {
  INITIALIZE,
  closeSessions,
  initialize,
  listTools,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

async function boot(t, options = {}) {
  const { app, sessions } = createApp(options);
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });
  return { base: server.base, sessions };
}

test("S5: the outbound validation budget caps validator calls and refills after the window", async () => {
  let clock = 0;
  const calls = [];
  const cache = new TokenValidationCache(
    async (token) => {
      calls.push(token);
      return undefined;
    },
    {
      now: () => clock,
      validationPerWindow: 2,
      validationWindowMs: 1_000,
      ttlMs: 1_000,
    },
  );

  assert.deepEqual(await cache.checkDetailed("pd_bad_1"), { state: "invalid" });
  assert.deepEqual(await cache.checkDetailed("pd_bad_2"), { state: "invalid" });

  const refused = await cache.checkDetailed("pd_bad_3");
  assert.equal(refused.state, "unavailable");
  assert.ok(refused.retryAfterMs > 0 && refused.retryAfterMs <= 1_000);
  assert.deepEqual(calls, ["pd_bad_1", "pd_bad_2"], "budget exhaustion must fail fast");

  clock = 1_000;
  assert.deepEqual(await cache.checkDetailed("pd_bad_3"), { state: "invalid" });
  assert.deepEqual(calls, ["pd_bad_1", "pd_bad_2", "pd_bad_3"]);
});

test("S5: distributed random-token flood is capped below the backend /api budget and yields 503, never 401, for uncached valid tokens", async (t) => {
  const seen = [];
  const valid = "pd_valid_after_flood_secret";
  const { base } = await boot(t, {
    trustedProxies: ["127.0.0.1"],
    admissionPerWindow: 120,
    admissionWindowMs: 60_000,
    validationPerWindow: 6,
    validationWindowMs: 60_000,
    validateToken: async (token) => {
      seen.push(token);
      return token === valid ? { userId: "user-valid" } : undefined;
    },
  });

  const counts = new Map();
  // Five distinct sources, five fresh random tokens each: all fit the
  // per-source admission budget, but together they far exceed the outbound
  // validation budget.
  for (let source = 1; source <= 5; source += 1) {
    for (let i = 0; i < 5; i += 1) {
      const res = await readResponse(
        await postRpc(base, {
          body: INITIALIZE,
          token: `pd_random_${source}_${i}`,
          headers: { "X-Forwarded-For": `203.0.113.${source}` },
        }),
      );
      counts.set(res.status, (counts.get(res.status) ?? 0) + 1);
      if (res.status === 503) {
        assert.ok(res.headers.get("retry-after"), "503 must carry Retry-After");
      }
    }
  }

  assert.equal(seen.length, 6, "outbound validation calls must be capped by the local budget");
  assert.ok(seen.length < 600, "the cap must stay below the backend's 600/min /api default");
  assert.equal(counts.get(401), 6, "only the tokens the backend actually rejected are 401");
  assert.equal(counts.get(503), 19, "the rest fail fast with 503, not 401");

  // A valid token that was never cached must also 503 (Retry-After) while the
  // outbound budget is exhausted, without another backend call and without
  // being misreported as an invalid credential.
  const validInit = await initialize(base, valid);
  assert.equal(validInit.status, 503);
  assert.equal(validInit.messages[0].error.code, -32004);
  assert.ok(validInit.headers.get("retry-after"));
  assert.equal(seen.length, 6, "budget refusal must not call the backend validator");
});

test("S5: a valid token survives a transient backend 429 via bounded stale-if-error and recovers without cache poisoning", async (t) => {
  let clock = 0;
  let backendLimited = false;
  const calls = [];
  const valid = "pd_valid_stale_secret";
  const { base } = await boot(t, {
    now: () => clock,
    validationTtlMs: 1_000,
    validationStaleIfErrorMs: 10_000,
    validationPerWindow: 100,
    validationWindowMs: 60_000,
    validateToken: async (token) => {
      calls.push(token);
      if (token !== valid) return undefined;
      if (backendLimited) throw new ApiError(429, "rate_limited");
      return { userId: "user-stale" };
    },
  });

  const init = await initialize(base, valid);
  assert.equal(init.status, 200);
  assert.equal(calls.length, 1);

  backendLimited = true;
  clock += 1_001; // past the 1 s TTL, inside the bounded 10 s stale grace
  const stale = await listTools(base, { token: valid, sessionId: init.sessionId });
  assert.equal(stale.status, 200, "a transient 429 must not turn a valid cached token into 401");
  assert.ok(stale.result.tools.length > 0);
  assert.equal(calls.length, 2, "expired positive verdict does revalidate");

  clock += 10_001; // past stale grace
  const unavailable = await listTools(base, { token: valid, sessionId: init.sessionId });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.messages[0].error.code, -32004);
  assert.ok(unavailable.headers.get("retry-after"));
  assert.equal(calls.length, 3);

  // The 429 was not cached as a negative verdict: when the backend recovers
  // the same token works again on the next request.
  backendLimited = false;
  clock += 1;
  const recovered = await listTools(base, { token: valid, sessionId: init.sessionId });
  assert.equal(recovered.status, 200);
  assert.equal(calls.length, 4);
});

test("S5: transient failures and negative-token floods do not evict a positive cache verdict", async () => {
  let clock = 0;
  const calls = [];
  const cache = new TokenValidationCache(
    async (token) => {
      calls.push(token);
      if (token === "pd_positive") return { userId: "user-positive" };
      if (token.startsWith("pd_transient_")) {
        throw new ApiError(429, "rate_limited");
      }
      return undefined;
    },
    {
      ttlMs: 15_000,
      maxEntries: 2,
      now: () => clock,
      validationPerWindow: 100,
    },
  );

  assert.deepEqual(await cache.check("pd_positive"), { userId: "user-positive" });
  assert.equal(cache.size, 1);

  for (let i = 0; i < 5; i += 1) {
    const result = await cache.checkDetailed(`pd_transient_${i}`);
    assert.equal(result.state, "unavailable");
  }
  assert.equal(cache.size, 1, "transient 429/5xx verdicts must not be cached");

  // Negative verdicts fill the bounded cache; eviction must remove the oldest
  // negative entry rather than the positive one.
  assert.equal(await cache.check("pd_bad_1"), undefined);
  assert.equal(await cache.check("pd_bad_2"), undefined);
  assert.equal(await cache.check("pd_bad_3"), undefined);
  assert.ok(cache.size <= 2);

  const positiveCallsBefore = calls.filter((token) => token === "pd_positive").length;
  assert.deepEqual(await cache.check("pd_positive"), { userId: "user-positive" });
  assert.equal(
    calls.filter((token) => token === "pd_positive").length,
    positiveCallsBefore,
    "the cached positive verdict must still be a cache hit after the negative flood",
  );
});
