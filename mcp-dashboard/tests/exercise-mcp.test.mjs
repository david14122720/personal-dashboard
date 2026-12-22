// Focused behavior tests for the Exercise MCP layer (T3 / phase 2b,
// S6/S7/S8/S13): tool surface, URL/method/body mapping, completion attribution,
// workout_create defaults/warnings, validation/error formatting, coach
// resource + prompt over the real HTTP transport, and the offline smoke script.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { dispatchTool, listToolNames, toolDefinitions } from "../dist/tools.js";
import { exerciseToolNames } from "../dist/exercise-tools.js";
import {
  COACH_GUIDE_PROMPT_NAME,
  COACH_GUIDE_TEXT,
  COACH_GUIDE_URI,
} from "../dist/exercise-guide.js";
import { createApp } from "../dist/index.js";
import {
  acceptToken,
  closeSessions,
  initialize,
  postRpc,
  readResponse,
  startServer,
} from "./support/mcp-http.mjs";

const TOKEN = "pd_exercise_test_token";
const WORKOUT_ID = "11111111-1111-4111-8111-111111111111";
const ITEM_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const TEMPLATE_ID = "44444444-4444-4444-8444-444444444444";
const MEDIA_ID = "88888888-8888-4888-8888-888888888888";

const EXPECTED_EXERCISE_TOOLS = [
  "get_context",
  "get_profile",
  "update_profile",
  "search_catalog",
  "get_exercise",
  "upsert_exercise",
  "delete_exercise",
  "get_body",
  "log_weight",
  "list_measurements",
  "update_measurement",
  "delete_measurement",
  "set_exercise_media",
  "remove_exercise_media",
  "workout_create",
  "workout_list",
  "workout_get",
  "workout_update",
  "workout_replace_items",
  "workout_add_item",
  "workout_update_item",
  "workout_remove_item",
  "workout_reorder_items",
  "workout_set_status",
  "workout_complete",
  "workout_skip",
  "workout_delete",
  "workout_duplicate",
  "save_as_template",
  "list_templates",
  "create_from_template",
  "session_start",
  "session_log_set",
  "session_finish",
  "session_list",
  "session_get",
  "session_update",
  "session_delete",
  "history_by_exercise",
  "history_by_muscle",
  "stats_get",
];

function stubFetch(respond) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const call = {
      url: String(url),
      pathname: parsed.pathname,
      params: parsed.searchParams,
      method: (init.method ?? "GET").toUpperCase(),
      headers: init.headers ?? {},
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

test("all exercise tools are advertised with LLM-oriented schema metadata", () => {
  const advertised = listToolNames();
  assert.deepEqual([...exerciseToolNames].sort(), [...EXPECTED_EXERCISE_TOOLS].sort());
  for (const name of EXPECTED_EXERCISE_TOOLS) {
    assert.ok(advertised.includes(name), `missing tool ${name}`);
    const def = toolDefinitions.find((d) => d.name === name);
    assert.ok(def, `missing definition ${name}`);
    assert.equal(def.inputSchema.type, "object");
    assert.ok(def.description.length > 30, `${name} needs a useful description`);
    assert.ok(def.inputSchema.properties, `${name} needs properties`);
  }

  const context = toolDefinitions.find((d) => d.name === "get_context");
  assert.equal(context.inputSchema.properties.days_back.default, 14);
  assert.equal(context.inputSchema.properties.days_ahead.default, 3);

  const create = toolDefinitions.find((d) => d.name === "workout_create");
  assert.equal(create.inputSchema.properties.source.default, "agent");
  assert.equal(create.inputSchema.properties.items.items.type, "object");
  assert.ok(create.inputSchema.properties.items.items.properties.exercise_id);
  assert.ok(create.inputSchema.properties.items.items.properties.duration_seconds);

  const upsert = toolDefinitions.find((d) => d.name === "upsert_exercise");
  assert.ok(upsert.inputSchema.properties.name_es.description.includes("dataset"));
  const complete = toolDefinitions.find((d) => d.name === "workout_complete");
  assert.match(complete.description, /EXPLICITLY ASKS/);

  const getBody = toolDefinitions.find((d) => d.name === "get_body");
  assert.equal(getBody.inputSchema.properties.range.default, "90d");
  assert.match(getBody.inputSchema.properties.range.pattern, /\^/);
  assert.match(getBody.description, /missing_fields/);
  assert.match(getBody.description, /hints/);

  const logWeight = toolDefinitions.find((d) => d.name === "log_weight");
  assert.deepEqual(logWeight.inputSchema.required, ["weight_kg"]);
  assert.ok(logWeight.inputSchema.properties.body_fat_pct);
  assert.ok(logWeight.inputSchema.properties.waist_cm);

  const updateProfile = toolDefinitions.find((d) => d.name === "update_profile");
  for (const field of [
    "height_cm",
    "birth_date",
    "sex_for_formula",
    "activity_level",
    "target_weight_kg",
    "bmr_override_kcal",
  ]) {
    assert.ok(updateProfile.inputSchema.properties[field], `update_profile must expose ${field}`);
  }
  assert.match(updateProfile.description, /get_profile/);
  assert.match(updateProfile.description, /FULL-REPLACE/);

  const contextDef = toolDefinitions.find((d) => d.name === "get_context");
  assert.match(contextDef.description, /body/);
  assert.match(contextDef.description, /has_media/);
  assert.match(contextDef.description, /unconfirmed_past/);

  const catalogDef = toolDefinitions.find((d) => d.name === "search_catalog");
  assert.match(catalogDef.description, /media\[\]/);
  const getExerciseDef = toolDefinitions.find((d) => d.name === "get_exercise");
  assert.match(getExerciseDef.description, /media\[\]/);

  const setMedia = toolDefinitions.find((d) => d.name === "set_exercise_media");
  assert.equal(setMedia.inputSchema.properties.media.items.properties.url.type, "string");
  assert.match(setMedia.description, /NEVER downloads/);
  assert.match(setMedia.description, /empty/i);
});

test("context/profile/catalog tools map to the real endpoints and forward the token", async (t) => {
  const stub = stubFetch((call) => {
    if (call.pathname === "/api/exercise/catalog") return jsonResponse([]);
    if (call.pathname === "/api/exercise/catalog/Push-Ups") return jsonResponse({ id: "Push-Ups" });
    if (call.pathname === "/api/exercise/catalog/custom-1" && call.method === "PATCH") {
      return jsonResponse({ id: "custom-1", name_es: "Plancha" });
    }
    if (call.pathname === "/api/exercise/catalog" && call.method === "POST") {
      return jsonResponse({ id: "generated", name: "Band Pull Apart" }, 201);
    }
    return jsonResponse({ ok: true });
  });
  t.after(() => stub.restore());

  await dispatchTool("get_context", {}, TOKEN);
  assert.equal(stub.calls[0].method, "GET");
  assert.equal(stub.calls[0].pathname, "/api/exercise/context");
  assert.equal(stub.calls[0].params.get("days_back"), "14");
  assert.equal(stub.calls[0].params.get("days_ahead"), "3");
  assert.equal(stub.calls[0].headers.Authorization, `Bearer ${TOKEN}`);

  await dispatchTool("get_context", { days_back: 30, days_ahead: 0 }, TOKEN);
  assert.equal(stub.calls[1].params.get("days_back"), "30");
  assert.equal(stub.calls[1].params.get("days_ahead"), "0");

  await dispatchTool("get_profile", {}, TOKEN);
  assert.equal(stub.calls[2].method, "GET");
  assert.equal(stub.calls[2].pathname, "/api/exercise/profile");

  await dispatchTool(
    "update_profile",
    { equipment: ["mat", "bands"], level: "beginner", limitations: "Ninguna", confirm: true },
    TOKEN,
  );
  assert.equal(stub.calls[3].method, "PUT");
  assert.equal(stub.calls[3].pathname, "/api/exercise/profile");
  assert.deepEqual(stub.calls[3].body, {
    equipment: ["mat", "bands"],
    level: "beginner",
    limitations: "Ninguna",
  });

  await dispatchTool("search_catalog", { text: "plancha", muscle: "chest", limit: 5 }, TOKEN);
  assert.equal(stub.calls[4].method, "GET");
  assert.equal(stub.calls[4].pathname, "/api/exercise/catalog");
  assert.equal(stub.calls[4].params.get("text"), "plancha");
  assert.equal(stub.calls[4].params.get("q"), null);
  assert.equal(stub.calls[4].params.get("muscle"), "chest");
  assert.equal(stub.calls[4].params.get("limit"), "5");

  await dispatchTool("get_exercise", { id: "Push-Ups" }, TOKEN);
  assert.equal(stub.calls[5].method, "GET");
  assert.equal(stub.calls[5].pathname, "/api/exercise/catalog/Push-Ups");

  await dispatchTool(
    "upsert_exercise",
    { name: "Band Pull Apart", equipment: ["bands"], primary_muscles: ["shoulders"] },
    TOKEN,
  );
  assert.equal(stub.calls[6].method, "POST");
  assert.equal(stub.calls[6].pathname, "/api/exercise/catalog");
  assert.equal(stub.calls[6].body.name, "Band Pull Apart");
  assert.equal(stub.calls[6].body.id, undefined);

  await dispatchTool("upsert_exercise", { id: "custom-1", name_es: "Plancha" }, TOKEN);
  assert.equal(stub.calls[7].method, "PATCH");
  assert.equal(stub.calls[7].pathname, "/api/exercise/catalog/custom-1");
  assert.deepEqual(stub.calls[7].body, { name_es: "Plancha" });

  await dispatchTool("delete_exercise", { id: "custom-1", confirm: true }, TOKEN);
  assert.equal(stub.calls[8].method, "DELETE");
  assert.equal(stub.calls[8].pathname, "/api/exercise/catalog/custom-1");
});

test("workout_create defaults source=agent, sends complete items and surfaces warnings", async (t) => {
  const warnings = [
    "estimated_minutes (24) se desvía más de 15% de planned_minutes (20); ajusta la rutina o los minutos",
  ];
  const stub = stubFetch(() =>
    jsonResponse({ id: WORKOUT_ID, source: "agent", status: "planned", warnings }, 201),
  );
  t.after(() => stub.restore());

  const text = await dispatchTool(
    "workout_create",
    {
      date: "2026-10-03",
      title: "Hoy",
      planned_minutes: 20,
      estimated_minutes: 24,
      items: [
        { phase: "warmup", custom_name: "Movilidad", sets: 1, duration_seconds: 180 },
        { phase: "main", exercise_id: "Push-Ups", sets: 3, reps: 10, rest_seconds: 60 },
      ],
    },
    TOKEN,
  );
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].method, "POST");
  assert.equal(stub.calls[0].pathname, "/api/exercise/workouts");
  assert.equal(stub.calls[0].body.source, "agent");
  assert.equal(stub.calls[0].body.items.length, 2);
  assert.equal(stub.calls[0].body.items[1].reps, 10);
  assert.deepEqual(JSON.parse(text).warnings, warnings);

  await dispatchTool(
    "workout_create",
    { date: "2026-10-04", title: "Manual", source: "manual" },
    TOKEN,
  );
  assert.equal(stub.calls[1].body.source, "manual");
});

test("workout_complete and session_finish force completed_by=agent_on_user_request", async (t) => {
  const stub = stubFetch(() => jsonResponse({ ok: true }));
  t.after(() => stub.restore());

  await dispatchTool(
    "workout_complete",
    { workout_id: WORKOUT_ID, rpe: 8, energy: 4, discomfort: "ninguna", notes: "listo" },
    TOKEN,
  );
  assert.equal(stub.calls[0].method, "POST");
  assert.equal(stub.calls[0].pathname, `/api/exercise/workouts/${WORKOUT_ID}/complete`);
  assert.deepEqual(stub.calls[0].body, {
    rpe: 8,
    energy: 4,
    discomfort: "ninguna",
    notes: "listo",
    completed_by: "agent_on_user_request",
  });

  await dispatchTool("workout_complete", { workout_id: WORKOUT_ID }, TOKEN);
  assert.deepEqual(stub.calls[1].body, { completed_by: "agent_on_user_request" });

  await dispatchTool(
    "session_finish",
    { session_id: SESSION_ID, rpe: 7, energy: 5, notes: "bien" },
    TOKEN,
  );
  assert.equal(stub.calls[2].method, "POST");
  assert.equal(stub.calls[2].pathname, `/api/exercise/sessions/${SESSION_ID}/finish`);
  assert.deepEqual(stub.calls[2].body, {
    rpe: 7,
    energy: 5,
    notes: "bien",
    completed_by: "agent_on_user_request",
  });

  await dispatchTool("session_finish", { session_id: SESSION_ID }, TOKEN);
  assert.deepEqual(stub.calls[3].body, { completed_by: "agent_on_user_request" });
});

test("workout item, template, session and history tools map URLs/methods/bodies", async (t) => {
  const stub = stubFetch((call) => {
    if (call.method === "DELETE") return jsonResponse(undefined, 204);
    return jsonResponse({ ok: true });
  });
  t.after(() => stub.restore());

  await dispatchTool("workout_list", { from: "2026-10-01", to: "2026-10-07", status: "planned" }, TOKEN);
  assert.equal(stub.calls[0].method, "GET");
  assert.equal(stub.calls[0].pathname, "/api/exercise/workouts");
  assert.equal(stub.calls[0].params.get("status"), "planned");

  await dispatchTool("workout_get", { workout_id: WORKOUT_ID }, TOKEN);
  assert.equal(stub.calls[1].method, "GET");
  assert.equal(stub.calls[1].pathname, `/api/exercise/workouts/${WORKOUT_ID}`);

  await dispatchTool("workout_update", { workout_id: WORKOUT_ID, title: "Nuevo", user_notes: null }, TOKEN);
  assert.equal(stub.calls[2].method, "PATCH");
  assert.equal(stub.calls[2].pathname, `/api/exercise/workouts/${WORKOUT_ID}`);
  assert.deepEqual(stub.calls[2].body, { title: "Nuevo", user_notes: null });

  await dispatchTool(
    "workout_replace_items",
    { workout_id: WORKOUT_ID, items: [{ exercise_id: "Push-Ups", reps: 8 }], confirm: true },
    TOKEN,
  );
  assert.equal(stub.calls[3].method, "PUT");
  assert.equal(stub.calls[3].pathname, `/api/exercise/workouts/${WORKOUT_ID}/items`);
  assert.deepEqual(stub.calls[3].body, { items: [{ exercise_id: "Push-Ups", reps: 8 }] });

  await dispatchTool(
    "workout_add_item",
    { workout_id: WORKOUT_ID, custom_name: "Plancha", duration_seconds: 30, sets: 2 },
    TOKEN,
  );
  assert.equal(stub.calls[4].method, "POST");
  assert.equal(stub.calls[4].pathname, `/api/exercise/workouts/${WORKOUT_ID}/items`);
  assert.deepEqual(stub.calls[4].body, {
    custom_name: "Plancha",
    duration_seconds: 30,
    sets: 2,
  });

  await dispatchTool(
    "workout_update_item",
    { workout_id: WORKOUT_ID, item_id: ITEM_ID, reps: 12, target_weight: "7.5" },
    TOKEN,
  );
  assert.equal(stub.calls[5].method, "PATCH");
  assert.equal(stub.calls[5].pathname, `/api/exercise/workouts/${WORKOUT_ID}/items/${ITEM_ID}`);
  assert.deepEqual(stub.calls[5].body, { reps: 12, target_weight: "7.5" });

  await dispatchTool(
    "workout_remove_item",
    { workout_id: WORKOUT_ID, item_id: ITEM_ID, confirm: true },
    TOKEN,
  );
  assert.equal(stub.calls[6].method, "DELETE");
  assert.equal(stub.calls[6].pathname, `/api/exercise/workouts/${WORKOUT_ID}/items/${ITEM_ID}`);

  await dispatchTool(
    "workout_reorder_items",
    { workout_id: WORKOUT_ID, item_ids: [ITEM_ID] },
    TOKEN,
  );
  assert.equal(stub.calls[7].method, "POST");
  assert.equal(stub.calls[7].pathname, `/api/exercise/workouts/${WORKOUT_ID}/items/reorder`);
  assert.deepEqual(stub.calls[7].body, { ordered_item_ids: [ITEM_ID] });

  await dispatchTool("workout_set_status", { workout_id: WORKOUT_ID, status: "planned" }, TOKEN);
  assert.equal(stub.calls[8].method, "PATCH");
  assert.equal(stub.calls[8].pathname, `/api/exercise/workouts/${WORKOUT_ID}/status`);
  assert.deepEqual(stub.calls[8].body, { status: "planned" });

  await dispatchTool("workout_skip", { workout_id: WORKOUT_ID }, TOKEN);
  assert.equal(stub.calls[9].method, "POST");
  assert.equal(stub.calls[9].pathname, `/api/exercise/workouts/${WORKOUT_ID}/skip`);
  assert.deepEqual(stub.calls[9].body, {});

  await dispatchTool("workout_delete", { workout_id: WORKOUT_ID, confirm: true }, TOKEN);
  assert.equal(stub.calls[10].method, "DELETE");
  assert.equal(stub.calls[10].pathname, `/api/exercise/workouts/${WORKOUT_ID}`);

  await dispatchTool("workout_duplicate", { workout_id: WORKOUT_ID, new_date: "2026-10-04" }, TOKEN);
  assert.equal(stub.calls[11].method, "POST");
  assert.equal(stub.calls[11].pathname, `/api/exercise/workouts/${WORKOUT_ID}/duplicate`);
  assert.deepEqual(stub.calls[11].body, { new_date: "2026-10-04" });

  await dispatchTool("save_as_template", { workout_id: WORKOUT_ID }, TOKEN);
  assert.equal(stub.calls[12].method, "POST");
  assert.equal(stub.calls[12].pathname, `/api/exercise/workouts/${WORKOUT_ID}/save-as-template`);

  await dispatchTool("list_templates", {}, TOKEN);
  assert.equal(stub.calls[13].method, "GET");
  assert.equal(stub.calls[13].pathname, "/api/exercise/templates");

  await dispatchTool("create_from_template", { template_id: TEMPLATE_ID, date: "2026-10-05" }, TOKEN);
  assert.equal(stub.calls[14].method, "POST");
  assert.equal(stub.calls[14].pathname, `/api/exercise/templates/${TEMPLATE_ID}/create`);
  assert.deepEqual(stub.calls[14].body, { date: "2026-10-05" });

  await dispatchTool("session_start", { workout_id: WORKOUT_ID }, TOKEN);
  assert.equal(stub.calls[15].method, "POST");
  assert.equal(stub.calls[15].pathname, "/api/exercise/sessions");
  assert.deepEqual(stub.calls[15].body, { workout_id: WORKOUT_ID });

  await dispatchTool(
    "session_log_set",
    { session_id: SESSION_ID, workout_item_id: ITEM_ID, set_number: 1, reps: 10, weight: 5 },
    TOKEN,
  );
  assert.equal(stub.calls[16].method, "PUT");
  assert.equal(stub.calls[16].pathname, `/api/exercise/sessions/${SESSION_ID}/sets`);
  assert.deepEqual(stub.calls[16].body, {
    workout_item_id: ITEM_ID,
    set_number: 1,
    reps: 10,
    weight: 5,
  });

  await dispatchTool("session_list", { from: "2026-10-01", to: "2026-10-07" }, TOKEN);
  assert.equal(stub.calls[17].method, "GET");
  assert.equal(stub.calls[17].pathname, "/api/exercise/sessions");
  assert.equal(stub.calls[17].params.get("from"), "2026-10-01");

  await dispatchTool("session_get", { session_id: SESSION_ID }, TOKEN);
  assert.equal(stub.calls[18].method, "GET");
  assert.equal(stub.calls[18].pathname, `/api/exercise/sessions/${SESSION_ID}`);

  await dispatchTool(
    "session_update",
    { session_id: SESSION_ID, rpe: null, set_logs: [{ workout_item_id: ITEM_ID, set_number: 1, reps: 9 }] },
    TOKEN,
  );
  assert.equal(stub.calls[19].method, "PATCH");
  assert.equal(stub.calls[19].pathname, `/api/exercise/sessions/${SESSION_ID}`);
  assert.deepEqual(stub.calls[19].body, {
    rpe: null,
    set_logs: [{ workout_item_id: ITEM_ID, set_number: 1, reps: 9 }],
  });

  await dispatchTool("session_delete", { session_id: SESSION_ID, confirm: true }, TOKEN);
  assert.equal(stub.calls[20].method, "DELETE");
  assert.equal(stub.calls[20].pathname, `/api/exercise/sessions/${SESSION_ID}`);

  await dispatchTool("history_by_exercise", { exercise_id: "Push-Ups" }, TOKEN);
  assert.equal(stub.calls[21].method, "GET");
  assert.equal(stub.calls[21].pathname, "/api/exercise/history/by-exercise/Push-Ups");

  await dispatchTool("history_by_muscle", { muscle: "chest" }, TOKEN);
  assert.equal(stub.calls[22].method, "GET");
  assert.equal(stub.calls[22].pathname, "/api/exercise/history/by-muscle/chest");

  await dispatchTool("stats_get", {}, TOKEN);
  assert.equal(stub.calls[23].method, "GET");
  assert.equal(stub.calls[23].pathname, "/api/exercise/stats");
  assert.equal(stub.calls[23].params.get("range"), "30d");

  await dispatchTool("stats_get", { range: "7d" }, TOKEN);
  assert.equal(stub.calls[24].params.get("range"), "7d");
});

test("body and measurement tools map endpoints, defaults, ranges and explicit null semantics", async (t) => {
  const stub = stubFetch(() => jsonResponse({ ok: true }));
  t.after(() => stub.restore());

  await dispatchTool("get_body", {}, TOKEN);
  assert.equal(stub.calls[0].method, "GET");
  assert.equal(stub.calls[0].pathname, "/api/exercise/body");
  assert.equal(stub.calls[0].params.get("range"), "90d");
  assert.equal(stub.calls[0].headers.Authorization, `Bearer ${TOKEN}`);

  await dispatchTool("get_body", { range: "365d" }, TOKEN);
  assert.equal(stub.calls[1].method, "GET");
  assert.equal(stub.calls[1].pathname, "/api/exercise/body");
  assert.equal(stub.calls[1].params.get("range"), "365d");

  await dispatchTool("log_weight", { weight_kg: 78.5, notes: "Pesaje" }, TOKEN);
  assert.equal(stub.calls[2].method, "PUT");
  assert.equal(stub.calls[2].pathname, "/api/exercise/measurements");
  assert.deepEqual(stub.calls[2].body, {
    weight_kg: 78.5,
    notes: "Pesaje",
    source: "agent",
  });

  await dispatchTool(
    "log_weight",
    { date: "2026-10-03", weight_kg: "78.50", body_fat_pct: 18.2, waist_cm: 88, notes: "ok" },
    TOKEN,
  );
  assert.equal(stub.calls[3].method, "PUT");
  assert.equal(stub.calls[3].pathname, "/api/exercise/measurements");
  assert.deepEqual(stub.calls[3].body, {
    date: "2026-10-03",
    weight_kg: "78.50",
    body_fat_pct: 18.2,
    waist_cm: 88,
    notes: "ok",
    source: "agent",
  });

  await dispatchTool("list_measurements", { from: "2026-09-01", to: "2026-10-03" }, TOKEN);
  assert.equal(stub.calls[4].method, "GET");
  assert.equal(stub.calls[4].pathname, "/api/exercise/measurements");
  assert.equal(stub.calls[4].params.get("from"), "2026-09-01");
  assert.equal(stub.calls[4].params.get("to"), "2026-10-03");

  await dispatchTool("list_measurements", {}, TOKEN);
  assert.equal(stub.calls[5].method, "GET");
  assert.equal(stub.calls[5].pathname, "/api/exercise/measurements");
  assert.equal(stub.calls[5].params.get("from"), null);
  assert.equal(stub.calls[5].params.get("to"), null);

  await dispatchTool(
    "update_measurement",
    { date: "2026-10-03", weight_kg: 77.5, body_fat_pct: null, waist_cm: null, notes: null },
    TOKEN,
  );
  assert.equal(stub.calls[6].method, "PATCH");
  assert.equal(stub.calls[6].pathname, "/api/exercise/measurements/2026-10-03");
  assert.deepEqual(stub.calls[6].body, {
    weight_kg: 77.5,
    body_fat_pct: null,
    waist_cm: null,
    notes: null,
  });

  await dispatchTool("update_measurement", { date: "2026-10-03", source: "import" }, TOKEN);
  assert.equal(stub.calls[7].method, "PATCH");
  assert.equal(stub.calls[7].pathname, "/api/exercise/measurements/2026-10-03");
  assert.deepEqual(stub.calls[7].body, { source: "import" });

  await dispatchTool("delete_measurement", { date: "2026-10-03", confirm: true }, TOKEN);
  assert.equal(stub.calls[8].method, "DELETE");
  assert.equal(stub.calls[8].pathname, "/api/exercise/measurements/2026-10-03");
});

test("body, measurement and media tools reject invalid input before any backend call", async (t) => {
  let fetchCalls = 0;
  const stub = stubFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  t.after(() => stub.restore());

  await assert.rejects(() => dispatchTool("get_body", { range: "366d" }, TOKEN), /365/);
  await assert.rejects(() => dispatchTool("get_body", { range: "30" }, TOKEN), /range must/);
  await assert.rejects(() => dispatchTool("log_weight", {}, TOKEN), /weight_kg/);
  await assert.rejects(() => dispatchTool("log_weight", { weight_kg: 10 }, TOKEN), /20|500/);
  await assert.rejects(() => dispatchTool("log_weight", { weight_kg: "80.123" }, TOKEN), /decimal|2/);
  await assert.rejects(
    () => dispatchTool("log_weight", { weight_kg: 80, date: "2026-02-30" }, TOKEN),
    /calendar/,
  );
  await assert.rejects(
    () => dispatchTool("list_measurements", { from: "2026-10-05", to: "2026-10-01" }, TOKEN),
    /to must be/,
  );
  await assert.rejects(
    () => dispatchTool("list_measurements", { from: "10/01/2026" }, TOKEN),
    /YYYY-MM-DD/,
  );
  await assert.rejects(
    () => dispatchTool("update_measurement", { date: "2026-10-03" }, TOKEN),
    /at least one/,
  );
  await assert.rejects(
    () => dispatchTool("update_measurement", { date: "2026-10-03", weight_kg: null }, TOKEN),
    /weight_kg|invalid/i,
  );
  await assert.rejects(
    () => dispatchTool("delete_measurement", { confirm: true }, TOKEN),
    /date/,
  );
  await assert.rejects(
    () => dispatchTool("set_exercise_media", { exercise_id: "Push-Ups", confirm: true }, TOKEN),
    /media/,
  );
  await assert.rejects(
    () =>
      dispatchTool(
        "set_exercise_media",
        { exercise_id: "Push-Ups", media: [{ url: "http://example.com/a.jpg" }], confirm: true },
        TOKEN,
      ),
    /https/,
  );
  await assert.rejects(
    () =>
      dispatchTool(
        "set_exercise_media",
        {
          exercise_id: "Push-Ups",
          media: [{ url: "https://example.com/a.jpg", type: "audio" }],
          confirm: true,
        },
        TOKEN,
      ),
    /image|gif|video|youtube/,
  );
  await assert.rejects(
    () =>
      dispatchTool(
        "remove_exercise_media",
        { exercise_id: "Push-Ups", media_id: "not-a-uuid", confirm: true },
        TOKEN,
      ),
    /uuid/i,
  );
  assert.equal(fetchCalls, 0, "validation must not reach the backend");
});

test("profile, context and catalog pass body/profile/media extensions through", async (t) => {
  const profilePayload = {
    user_id: WORKOUT_ID,
    equipment: ["mat"],
    level: "beginner",
    goals: "fuerza",
    limitations: "Ninguna",
    days_per_week: 4,
    default_minutes: 20,
    notes: null,
    height_cm: 175,
    birth_date: "1996-05-10",
    sex_for_formula: "male",
    activity_level: "moderate",
    target_weight_kg: 75,
    bmr_override_kcal: 1800,
  };
  const mediaItem = {
    id: MEDIA_ID,
    exercise_id: "Push-Ups",
    type: "youtube",
    url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    position: 0,
    source: "manual",
    license: "CC BY-SA 4.0",
    attribution_text: "Demo",
    match_confidence: "manual",
  };
  const bodyPayload = {
    today: "2026-10-03",
    height_cm: 175,
    height: 175,
    age: 30,
    current_weight: 78.5,
    bmi: 25.6,
    bmi_category: "sobrepeso",
    bmr_kcal: 1700,
    bmr_source: "estimation",
    bmr_label: "estimación",
    tdee_kcal: 2635,
    tdee_label: "estimación",
    trend: { change_7d: -0.2, moving_average_7d: [] },
    missing_fields: [],
    hints: [],
  };
  const contextPayload = {
    today: "2026-10-03",
    body: bodyPayload,
    profile: profilePayload,
    profile_complete: true,
    planned_workouts: [
      {
        id: WORKOUT_ID,
        items: [
          { exercise_id: "Push-Ups", has_media: true },
          { exercise_id: "Jumping Jacks", has_media: false },
        ],
      },
    ],
    unconfirmed_past: [
      { id: TEMPLATE_ID, items: [{ custom_name: "Movilidad", has_media: false }] },
    ],
  };
  const stub = stubFetch((call) => {
    if (call.pathname === "/api/exercise/context") return jsonResponse(contextPayload);
    if (call.pathname === "/api/exercise/profile" && call.method === "GET") {
      return jsonResponse(profilePayload);
    }
    if (call.pathname === "/api/exercise/profile" && call.method === "PUT") {
      return jsonResponse(profilePayload);
    }
    if (call.pathname === "/api/exercise/catalog") {
      return jsonResponse([{ id: "Push-Ups", media: [mediaItem] }]);
    }
    if (call.pathname === "/api/exercise/catalog/Push-Ups") {
      return jsonResponse({ id: "Push-Ups", media: [mediaItem] });
    }
    return jsonResponse({ ok: true });
  });
  t.after(() => stub.restore());

  const contextOut = JSON.parse(await dispatchTool("get_context", {}, TOKEN));
  assert.deepEqual(contextOut.body, bodyPayload);
  assert.equal(contextOut.planned_workouts[0].items[0].has_media, true);
  assert.equal(contextOut.planned_workouts[0].items[1].has_media, false);
  assert.equal(contextOut.unconfirmed_past[0].items[0].has_media, false);

  const profileOut = JSON.parse(await dispatchTool("get_profile", {}, TOKEN));
  assert.equal(profileOut.height_cm, 175);
  assert.equal(profileOut.birth_date, "1996-05-10");
  assert.equal(profileOut.sex_for_formula, "male");
  assert.equal(profileOut.activity_level, "moderate");
  assert.equal(profileOut.target_weight_kg, 75);
  assert.equal(profileOut.bmr_override_kcal, 1800);

  const profileInput = {
    equipment: ["mat"],
    level: "beginner",
    goals: "fuerza",
    limitations: "Ninguna",
    days_per_week: 4,
    default_minutes: 20,
    height_cm: 175,
    birth_date: "1996-05-10",
    sex_for_formula: "male",
    activity_level: "moderate",
    target_weight_kg: 75,
    bmr_override_kcal: 1800,
  };
  await dispatchTool("update_profile", { ...profileInput, confirm: true }, TOKEN);
  assert.equal(stub.calls[2].method, "PUT");
  assert.equal(stub.calls[2].pathname, "/api/exercise/profile");
  assert.deepEqual(stub.calls[2].body, profileInput);

  await dispatchTool(
    "update_profile",
    {
      equipment: ["mat"],
      height_cm: null,
      birth_date: null,
      sex_for_formula: null,
      activity_level: null,
      target_weight_kg: null,
      bmr_override_kcal: null,
      confirm: true,
    },
    TOKEN,
  );
  assert.deepEqual(stub.calls[3].body, {
    equipment: ["mat"],
    height_cm: null,
    birth_date: null,
    sex_for_formula: null,
    activity_level: null,
    target_weight_kg: null,
    bmr_override_kcal: null,
  });

  const listOut = JSON.parse(await dispatchTool("search_catalog", { search: "push" }, TOKEN));
  assert.deepEqual(listOut[0].media, [mediaItem]);
  const getOut = JSON.parse(await dispatchTool("get_exercise", { id: "Push-Ups" }, TOKEN));
  assert.deepEqual(getOut.media, [mediaItem]);
});

test("media tools map to catalog media endpoints and preserve empty replacement", async (t) => {
  const stub = stubFetch(() => jsonResponse([{ id: MEDIA_ID, type: "youtube" }]));
  t.after(() => stub.restore());

  const media = [
    {
      type: "youtube",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source: "manual",
      license: "CC BY-SA 4.0",
      attribution_text: "Demo",
    },
  ];
  await dispatchTool("set_exercise_media", { exercise_id: "Push-Ups", media, confirm: true }, TOKEN);
  assert.equal(stub.calls[0].method, "PUT");
  assert.equal(stub.calls[0].pathname, "/api/exercise/catalog/Push-Ups/media");
  assert.deepEqual(stub.calls[0].body, { media });
  assert.equal(stub.calls[0].headers.Authorization, `Bearer ${TOKEN}`);

  await dispatchTool("set_exercise_media", { exercise_id: "custom-1", media: [], confirm: true }, TOKEN);
  assert.equal(stub.calls[1].method, "PUT");
  assert.equal(stub.calls[1].pathname, "/api/exercise/catalog/custom-1/media");
  assert.deepEqual(stub.calls[1].body, { media: [] });

  await dispatchTool(
    "remove_exercise_media",
    { exercise_id: "Push-Ups", media_id: MEDIA_ID, confirm: true },
    TOKEN,
  );
  assert.equal(stub.calls[2].method, "DELETE");
  assert.equal(stub.calls[2].pathname, `/api/exercise/catalog/Push-Ups/media/${MEDIA_ID}`);
});

test("zod validation rejects bad ranges, dates, missing reps/duration and forbidden status targets", async (t) => {
  let fetchCalls = 0;
  const stub = stubFetch(() => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  t.after(() => stub.restore());

  await assert.rejects(
    () => dispatchTool("workout_complete", { workout_id: WORKOUT_ID, rpe: 11 }, TOKEN),
    /invalid arguments for workout_complete.*rpe/s,
  );
  await assert.rejects(
    () => dispatchTool("session_finish", { session_id: SESSION_ID, energy: 0 }, TOKEN),
    /energy/,
  );
  await assert.rejects(
    () => dispatchTool("session_log_set", { session_id: SESSION_ID, workout_item_id: ITEM_ID, set_number: 1 }, TOKEN),
    /reps or duration_seconds/,
  );
  await assert.rejects(
    () => dispatchTool(
      "workout_create",
      { date: "2026-10-03", title: "x", items: [{ custom_name: "Movilidad", sets: 1 }] },
      TOKEN,
    ),
    /reps or duration_seconds/,
  );
  await assert.rejects(
    () => dispatchTool("workout_create", { date: "2026-02-30", title: "x" }, TOKEN),
    /valid calendar date/,
  );
  await assert.rejects(
    () => dispatchTool("workout_set_status", { workout_id: WORKOUT_ID, status: "done" }, TOKEN),
    /workout_complete/,
  );
  await assert.rejects(
    () => dispatchTool("workout_set_status", { workout_id: WORKOUT_ID, status: "skipped" }, TOKEN),
    /workout_skip/,
  );
  await assert.rejects(
    () => dispatchTool("search_catalog", { limit: 201 }, TOKEN),
    /200|<=200/,
  );
  await assert.rejects(
    () => dispatchTool("stats_get", { range: "366d" }, TOKEN),
    /365/,
  );
  await assert.rejects(
    () => dispatchTool("session_start", {}, TOKEN),
    /workout_id/,
  );
  assert.equal(fetchCalls, 0, "validation must not reach the backend");
});

test("backend validation/conflict messages surface actionably without raw-body-only errors", async (t) => {
  const backendMessage =
    "ya existe una rutina para esa fecha; envía replace=true para reemplazarla";
  const validationMessage =
    "los ejercicios del catálogo base solo permiten editar name_es, instructions_es y active; crea un ejercicio personalizado para cambiar el resto";
  const stub = stubFetch((call) =>
    call.pathname === "/api/exercise/workouts"
      ? jsonResponse({ error: { code: "CONFLICT", message: backendMessage } }, 409)
      : jsonResponse({ error: { code: "VALIDATION_ERROR", message: validationMessage } }, 422),
  );
  t.after(() => stub.restore());

  await assert.rejects(
    () => dispatchTool("workout_create", { date: "2026-10-03", title: "Hoy" }, TOKEN),
    (err) => {
      assert.equal(err.name, "ApiError");
      assert.equal(err.status, 409);
      assert.match(err.message, /personal-dashboard API 409: CONFLICT:/);
      assert.ok(err.message.includes(backendMessage), "message must include the backend instruction");
      assert.equal(err.body, JSON.stringify({ error: { code: "CONFLICT", message: backendMessage } }));
      return true;
    },
  );

  await assert.rejects(
    () => dispatchTool("upsert_exercise", { id: "3_4_Sit-Up", name: "Changed" }, TOKEN),
    (err) => {
      assert.equal(err.status, 422);
      assert.match(err.message, /VALIDATION_ERROR/);
      assert.ok(err.message.includes(validationMessage));
      return true;
    },
  );
});

test("coach guide is served as an MCP resource and prompt over the real HTTP transport", async (t) => {
  const { app, sessions } = createApp({ validateToken: acceptToken });
  const server = await startServer(app);
  t.after(async () => {
    closeSessions(sessions);
    await server.close();
  });

  const init = await initialize(server.base, TOKEN);
  assert.equal(init.status, 200);
  const sessionId = init.sessionId;
  const capabilities = init.messages.find((m) => m.id === 1)?.result?.capabilities;
  assert.ok(capabilities?.resources, "server must advertise resources capability");
  assert.ok(capabilities?.prompts, "server must advertise prompts capability");

  const callRpc = async (id, method, params = {}) => {
    const out = await readResponse(
      await postRpc(server.base, {
        body: { jsonrpc: "2.0", id, method, params },
        token: TOKEN,
        sessionId,
      }),
    );
    assert.equal(out.status, 200);
    return out.messages.find((m) => m.id === id)?.result;
  };

  const list = await callRpc(5, "resources/list");
  const resource = list.resources.find((r) => r.uri === COACH_GUIDE_URI);
  assert.ok(resource, "coach guide resource must be listed");
  assert.equal(resource.mimeType, "text/markdown");

  const read = await callRpc(6, "resources/read", { uri: COACH_GUIDE_URI });
  const text = read.contents[0].text;
  assert.equal(read.contents[0].mimeType, "text/markdown");
  assert.equal(text, COACH_GUIDE_TEXT);
  for (let n = 1; n <= 12; n += 1) {
    assert.match(text, new RegExp(`^${n}\\. `, "m"), `rule ${n} must be present`);
  }
  assert.match(text, /^1\. Llamar get_context primero\.$/m);
  assert.match(text, /^12\. Sin consejos médicos: ante dolor, sugerir descansar o consultar a un profesional\.$/m);
  const newRules = [
    "1. Usar el bloque body para calibrar intensidad, impacto y descansos.",
    "2. El IMC es una referencia, no un diagnóstico, y no distingue músculo de grasa.",
    "3. Con bajo peso u obesidad, preferir ejercicios de bajo impacto y progresión conservadora.",
    "4. No recetar dietas ni déficits calóricos; solo informar TMB y TDEE como datos.",
    "5. Si faltan datos, preguntármelos por chat y guardarlos.",
    "6. Pedirme el peso si llevo más de 14 días sin registrarlo, sin insistir.",
    "7. Preferir ejercicios que tengan ayuda visual cuando haya alternativas equivalentes; si usa uno sin media, puede intentar adjuntar un video con set_exercise_media.",
  ];
  for (const rule of newRules) {
    assert.ok(text.includes(rule), `missing new coach rule: ${rule}`);
  }
  const ruleLines = text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.equal(ruleLines.length, 19, "guide must have 12 base + 7 body/media rules");
  assert.match(resource.description, /cuerpo/i);
  assert.match(resource.description, /19 reglas/);

  const prompts = await callRpc(7, "prompts/list");
  const prompt = prompts.prompts.find((p) => p.name === COACH_GUIDE_PROMPT_NAME);
  assert.ok(prompt, "coach prompt must be listed");
  assert.match(prompt.description, /19 reglas/);

  const gotPrompt = await callRpc(8, "prompts/get", {
    name: COACH_GUIDE_PROMPT_NAME,
    arguments: {},
  });
  assert.equal(gotPrompt.messages.length, 1);
  assert.equal(gotPrompt.messages[0].role, "user");
  assert.equal(gotPrompt.messages[0].content.type, "text");
  assert.equal(gotPrompt.messages[0].content.text, COACH_GUIDE_TEXT);

  // Auth is still enforced before the transport for resources/prompts.
  const unauth = await postRpc(server.base, {
    body: {
      jsonrpc: "2.0",
      id: 9,
      method: "resources/list",
      params: {},
    },
  });
  await unauth.text();
  assert.equal(unauth.status, 401);
});

test("offline smoke script executes every new exercise tool and exits zero", () => {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const output = execFileSync(process.execPath, ["scripts/smoke-exercise-tools.mjs"], {
    cwd,
    encoding: "utf8",
  });
  assert.match(output, /smoke-exercise-tools: OK/);
  assert.match(output, new RegExp(`${EXPECTED_EXERCISE_TOOLS.length} tools`));
});
