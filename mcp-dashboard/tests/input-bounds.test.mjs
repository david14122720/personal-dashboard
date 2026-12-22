// Hardening round 12 (S8): bounded MCP schema inputs aligned with backend
// limits, parser ordering after authentication, and the intentional 100 KiB
// MCP body cap documented where it differs from the backend notes 1 MiB limit.

import test from "node:test";
import assert from "node:assert/strict";

import { dispatchTool, toolDefinitions } from "../dist/tools.js";
import { createApp } from "../dist/index.js";
import {
  acceptToken,
  closeSessions,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

const TOKEN = "pd_bounds_test_token";
const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const GOAL_ID = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";
const NOTE_ID = "55555555-5555-4555-8555-555555555555";

function stubFetch(respond = () => jsonResponse({ ok: true })) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({
      url: String(url),
      pathname: parsed.pathname,
      method: (init.method ?? "GET").toUpperCase(),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return respond();
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 204 ? "No Content" : "OK",
    text: async () => (status === 204 ? "" : JSON.stringify(payload)),
  };
}

test("tool definitions advertise backend-aligned text and date bounds", () => {
  const def = (name) => {
    const found = toolDefinitions.find((d) => d.name === name);
    assert.ok(found, `missing tool ${name}`);
    return found;
  };

  assert.equal(def("create_account").inputSchema.properties.notes.maxLength, 2000);
  assert.equal(def("create_account").inputSchema.properties.color.maxLength, 32);
  assert.equal(def("create_account").inputSchema.properties.icon.maxLength, 64);
  assert.equal(def("update_account").inputSchema.properties.notes.maxLength, 2000);

  assert.equal(def("create_task").inputSchema.properties.description.maxLength, 2000);
  assert.equal(def("create_task").inputSchema.properties.due_date.maxLength, 10);
  assert.match(def("create_task").inputSchema.properties.due_date.pattern, /\^\\d\{4\}/);
  assert.equal(def("update_task").inputSchema.properties.description.maxLength, 2000);

  assert.equal(def("create_goal").inputSchema.properties.description.maxLength, 2000);
  assert.equal(def("create_goal").inputSchema.properties.start_date.maxLength, 10);
  assert.equal(def("create_goal").inputSchema.properties.due_date.maxLength, 10);
  assert.equal(def("create_goal").inputSchema.properties.color.maxLength, 32);
  assert.equal(def("update_goal").inputSchema.properties.description.maxLength, 2000);

  assert.equal(def("create_event").inputSchema.properties.description.maxLength, 2000);
  assert.equal(def("create_event").inputSchema.properties.location.maxLength, 500);
  assert.equal(def("create_event").inputSchema.properties.starts_at.maxLength, 64);
  assert.equal(def("update_event").inputSchema.properties.description.maxLength, 2000);
  assert.equal(def("update_event").inputSchema.properties.location.maxLength, 500);

  assert.equal(def("search_notes").inputSchema.properties.q.maxLength, 200);
  assert.equal(def("create_note").inputSchema.properties.body.maxLength, 1_048_576);
  assert.match(def("create_note").description, /100 KiB/);
  assert.match(def("create_note").description, /1 MiB/);
  assert.match(def("create_note").inputSchema.properties.body.description, /100 KiB/);
  assert.match(def("update_note").description, /100 KiB/);
  assert.match(def("update_note").inputSchema.properties.body.description, /100 KiB/);

  assert.equal(def("workout_create").inputSchema.properties.date.maxLength, 10);
  assert.equal(def("get_body").inputSchema.properties.range.maxLength, 8);
  assert.equal(def("stats_get").inputSchema.properties.range.maxLength, 8);
});

test("tools reject oversized free text, queries and malformed dates before fetch", async (t) => {
  const stub = stubFetch();
  t.after(() => stub.restore());

  const cases = [
    ["create_account", { name: "A", notes: "x".repeat(2001) }, /notes/],
    ["create_account", { name: "A", color: "x".repeat(33) }, /color/],
    ["create_account", { name: "A", icon: "x".repeat(65) }, /icon/],
    ["update_account", { id: ACCOUNT_ID, notes: "x".repeat(2001) }, /notes/],
    ["create_task", { title: "T", description: "x".repeat(2001) }, /description/],
    ["create_task", { title: "T", due_date: "not-a-date" }, /due_date/],
    ["create_task", { title: "T", due_date: "2026-10-03T00:00:00Z" }, /due_date/],
    ["update_task", { id: TASK_ID, description: "x".repeat(2001) }, /description/],
    ["update_task", { id: TASK_ID, due_date: "2026/10/03" }, /due_date/],
    ["create_goal", { name: "G", area: "health", description: "x".repeat(2001) }, /description/],
    ["create_goal", { name: "G", area: "health", start_date: "2026/10/03" }, /start_date/],
    ["create_goal", { name: "G", area: "health", color: "x".repeat(33) }, /color/],
    ["update_goal", { id: GOAL_ID, due_date: "2026-10-03T00:00:00Z" }, /due_date/],
    ["create_event", { title: "E", starts_at: "not-a-date" }, /starts_at/],
    ["create_event", {
      title: "E",
      starts_at: "2026-10-10T09:00:00Z",
      description: "x".repeat(2001),
    }, /description/],
    ["create_event", {
      title: "E",
      starts_at: "2026-10-10T09:00:00Z",
      location: "x".repeat(501),
    }, /location/],
    ["create_event", { title: "E", starts_at: "x".repeat(65) }, /starts_at/],
    ["update_event", { id: EVENT_ID, ends_at: "x".repeat(65) }, /ends_at/],
    ["update_event", { id: EVENT_ID, description: "x".repeat(2001) }, /description/],
    ["create_note", { title: "N", body: "x".repeat(1_048_577) }, /body/],
    ["update_note", { id: NOTE_ID, body: "x".repeat(1_048_577) }, /body/],
    ["search_notes", { q: "x".repeat(201) }, /q/],
    ["list_categories", { kind: "not-a-kind" }, /kind/],
    ["update_preferences", { currency_code: "USDD" }, /currency_code/],
    ["update_preferences", { locale: "es-CO-extra" }, /locale/],
    ["update_preferences", { timezone: "x".repeat(65) }, /timezone/],
  ];

  for (const [name, args, pattern] of cases) {
    await assert.rejects(
      () => dispatchTool(name, args, TOKEN),
      (err) => {
        assert.match(err.message, new RegExp(`invalid arguments for ${name}`));
        assert.match(err.message, pattern);
        return true;
      },
      `${name} must reject out-of-bound input`,
    );
  }
  assert.equal(stub.calls.length, 0, "no invalid input may reach the backend");

  // Boundary values at the documented limits remain accepted.
  await dispatchTool("create_account", { name: "A", notes: "x".repeat(2000) }, TOKEN);
  await dispatchTool("create_task", { title: "T", description: "x".repeat(2000), due_date: "2026-10-03" }, TOKEN);
  await dispatchTool("create_goal", {
    name: "G",
    area: "health",
    description: "x".repeat(2000),
    start_date: "2026-10-03",
    due_date: "2026-10-04",
    color: "x".repeat(32),
  }, TOKEN);
  await dispatchTool("create_event", {
    title: "E",
    starts_at: "2026-10-10T09:00:00Z",
    description: "x".repeat(2000),
    location: "x".repeat(500),
  }, TOKEN);
  await dispatchTool("search_notes", { q: "x".repeat(200) }, TOKEN);
  assert.equal(stub.calls.length, 5);
});

test("exercise schemas reject oversized dates/ranges before fetch", async (t) => {
  const stub = stubFetch(() => jsonResponse({ ok: true }));
  t.after(() => stub.restore());

  await assert.rejects(
    () =>
      dispatchTool(
        "workout_create",
        { date: "2026-10-03T00:00:00Z", title: "Hoy" },
        TOKEN,
      ),
    (err) => {
      assert.match(err.message, /invalid arguments for workout_create/);
      assert.match(err.message, /date/);
      assert.match(err.message, /10/);
      return true;
    },
  );
  await assert.rejects(
    () => dispatchTool("get_body", { range: "x".repeat(100) }, TOKEN),
    (err) => {
      assert.match(err.message, /invalid arguments for get_body/);
      assert.match(err.message, /range/);
      assert.match(err.message, /8/);
      return true;
    },
  );
  assert.equal(stub.calls.length, 0);
});

test("MCP body parsing runs after authentication, before any session work", async (t) => {
  const { app, sessions } = createApp({ validateToken: acceptToken });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });

  // Unauthenticated malformed JSON is rejected by the auth gate, never parsed.
  const unauthMalformed = await readResponse(
    await fetch(`${server.base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{",
    }),
  );
  assert.equal(unauthMalformed.status, 401);
  assert.equal(unauthMalformed.messages[0].error.code, -32001);

  // Authenticated malformed JSON still reaches the parser's JSON-RPC 400.
  const authedMalformed = await readResponse(
    await fetch(`${server.base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{",
    }),
  );
  assert.equal(authedMalformed.status, 400);
  assert.equal(authedMalformed.messages[0].error.code, -32700);
  assert.ok(!authedMalformed.text.includes("stack"));
});

test("the intentional 100 KiB MCP request body cap is enforced and documented", async (t) => {
  const createNote = toolDefinitions.find((d) => d.name === "create_note");
  assert.match(createNote.description, /100 KiB/);
  assert.match(createNote.description, /1 MiB/);

  const { app, sessions } = createApp({ validateToken: acceptToken });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });

  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "create_note",
      arguments: { title: "x", body: "y".repeat(110_000) },
    },
  });
  const res = await readResponse(
    await fetch(`${server.base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body,
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(res.messages[0].error.code, -32700);
  assert.match(res.text, /parse error/i);
});
