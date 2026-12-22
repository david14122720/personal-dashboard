#!/usr/bin/env node
// Offline smoke test for EVERY exercise MCP tool (T3 / phase 2b).
//
// Runs after `npm run build` with Node only: it imports the compiled tool
// registry, replaces globalThis.fetch with a deterministic recorder, dispatches
// every exercise tool through the real dispatchTool path (Zod validation,
// client URL/method/body construction, auth forwarding) and asserts:
//   - every exercise tool definition is advertised and invoked,
//   - each request targets the expected /api/exercise URL + HTTP method,
//   - request bodies/query params match the backend contract,
//   - workout_complete / session_finish send completed_by="agent_on_user_request",
//   - workout_create defaults source="agent" and surfaces backend warnings,
//   - log_weight sends source="agent", update_measurement preserves explicit
//     null fields, and media tools target the catalog media endpoints.
// Exits non-zero on any failure. No backend, database or network is needed.

import assert from "node:assert/strict";
import { dispatchTool, toolDefinitions } from "../dist/tools.js";
import { exerciseToolNames } from "../dist/exercise-tools.js";

const TOKEN = "pd_smoke_exercise_token";
const BASE = "http://exercise-smoke.invalid/api";
process.env.PERSONAL_DASHBOARD_API_URL = BASE;

const W = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";
const ITEM1 = "33333333-3333-4333-8333-333333333333";
const ITEM2 = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const TEMPLATE = "66666666-6666-4666-8666-666666666666";
const SETLOG = "77777777-7777-4777-8777-777777777777";
const MEDIA = "88888888-8888-4888-8888-888888888888";

const EXPECTED_TOOLS = [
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

const calls = [];
const warnings = ["estimated_minutes (25) se desvía más de 15% de planned_minutes (20)"];

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 204 ? "No Content" : "OK",
    text: async () => body,
  };
}

function respond(method, pathname) {
  if (method === "DELETE") return response(204, "");
  if (method === "POST" && pathname === "/api/exercise/workouts") {
    return response(
      201,
      JSON.stringify({ id: W2, date: "2026-10-03", title: "Hoy", source: "agent", warnings }),
    );
  }
  if (method === "GET" && pathname === "/api/exercise/catalog") return response(200, "[]");
  if (method === "GET" && pathname === "/api/exercise/workouts") return response(200, "[]");
  if (method === "GET" && pathname === "/api/exercise/templates") return response(200, "[]");
  if (method === "GET" && pathname === "/api/exercise/sessions") return response(200, "[]");
  if (method === "GET" && pathname === "/api/exercise/context") {
    return response(200, JSON.stringify({ today: "2026-10-03", planned_workouts: [] }));
  }
  if (method === "PUT" && pathname === "/api/exercise/sessions/" + SESSION + "/sets") {
    return response(200, JSON.stringify({ id: SETLOG, set_number: 2 }));
  }
  if (method === "POST" && pathname === "/api/exercise/sessions") {
    return response(201, JSON.stringify({ id: SESSION, workout_id: W }));
  }
  return response(200, "{}");
}

globalThis.fetch = async (url, init = {}) => {
  const parsedUrl = new URL(String(url));
  const method = (init.method ?? "GET").toUpperCase();
  let body;
  if (typeof init.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  calls.push({
    url: String(url),
    pathname: parsedUrl.pathname,
    params: parsedUrl.searchParams,
    method,
    headers: init.headers ?? {},
    body,
  });
  return respond(method, parsedUrl.pathname);
};

const failures = [];
const invoked = new Set();
let assertions = 0;

function ok(condition, message) {
  assertions += 1;
  assert.ok(condition, message);
}

function eq(actual, expected, message) {
  assertions += 1;
  assert.deepEqual(actual, expected, message);
}

function expectCall(call, method, pathname, checkBody) {
  ok(call !== undefined, `expected a backend call for ${method} ${pathname}`);
  eq(call.method, method, `method for ${pathname}`);
  eq(call.pathname, pathname, `pathname for ${method} ${pathname}`);
  ok(
    call.headers.Authorization === `Bearer ${TOKEN}`,
    `Authorization must forward the caller token on ${method} ${pathname}`,
  );
  if (checkBody) checkBody(call.body, call);
}

async function run(name, args, check) {
  const before = calls.length;
  let result;
  try {
    result = await dispatchTool(name, args, TOKEN);
  } catch (err) {
    failures.push(`${name}: threw ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const newCalls = calls.slice(before);
  try {
    eq(newCalls.length, 1, `${name} must make exactly one backend request`);
    check(newCalls[0], result);
    invoked.add(name);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  // 1. Definition coverage: expected list == registered exercise tools == advertised.
  const advertised = toolDefinitions.map((def) => def.name);
  const expectedSorted = [...EXPECTED_TOOLS].sort();
  const registeredSorted = [...exerciseToolNames].sort();
  if (JSON.stringify(expectedSorted) !== JSON.stringify(registeredSorted)) {
    failures.push(
      `exerciseToolNames mismatch: missing=${EXPECTED_TOOLS.filter((n) => !exerciseToolNames.includes(n)).join(",") || "-"} extra=${exerciseToolNames.filter((n) => !EXPECTED_TOOLS.includes(n)).join(",") || "-"}`,
    );
  }
  for (const name of EXPECTED_TOOLS) {
    if (!advertised.includes(name)) failures.push(`toolDefinitions missing ${name}`);
  }
  if (new Set(advertised).size !== advertised.length) {
    failures.push("toolDefinitions contain duplicate names");
  }

  // 2. Execute every tool.
  await run("get_context", {}, (call) => {
    expectCall(call, "GET", "/api/exercise/context");
    eq(call.params.get("days_back"), "14", "days_back default 14");
    eq(call.params.get("days_ahead"), "3", "days_ahead default 3");
  });

  await run("get_profile", {}, (call) => {
    expectCall(call, "GET", "/api/exercise/profile");
  });

  await run(
    "update_profile",
    {
      equipment: ["mat", "bands"],
      level: "beginner",
      limitations: "Ninguna",
      default_minutes: 20,
      height_cm: 175,
      birth_date: "1996-05-10",
      sex_for_formula: "male",
      activity_level: "moderate",
      target_weight_kg: 75,
      bmr_override_kcal: 1800,
      confirm: true,
    },
    (call) => {
      expectCall(call, "PUT", "/api/exercise/profile", (body) => {
        eq(body.equipment, ["mat", "bands"], "update_profile equipment");
        eq(body.level, "beginner", "update_profile level");
        eq(body.limitations, "Ninguna", "update_profile limitations");
        eq(body.default_minutes, 20, "update_profile default_minutes");
        eq(body.height_cm, 175, "update_profile height_cm");
        eq(body.birth_date, "1996-05-10", "update_profile birth_date");
        eq(body.sex_for_formula, "male", "update_profile sex_for_formula");
        eq(body.activity_level, "moderate", "update_profile activity_level");
        eq(body.target_weight_kg, 75, "update_profile target_weight_kg");
        eq(body.bmr_override_kcal, 1800, "update_profile bmr_override_kcal");
      });
    },
  );

  await run(
    "search_catalog",
    { search: "push", muscle: "chest", equipment: "dumbbell", level: "beginner", category: "strength", home_only: true, limit: 10 },
    (call) => {
      expectCall(call, "GET", "/api/exercise/catalog");
      eq(call.params.get("q"), "push", "search maps to q");
      eq(call.params.get("muscle"), "chest", "muscle filter");
      eq(call.params.get("equipment"), "dumbbell", "equipment filter");
      eq(call.params.get("level"), "beginner", "level filter");
      eq(call.params.get("category"), "strength", "category filter");
      eq(call.params.get("home_only"), "true", "home_only filter");
      eq(call.params.get("limit"), "10", "limit filter");
    },
  );

  await run("get_exercise", { id: "Push-Ups" }, (call) => {
    expectCall(call, "GET", "/api/exercise/catalog/Push-Ups");
  });

  await run(
    "upsert_exercise",
    {
      name: "Band Pull Apart",
      equipment: ["bands"],
      primary_muscles: ["shoulders"],
      instructions: ["Tira la banda hasta el pecho"],
    },
    (call) => {
      expectCall(call, "POST", "/api/exercise/catalog", (body) => {
        eq(body.name, "Band Pull Apart", "create sends name");
        eq(body.id, undefined, "create must not send id");
        eq(body.equipment, ["bands"], "create sends equipment");
        eq(body.primary_muscles, ["shoulders"], "create sends muscles");
      });
    },
  );

  await run("upsert_exercise", { id: "3_4_Sit-Up", name_es: "Abdominales 3/4" }, (call) => {
    expectCall(call, "PATCH", "/api/exercise/catalog/3_4_Sit-Up", (body) => {
      eq(body, { name_es: "Abdominales 3/4" }, "translation patch body");
    });
  });

  await run("delete_exercise", { id: "custom-band", confirm: true }, (call) => {
    expectCall(call, "DELETE", "/api/exercise/catalog/custom-band");
  });

  await run("get_body", { range: "30d" }, (call) => {
    expectCall(call, "GET", "/api/exercise/body");
    eq(call.params.get("range"), "30d", "get_body range");
  });

  await run(
    "log_weight",
    {
      date: "2026-10-03",
      weight_kg: 78.5,
      body_fat_pct: 18.2,
      waist_cm: 88,
      notes: "Pesaje matutino",
    },
    (call) => {
      expectCall(call, "PUT", "/api/exercise/measurements", (body) => {
        eq(
          body,
          {
            date: "2026-10-03",
            weight_kg: 78.5,
            body_fat_pct: 18.2,
            waist_cm: 88,
            notes: "Pesaje matutino",
            source: "agent",
          },
          "log_weight body with source agent",
        );
        eq(body.source, "agent", "log_weight source must be agent");
      });
    },
  );

  await run("list_measurements", { from: "2026-09-01", to: "2026-10-03" }, (call) => {
    expectCall(call, "GET", "/api/exercise/measurements");
    eq(call.params.get("from"), "2026-09-01", "list_measurements from");
    eq(call.params.get("to"), "2026-10-03", "list_measurements to");
  });

  await run(
    "update_measurement",
    { date: "2026-10-03", weight_kg: 78, body_fat_pct: null, notes: "Ajuste" },
    (call) => {
      expectCall(call, "PATCH", "/api/exercise/measurements/2026-10-03", (body) => {
        eq(
          body,
          { weight_kg: 78, body_fat_pct: null, notes: "Ajuste" },
          "update_measurement partial body keeps explicit null",
        );
        eq(body.date, undefined, "update_measurement must not leak date in body");
      });
    },
  );

  await run("delete_measurement", { date: "2026-10-03", confirm: true }, (call) => {
    expectCall(call, "DELETE", "/api/exercise/measurements/2026-10-03");
  });

  await run(
    "set_exercise_media",
    {
      exercise_id: "Push-Ups",
      confirm: true,
      media: [
        {
          type: "youtube",
          url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          source: "manual",
          license: "CC BY-SA 4.0",
          attribution_text: "Demo de Push-Ups",
        },
      ],
    },
    (call) => {
      expectCall(call, "PUT", "/api/exercise/catalog/Push-Ups/media", (body) => {
        eq(
          body,
          {
            media: [
              {
                type: "youtube",
                url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                source: "manual",
                license: "CC BY-SA 4.0",
                attribution_text: "Demo de Push-Ups",
              },
            ],
          },
          "set_exercise_media body",
        );
      });
    },
  );

  await run(
    "remove_exercise_media",
    { exercise_id: "Push-Ups", media_id: MEDIA, confirm: true },
    (call) => {
      expectCall(call, "DELETE", `/api/exercise/catalog/Push-Ups/media/${MEDIA}`);
    },
  );

  await run(
    "workout_create",
    {
      date: "2026-10-03",
      title: "Hoy: cuerpo completo",
      focus: "full body",
      planned_minutes: 20,
      estimated_minutes: 25,
      equipment: ["mat", "bands"],
      coach_notes: "Rotación según historial",
      items: [
        { phase: "warmup", custom_name: "Movilidad", sets: 1, duration_seconds: 180, rest_seconds: 30 },
        { phase: "main", exercise_id: "Push-Ups", sets: 3, reps: 10, rest_seconds: 60 },
      ],
    },
    (call, result) => {
      expectCall(call, "POST", "/api/exercise/workouts", (body) => {
        eq(body.source, "agent", "workout_create source defaults to agent from MCP");
        eq(body.date, "2026-10-03", "workout_create date");
        eq(body.items.length, 2, "workout_create sends complete items[]");
        eq(body.items[1].exercise_id, "Push-Ups", "workout_create item exercise_id");
        eq(body.items[1].reps, 10, "workout_create item reps");
        eq(body.items[0].duration_seconds, 180, "workout_create item duration_seconds");
      });
      const parsed = JSON.parse(result);
      ok(Array.isArray(parsed.warnings) && parsed.warnings[0] === warnings[0], "backend warnings must surface");
    },
  );

  await run("workout_list", { from: "2026-10-01", to: "2026-10-07", status: "planned" }, (call) => {
    expectCall(call, "GET", "/api/exercise/workouts");
    eq(call.params.get("from"), "2026-10-01", "workout_list from");
    eq(call.params.get("to"), "2026-10-07", "workout_list to");
    eq(call.params.get("status"), "planned", "workout_list status");
  });

  await run("workout_get", { workout_id: W }, (call) => {
    expectCall(call, "GET", `/api/exercise/workouts/${W}`);
  });

  await run("workout_update", { workout_id: W, title: "Nuevo título", coach_notes: null }, (call) => {
    expectCall(call, "PATCH", `/api/exercise/workouts/${W}`, (body) => {
      eq(body, { title: "Nuevo título", coach_notes: null }, "workout_update partial body keeps explicit null");
    });
  });

  await run(
    "workout_replace_items",
    { workout_id: W, items: [{ phase: "main", exercise_id: "Push-Ups", sets: 3, reps: 12 }], confirm: true },
    (call) => {
      expectCall(call, "PUT", `/api/exercise/workouts/${W}/items`, (body) => {
        eq(body.items.length, 1, "replace_items body");
        eq(body.items[0].reps, 12, "replace_items reps");
        eq(body.workout_id, undefined, "replace_items must not leak workout_id in body");
      });
    },
  );

  await run(
    "workout_add_item",
    { workout_id: W, phase: "main", custom_name: "Plancha", sets: 3, duration_seconds: 30, rest_seconds: 30 },
    (call) => {
      expectCall(call, "POST", `/api/exercise/workouts/${W}/items`, (body) => {
        eq(body.custom_name, "Plancha", "add_item custom_name");
        eq(body.sets, 3, "add_item sets");
        eq(body.rest_seconds, 30, "add_item rest_seconds");
        eq(body.workout_id, undefined, "add_item body is flat WorkoutItemInput");
      });
    },
  );

  await run(
    "workout_update_item",
    { workout_id: W, item_id: ITEM1, reps: 12, notes: "mejor técnica" },
    (call) => {
      expectCall(call, "PATCH", `/api/exercise/workouts/${W}/items/${ITEM1}`, (body) => {
        eq(body, { reps: 12, notes: "mejor técnica" }, "update_item body excludes ids");
      });
    },
  );

  await run("workout_remove_item", { workout_id: W, item_id: ITEM1, confirm: true }, (call) => {
    expectCall(call, "DELETE", `/api/exercise/workouts/${W}/items/${ITEM1}`);
  });

  await run("workout_reorder_items", { workout_id: W, ordered_item_ids: [ITEM2, ITEM1] }, (call) => {
    expectCall(call, "POST", `/api/exercise/workouts/${W}/items/reorder`, (body) => {
      eq(body, { ordered_item_ids: [ITEM2, ITEM1] }, "reorder body");
    });
  });

  await run("workout_set_status", { workout_id: W, status: "in_progress" }, (call) => {
    expectCall(call, "PATCH", `/api/exercise/workouts/${W}/status`, (body) => {
      eq(body, { status: "in_progress" }, "set_status body");
    });
  });

  await run(
    "workout_complete",
    { workout_id: W, rpe: 8, energy: 4, discomfort: "ninguna", notes: "listo" },
    (call) => {
      expectCall(call, "POST", `/api/exercise/workouts/${W}/complete`, (body) => {
        eq(body.completed_by, "agent_on_user_request", "workout_complete completed_by");
        eq(body.rpe, 8, "workout_complete rpe");
        eq(body.energy, 4, "workout_complete energy");
        eq(body.discomfort, "ninguna", "workout_complete discomfort");
        eq(body.notes, "listo", "workout_complete notes");
      });
    },
  );

  await run("workout_skip", { workout_id: W }, (call) => {
    expectCall(call, "POST", `/api/exercise/workouts/${W}/skip`, (body) => {
      eq(body, {}, "workout_skip body");
    });
  });

  await run("workout_delete", { workout_id: W, confirm: true }, (call) => {
    expectCall(call, "DELETE", `/api/exercise/workouts/${W}`);
  });

  await run("workout_duplicate", { workout_id: W, new_date: "2026-10-04" }, (call) => {
    expectCall(call, "POST", `/api/exercise/workouts/${W}/duplicate`, (body) => {
      eq(body, { new_date: "2026-10-04" }, "duplicate body");
    });
  });

  await run("save_as_template", { workout_id: W }, (call) => {
    expectCall(call, "POST", `/api/exercise/workouts/${W}/save-as-template`, (body) => {
      eq(body, {}, "save_as_template body");
    });
  });

  await run("list_templates", {}, (call) => {
    expectCall(call, "GET", "/api/exercise/templates");
  });

  await run("create_from_template", { template_id: TEMPLATE, date: "2026-10-05" }, (call) => {
    expectCall(call, "POST", `/api/exercise/templates/${TEMPLATE}/create`, (body) => {
      eq(body, { date: "2026-10-05" }, "create_from_template body");
    });
  });

  await run("session_start", { workout_id: W }, (call) => {
    expectCall(call, "POST", "/api/exercise/sessions", (body) => {
      eq(body, { workout_id: W }, "session_start requires workout_id");
    });
  });

  await run(
    "session_log_set",
    { session_id: SESSION, workout_item_id: ITEM1, set_number: 2, reps: 10, weight: "12.50" },
    (call) => {
      expectCall(call, "PUT", `/api/exercise/sessions/${SESSION}/sets`, (body) => {
        eq(
          body,
          { workout_item_id: ITEM1, set_number: 2, reps: 10, weight: "12.50" },
          "session_log_set body",
        );
      });
    },
  );

  await run("session_finish", { session_id: SESSION, rpe: 7, energy: 4, notes: "ok" }, (call) => {
    expectCall(call, "POST", `/api/exercise/sessions/${SESSION}/finish`, (body) => {
      eq(body.completed_by, "agent_on_user_request", "session_finish completed_by");
      eq(body.rpe, 7, "session_finish rpe");
      eq(body.energy, 4, "session_finish energy");
      eq(body.notes, "ok", "session_finish notes");
    });
  });

  await run("session_list", { from: "2026-10-01", to: "2026-10-07" }, (call) => {
    expectCall(call, "GET", "/api/exercise/sessions");
    eq(call.params.get("from"), "2026-10-01", "session_list from");
    eq(call.params.get("to"), "2026-10-07", "session_list to");
  });

  await run("session_get", { session_id: SESSION }, (call) => {
    expectCall(call, "GET", `/api/exercise/sessions/${SESSION}`);
  });

  await run("session_update", { session_id: SESSION, rpe: 7, set_logs: [{ id: SETLOG, reps: 12 }] }, (call) => {
    expectCall(call, "PATCH", `/api/exercise/sessions/${SESSION}`, (body) => {
      eq(body, { rpe: 7, set_logs: [{ id: SETLOG, reps: 12 }] }, "session_update body");
      eq(body.completed_by, undefined, "session_update must not send completed_by");
    });
  });

  await run("session_delete", { session_id: SESSION, confirm: true }, (call) => {
    expectCall(call, "DELETE", `/api/exercise/sessions/${SESSION}`);
  });

  await run("history_by_exercise", { exercise_id: "Push-Ups" }, (call) => {
    expectCall(call, "GET", "/api/exercise/history/by-exercise/Push-Ups");
  });

  await run("history_by_muscle", { muscle: "chest" }, (call) => {
    expectCall(call, "GET", "/api/exercise/history/by-muscle/chest");
  });

  await run("stats_get", { range: "14d" }, (call) => {
    expectCall(call, "GET", "/api/exercise/stats");
    eq(call.params.get("range"), "14d", "stats_get range");
  });

  // 3. Completeness: every expected tool invoked at least once.
  for (const name of EXPECTED_TOOLS) {
    if (!invoked.has(name)) failures.push(`tool was not invoked: ${name}`);
  }
  // Every backend call must stay under /api/exercise and carry the token.
  for (const call of calls) {
    if (!call.pathname.startsWith("/api/exercise/")) {
      failures.push(`unexpected backend path ${call.pathname}`);
    }
    if (call.headers.Authorization !== `Bearer ${TOKEN}`) {
      failures.push(`missing forwarded bearer on ${call.method} ${call.pathname}`);
    }
  }

  if (failures.length > 0) {
    console.error(`smoke-exercise-tools: FAIL (${failures.length} issue(s), ${assertions} assertions)`);
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `smoke-exercise-tools: OK — ${EXPECTED_TOOLS.length} tools, ${calls.length} backend calls, ${assertions} assertions`,
  );
}

await main();
