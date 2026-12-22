// Hardening round 12 (S3/S4): least-privilege token scopes + conditional
// workout_create confirmation. Scopes are optional (omitted keeps the backend
// default: both read and write), validated before any fetch, and forwarded
// explicitly. Raw secrets stay in the one-time response only.

import test from "node:test";
import assert from "node:assert/strict";

import { dispatchTool, toolDefinitions } from "../dist/tools.js";

const TOKEN = "pd_session_token_for_scopes";
const WORKOUT_ID = "11111111-1111-4111-8111-111111111111";

function stubFetch(respond) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const call = {
      url: String(url),
      pathname: parsed.pathname,
      method: (init.method ?? "GET").toUpperCase(),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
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

test("create_token advertises optional least-privilege scopes", () => {
  const def = toolDefinitions.find((d) => d.name === "create_token");
  assert.ok(def, "create_token must stay registered");
  const scopes = def.inputSchema.properties.scopes;
  assert.ok(scopes, "create_token must expose scopes");
  assert.equal(scopes.type, "array");
  assert.equal(scopes.minItems, 1);
  assert.equal(scopes.maxItems, 2);
  assert.equal(scopes.uniqueItems, true);
  assert.deepEqual(scopes.items.enum, ["read", "write"]);
  assert.ok(
    !(def.inputSchema.required ?? []).includes("scopes"),
    "scopes must stay optional to preserve the both-scopes default",
  );
  assert.match(def.description, /scopes/i);
  assert.match(def.description, /read/);
  assert.match(def.description, /write/);
  assert.match(def.description, /raw/i);
});

test("create_token without scopes preserves the backend default and returns the raw secret once", async (t) => {
  const rawSecret = "pd_once_only_secret_value";
  const stub = stubFetch(() =>
    jsonResponse({
      id: "22222222-2222-4222-8222-222222222222",
      name: "cli",
      token: rawSecret,
      prefix: "pd_once_",
      scopes: ["read", "write"],
      expires_at: "2027-01-01T00:00:00Z",
    }, 201),
  );
  t.after(() => stub.restore());

  const text = await dispatchTool("create_token", { name: "cli" }, TOKEN);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].method, "POST");
  assert.equal(stub.calls[0].pathname, "/api/tokens");
  assert.deepEqual(stub.calls[0].body, { name: "cli" });
  assert.equal(
    Object.prototype.hasOwnProperty.call(stub.calls[0].body, "scopes"),
    false,
    "omitted scopes must let the backend default to both",
  );
  const parsed = JSON.parse(text);
  assert.equal(parsed.token, rawSecret, "raw secret stays in the response body only");
  assert.deepEqual(parsed.scopes, ["read", "write"]);
});

test("create_token forwards explicit scopes to the backend", async (t) => {
  const stub = stubFetch(() =>
    jsonResponse({
      id: "22222222-2222-4222-8222-222222222222",
      name: "reader",
      token: "pd_read_only_secret",
      prefix: "pd_read_",
      scopes: ["read"],
      expires_at: "2027-01-01T00:00:00Z",
    }, 201),
  );
  t.after(() => stub.restore());

  await dispatchTool("create_token", { name: "reader", scopes: ["read"] }, TOKEN);
  assert.equal(stub.calls.length, 1);
  assert.deepEqual(stub.calls[0].body, { name: "reader", scopes: ["read"] });

  await dispatchTool(
    "create_token",
    { name: "writer", expires_in_days: 30, scopes: ["write"] },
    TOKEN,
  );
  assert.deepEqual(stub.calls[1].body, {
    name: "writer",
    expires_in_days: 30,
    scopes: ["write"],
  });
});

test("create_token rejects empty, invalid and duplicate scopes before any fetch", async (t) => {
  const stub = stubFetch(() => jsonResponse({ ok: true }, 201));
  t.after(() => stub.restore());

  const cases = [
    { scopes: [], pattern: /scopes.*(at least one|read|write)/i },
    { scopes: ["admin"], pattern: /scopes.*(read|write)|read.*write/i },
    { scopes: ["read", "read"], pattern: /scopes.*(repeat|duplicate)/i },
    { scopes: ["read", "write", "read"], pattern: /scopes/i },
  ];
  for (const { scopes, pattern } of cases) {
    await assert.rejects(
      () => dispatchTool("create_token", { name: "cli", scopes }, TOKEN),
      (err) => {
        assert.match(err.message, /invalid arguments for create_token/);
        assert.match(err.message, pattern);
        return true;
      },
    );
  }
  assert.equal(stub.calls.length, 0, "invalid scopes must never reach the backend");
});

test("workout_create requires confirm:true only when replace:true", async (t) => {
  const def = toolDefinitions.find((d) => d.name === "workout_create");
  assert.ok(def);
  assert.ok(def.inputSchema.properties.confirm, "workout_create must document optional confirm");
  assert.equal(def.inputSchema.properties.confirm.type, "boolean");
  assert.equal(def.inputSchema.properties.confirm.const, true);
  assert.ok(
    !(def.inputSchema.required ?? []).includes("confirm"),
    "ordinary create without replace must not require confirm",
  );
  assert.match(def.description, /replace/i);
  assert.match(def.description, /confirm/i);

  const stub = stubFetch(() =>
    jsonResponse({ id: WORKOUT_ID, source: "agent", status: "planned", warnings: [] }, 201),
  );
  t.after(() => stub.restore());

  // Ordinary create: no replace, no confirm needed.
  await dispatchTool("workout_create", { date: "2026-10-03", title: "Hoy" }, TOKEN);
  assert.equal(stub.calls.length, 1);
  assert.deepEqual(stub.calls[0].body, {
    date: "2026-10-03",
    title: "Hoy",
    source: "agent",
  });
  assert.equal(Object.prototype.hasOwnProperty.call(stub.calls[0].body, "confirm"), false);

  // replace:true without confirm is rejected before fetch.
  await assert.rejects(
    () =>
      dispatchTool(
        "workout_create",
        { date: "2026-10-03", title: "Hoy", replace: true },
        TOKEN,
      ),
    (err) => {
      assert.match(err.message, /invalid arguments for workout_create/);
      assert.match(err.message, /confirm/);
      assert.match(err.message, /replace/);
      return true;
    },
  );
  assert.equal(stub.calls.length, 1, "replace without confirm must not reach the backend");

  // replace:true with confirm:false is rejected before fetch.
  await assert.rejects(
    () =>
      dispatchTool(
        "workout_create",
        { date: "2026-10-03", title: "Hoy", replace: true, confirm: false },
        TOKEN,
      ),
    (err) => {
      assert.match(err.message, /invalid arguments for workout_create/);
      assert.match(err.message, /confirm/);
      return true;
    },
  );
  assert.equal(stub.calls.length, 1, "confirm:false must not reach the backend");

  // replace:true with confirm:true succeeds and never forwards confirm.
  await dispatchTool(
    "workout_create",
    { date: "2026-10-03", title: "Hoy", replace: true, confirm: true },
    TOKEN,
  );
  assert.equal(stub.calls.length, 2);
  assert.deepEqual(stub.calls[1].body, {
    date: "2026-10-03",
    title: "Hoy",
    replace: true,
    source: "agent",
  });
  assert.equal(
    Object.prototype.hasOwnProperty.call(stub.calls[1].body, "confirm"),
    false,
    "confirm must not leak into the backend request body",
  );
});
