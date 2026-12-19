// Behavior tests for the per-principal audit buffer partition (security round
// 11, S5 / X-e59130e9ee).
//
// Before this fix one global 200-entry ring meant any authenticated caller
// could flood the log with unknown-tool calls and evict every other
// principal's entries. The buffer is now partitioned per principal with a
// per-principal quota and a global cap: a flood only trims the flooder's own
// bucket and memory stays bounded.

import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../dist/index.js";
import {
  MAX_AUDIT_ENTRIES,
  MAX_AUDIT_ENTRIES_PER_PRINCIPAL,
  recordAudit,
  readAuditLog,
} from "../dist/tools.js";
import {
  acceptToken,
  callTool,
  closeSessions,
  initialize,
  listAudit,
  startServer,
} from "./support/mcp-http.mjs";

async function boot(t, options = {}) {
  const { app, sessions } = createApp({ validateToken: acceptToken, ...options });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });
  return { base: server.base, sessions };
}

function syntheticEntry(principal, index) {
  return {
    occurred_at: new Date(index).toISOString(),
    tool: "synthetic_tool",
    success: true,
    error_code: null,
    token_prefix: "synthetic",
    request_id: `req-${principal}-${index}`,
    principal,
  };
}

test("S5: one principal's audit flood cannot evict another's rows and total memory stays bounded", async (t) => {
  const { base } = await boot(t, { maxSessions: 4, admissionPerWindow: 500 });
  const alpha = "pd_audit_flood_alpha_secret";
  const bravo = "pd_audit_flood_bravo_secret";
  const alphaInit = await initialize(base, alpha);
  const bravoInit = await initialize(base, bravo);
  assert.equal(alphaInit.status, 200);
  assert.equal(bravoInit.status, 200);

  // Bravo seeds two rows that must survive Alpha's flood.
  await callTool(base, { token: bravo, sessionId: bravoInit.sessionId, name: "bravo_keep_1" });
  await callTool(base, { token: bravo, sessionId: bravoInit.sessionId, name: "bravo_keep_2" });

  // Alpha floods far beyond both the per-principal and global caps.
  for (let i = 0; i < 250; i += 1) {
    const call = await callTool(base, {
      token: alpha,
      sessionId: alphaInit.sessionId,
      name: `alpha_flood_${i}`,
    });
    assert.equal(call.status, 200);
    assert.equal(call.isError, true);
  }

  const bravoRows = await listAudit(base, {
    token: bravo,
    sessionId: bravoInit.sessionId,
    limit: 200,
  });
  assert.deepEqual(
    bravoRows.map((row) => row.tool),
    ["bravo_keep_2", "bravo_keep_1"],
    "another principal's entries must remain visible after the flood",
  );

  const alphaRows = await listAudit(base, {
    token: alpha,
    sessionId: alphaInit.sessionId,
    limit: 200,
  });
  assert.equal(alphaRows.length, MAX_AUDIT_ENTRIES_PER_PRINCIPAL);
  assert.equal(alphaRows[0].tool, "alpha_flood_249");
  assert.ok(alphaRows.length <= MAX_AUDIT_ENTRIES);

  // Add more principals directly: the global cap trims only the recording
  // principal's own bucket and never grows past MAX_AUDIT_ENTRIES.
  for (let i = 0; i < 2; i += 1) {
    recordAudit(syntheticEntry("keeper-principal", i));
  }
  for (let i = 0; i < 300; i += 1) {
    recordAudit(syntheticEntry("flood-principal", i));
  }
  assert.ok(
    readAuditLog(MAX_AUDIT_ENTRIES).length <= MAX_AUDIT_ENTRIES,
    "the total audit buffer must stay bounded",
  );
  assert.equal(
    readAuditLog(MAX_AUDIT_ENTRIES, "keeper-principal").length,
    2,
    "a second flood must not evict the keeper principal's rows",
  );
  assert.ok(
    readAuditLog(MAX_AUDIT_ENTRIES, "flood-principal").length <=
      MAX_AUDIT_ENTRIES_PER_PRINCIPAL,
  );

  // When the global cap is full, a brand-new principal's row is dropped
  // rather than evicting someone else's retained rows.
  const totalAtCap = readAuditLog(MAX_AUDIT_ENTRIES).length;
  assert.equal(totalAtCap, MAX_AUDIT_ENTRIES);
  recordAudit(syntheticEntry("newcomer-principal", 0));
  assert.equal(readAuditLog(MAX_AUDIT_ENTRIES).length, MAX_AUDIT_ENTRIES);
  assert.equal(readAuditLog(MAX_AUDIT_ENTRIES, "newcomer-principal").length, 0);
  assert.equal(readAuditLog(MAX_AUDIT_ENTRIES, "keeper-principal").length, 2);
});
