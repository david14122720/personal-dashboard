// Opt-in trusted-proxy handling for the MCP admission budget (hardening round
// 9, S2d).
//
// Admission runs before credential validation and is keyed on the client IP.
// Without proxy trust, `req.ip` is the socket peer, so behind a shared reverse
// proxy every client collapses into one budget (an unauthenticated flood can
// exhaust the owner's budget too). MCP_TRUSTED_PROXIES lets the operator name
// the proxy IPs/CIDRs: only then is the forwarded chain consulted, and the
// leftmost chain entries stay untrusted (spoofing X-Forwarded-For cannot mint
// a fresh budget). Empty/unset keeps today's socket-address behavior.

import test from "node:test";
import assert from "node:assert/strict";

import { createApp, parseTrustedProxies } from "../dist/index.js";
import {
  INITIALIZE,
  closeSessions,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

const acceptToken = (token) => Promise.resolve({ userId: `user:${token}` });

async function boot(t, options = {}) {
  const { app, sessions } = createApp({ validateToken: acceptToken, ...options });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });
  return { base: server.base, sessions };
}

test("S2d: parseTrustedProxies keeps valid IPs/CIDRs and drops everything else", () => {
  assert.deepEqual(parseTrustedProxies(undefined), []);
  assert.deepEqual(parseTrustedProxies(""), []);
  assert.deepEqual(parseTrustedProxies(" , , "), []);
  assert.deepEqual(
    parseTrustedProxies(
      " 127.0.0.1 , 10.0.0.0/8,::1, not-an-ip, 300.1.1.1, 10.0.0.0/33, 192.168.1.0/24, 127.0.0.1 ",
    ),
    ["127.0.0.1", "10.0.0.0/8", "::1", "192.168.1.0/24"],
  );
});

test("S2d: default keeps keying admission on the socket address and ignores X-Forwarded-For", async (t) => {
  const { base } = await boot(t, {
    admissionPerWindow: 1,
    admissionWindowMs: 60_000,
  });
  const first = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_alpha",
    headers: { "X-Forwarded-For": "203.0.113.1" },
  });
  assert.equal(first.status, 200);
  await first.text();
  const second = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_beta",
    headers: { "X-Forwarded-For": "203.0.113.2" },
  });
  assert.equal(second.status, 429, "forwarded headers must not create a second budget by default");
  await second.text();
});

test("S2d: a trusted socket proxy gives each forwarded client its own budget", async (t) => {
  const { base } = await boot(t, {
    trustedProxies: ["127.0.0.1"],
    admissionPerWindow: 1,
    admissionWindowMs: 60_000,
  });
  const first = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_alpha",
    headers: { "X-Forwarded-For": "203.0.113.1" },
  });
  assert.equal(first.status, 200);
  await first.text();
  const other = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_beta",
    headers: { "X-Forwarded-For": "203.0.113.2" },
  });
  assert.equal(other.status, 200, "a distinct forwarded client must have its own budget");
  await other.text();
  const repeat = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_gamma",
    headers: { "X-Forwarded-For": "203.0.113.1" },
  });
  assert.equal(repeat.status, 429, "the first forwarded client's budget is still enforced");
  await repeat.text();
});

test("S2d: spoofing the leftmost X-Forwarded-For entry cannot mint a new budget", async (t) => {
  const { base } = await boot(t, {
    trustedProxies: ["127.0.0.1"],
    admissionPerWindow: 1,
    admissionWindowMs: 60_000,
  });
  const first = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_alpha",
    headers: { "X-Forwarded-For": "203.0.113.99, 198.51.100.9" },
  });
  assert.equal(first.status, 200);
  await first.text();
  const second = await postRpc(base, {
    body: INITIALIZE,
    token: "pd_beta",
    headers: { "X-Forwarded-For": "203.0.113.77, 198.51.100.9" },
  });
  assert.equal(
    second.status,
    429,
    "the trusted proxy appended the real client; a forged leftmost hop must not bypass the budget",
  );
  await second.text();
});
