// Hardening round 12 (S2/MCP): destructive and full-replace MCP tools must
// require an explicit `confirm: true`. Missing/false confirmation is rejected
// by Zod validation before any backend fetch; confirmed calls keep working and
// never leak `confirm` into the backend request body.

import test from "node:test";
import assert from "node:assert/strict";

import { dispatchTool, toolDefinitions } from "../dist/tools.js";

const TOKEN = "pd_confirm_test_token";
const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const MOVEMENT_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "33333333-3333-4333-8333-333333333333";
const GOAL_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const NOTE_ID = "66666666-6666-4666-8666-666666666666";
const TOKEN_ID = "77777777-7777-4777-8777-777777777777";
const WORKOUT_ID = "88888888-8888-4888-8888-888888888888";
const ITEM_ID = "99999999-9999-4999-8999-999999999999";
const SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEDIA_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const PROFILE_ARGS = {
  equipment: ["mat"],
  level: "beginner",
  limitations: "Ninguna",
};

const CONFIRMED_TOOLS = [
  {
    name: "delete_account",
    args: { id: ACCOUNT_ID },
    method: "DELETE",
    pathname: `/api/accounts/${ACCOUNT_ID}`,
  },
  {
    name: "delete_movement",
    args: { id: MOVEMENT_ID },
    method: "DELETE",
    pathname: `/api/movements/${MOVEMENT_ID}`,
  },
  {
    name: "delete_task",
    args: { id: TASK_ID },
    method: "DELETE",
    pathname: `/api/tasks/${TASK_ID}`,
  },
  {
    name: "delete_goal",
    args: { id: GOAL_ID },
    method: "DELETE",
    pathname: `/api/goals/${GOAL_ID}`,
  },
  {
    name: "delete_event",
    args: { id: EVENT_ID },
    method: "DELETE",
    pathname: `/api/events/${EVENT_ID}`,
  },
  {
    name: "delete_note",
    args: { id: NOTE_ID },
    method: "DELETE",
    pathname: `/api/notes/${NOTE_ID}`,
  },
  {
    name: "revoke_token",
    args: { id: TOKEN_ID },
    method: "DELETE",
    pathname: `/api/tokens/${TOKEN_ID}`,
  },
  {
    name: "delete_exercise",
    args: { id: "custom-1" },
    method: "DELETE",
    pathname: "/api/exercise/catalog/custom-1",
  },
  {
    name: "workout_replace_items",
    args: { workout_id: WORKOUT_ID, items: [{ exercise_id: "Push-Ups", reps: 8 }] },
    method: "PUT",
    pathname: `/api/exercise/workouts/${WORKOUT_ID}/items`,
  },
  {
    name: "workout_remove_item",
    args: { workout_id: WORKOUT_ID, item_id: ITEM_ID },
    method: "DELETE",
    pathname: `/api/exercise/workouts/${WORKOUT_ID}/items/${ITEM_ID}`,
  },
  {
    name: "workout_delete",
    args: { workout_id: WORKOUT_ID },
    method: "DELETE",
    pathname: `/api/exercise/workouts/${WORKOUT_ID}`,
  },
  {
    name: "session_delete",
    args: { session_id: SESSION_ID },
    method: "DELETE",
    pathname: `/api/exercise/sessions/${SESSION_ID}`,
  },
  {
    name: "delete_measurement",
    args: { date: "2026-10-03" },
    method: "DELETE",
    pathname: "/api/exercise/measurements/2026-10-03",
  },
  {
    name: "set_exercise_media",
    args: { exercise_id: "Push-Ups", media: [] },
    method: "PUT",
    pathname: "/api/exercise/catalog/Push-Ups/media",
  },
  {
    name: "remove_exercise_media",
    args: { exercise_id: "Push-Ups", media_id: MEDIA_ID },
    method: "DELETE",
    pathname: `/api/exercise/catalog/Push-Ups/media/${MEDIA_ID}`,
  },
  {
    name: "update_profile",
    args: PROFILE_ARGS,
    method: "PUT",
    pathname: "/api/exercise/profile",
  },
];

const ORDINARY_TOOLS = [
  "list_accounts",
  "create_account",
  "update_account",
  "add_expense",
  "update_preferences",
  "workout_create",
  "workout_update",
  "upsert_exercise",
  "log_weight",
  "update_measurement",
  "session_log_set",
  "workout_complete",
];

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

test("destructive and full-replace tools advertise required boolean const confirm", () => {
  for (const { name } of CONFIRMED_TOOLS) {
    const def = toolDefinitions.find((d) => d.name === name);
    assert.ok(def, `missing definition ${name}`);
    const prop = def.inputSchema.properties.confirm;
    assert.ok(prop, `${name} must expose confirm`);
    assert.equal(prop.type, "boolean", `${name} confirm must be boolean`);
    assert.equal(prop.const, true, `${name} confirm must be const true`);
    assert.match(prop.description, /confirm/i, `${name} confirm needs a description`);
    assert.ok(
      def.inputSchema.required?.includes("confirm"),
      `${name} inputSchema.required must include confirm`,
    );
    assert.match(def.description, /confirm/i, `${name} description must mention confirmation`);
  }

  for (const name of ORDINARY_TOOLS) {
    const def = toolDefinitions.find((d) => d.name === name);
    assert.ok(def, `missing definition ${name}`);
    assert.ok(
      !def.inputSchema.required?.includes("confirm"),
      `${name} is not destructive/full-replace and must not require confirm`,
    );
  }
});

test("missing or false confirm is rejected before any backend fetch", async (t) => {
  const stub = stubFetch(() => jsonResponse({ ok: true }));
  t.after(() => stub.restore());

  for (const { name, args } of CONFIRMED_TOOLS) {
    await t.test(`${name} rejects missing confirm`, async () => {
      const before = stub.calls.length;
      await assert.rejects(
        () => dispatchTool(name, args, TOKEN),
        (err) => {
          assert.match(err.message, new RegExp(`invalid arguments for ${name}`));
          assert.match(err.message, /confirm/);
          assert.doesNotMatch(err.message, /Unrecognized key/i);
          return true;
        },
      );
      assert.equal(stub.calls.length, before, `${name} must not reach the backend`);
    });

    await t.test(`${name} rejects confirm:false`, async () => {
      const before = stub.calls.length;
      await assert.rejects(
        () => dispatchTool(name, { ...args, confirm: false }, TOKEN),
        (err) => {
          assert.match(err.message, new RegExp(`invalid arguments for ${name}`));
          assert.match(err.message, /confirm/);
          assert.doesNotMatch(err.message, /Unrecognized key/i);
          return true;
        },
      );
      assert.equal(stub.calls.length, before, `${name} must not reach the backend`);
    });
  }
});

test("confirm:true lets each protected tool call the backend with its original args", async (t) => {
  const stub = stubFetch((call) =>
    call.method === "DELETE" ? jsonResponse(undefined, 204) : jsonResponse({ ok: true }),
  );
  t.after(() => stub.restore());

  for (const { name, args, method, pathname } of CONFIRMED_TOOLS) {
    await t.test(`${name} succeeds with confirm:true`, async () => {
      const before = stub.calls.length;
      await dispatchTool(name, { ...args, confirm: true }, TOKEN);
      assert.equal(stub.calls.length, before + 1, `${name} must make one backend call`);
      const call = stub.calls.at(-1);
      assert.equal(call.method, method, `${name} method`);
      assert.equal(call.pathname, pathname, `${name} pathname`);
      if (name === "update_profile") {
        assert.deepEqual(call.body, args, "update_profile must not forward confirm");
      } else if (call.body !== undefined) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(call.body, "confirm"),
          false,
          `${name} must not forward confirm to the backend`,
        );
      }
    });
  }
});
