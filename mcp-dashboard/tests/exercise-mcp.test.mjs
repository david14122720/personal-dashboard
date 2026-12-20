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

const EXPECTED_EXERCISE_TOOLS = [
  "get_context",
  "get_profile",
  "update_profile",
  "search_catalog",
  "get_exercise",
  "upsert_exercise",
  "delete_exercise",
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
    { equipment: ["mat", "bands"], level: "beginner", limitations: "Ninguna" },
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

  await dispatchTool("delete_exercise", { id: "custom-1" }, TOKEN);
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
    { workout_id: WORKOUT_ID, items: [{ exercise_id: "Push-Ups", reps: 8 }] },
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

  await dispatchTool("workout_remove_item", { workout_id: WORKOUT_ID, item_id: ITEM_ID }, TOKEN);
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

  await dispatchTool("workout_delete", { workout_id: WORKOUT_ID }, TOKEN);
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

  await dispatchTool("session_delete", { session_id: SESSION_ID }, TOKEN);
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

  const prompts = await callRpc(7, "prompts/list");
  const prompt = prompts.prompts.find((p) => p.name === COACH_GUIDE_PROMPT_NAME);
  assert.ok(prompt, "coach prompt must be listed");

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
