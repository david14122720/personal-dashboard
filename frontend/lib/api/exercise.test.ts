import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
  EXERCISE_TEMPLATES_KEY,
  addExerciseWorkoutItem,
  createExerciseCatalog,
  createExerciseWorkoutFromTemplate,
  deleteExerciseCatalog,
  deleteExerciseMeasurement,
  deleteExerciseWorkout,
  deleteExerciseWorkoutItem,
  duplicateExerciseWorkout,
  exerciseBodyKey,
  exerciseBodyQuery,
  exerciseCatalogKey,
  exerciseCatalogQuery,
  exerciseMeasurementsKey,
  exerciseMeasurementsQuery,
  exerciseWorkoutDetailKey,
  exerciseWorkoutListQuery,
  exerciseWorkoutsKey,
  getExerciseBody,
  getExerciseWorkout,
  listExerciseMeasurements,
  patchExerciseCatalog,
  patchExerciseMeasurement,
  patchExerciseWorkout,
  patchExerciseWorkoutItem,
  patchExerciseWorkoutStatus,
  putExerciseMeasurement,
  removeExerciseMedia,
  reorderExerciseWorkoutItems,
  replaceExerciseWorkoutItems,
  saveExerciseWorkoutAsTemplate,
  setExerciseMedia,
  unlogSessionSet,
  updateExerciseProfile,
  type BodySummary,
  type ExerciseCatalogWire,
  type ExerciseMediaWire,
  type ExerciseWorkoutWire,
  type MeasurementWire,
} from "./exercise";

const server = setupServer();
beforeAll(() => server.listen());
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const catalogRow: ExerciseCatalogWire = {
  id: "custom-1",
  name: "Band Press",
  source: "custom",
  active: true,
  instructions: ["Press"],
  equipment: ["bands"],
  primary_muscles: ["chest"],
  secondary_muscles: [],
  images: [],
};

const workout: ExerciseWorkoutWire = {
  id: "w-1",
  date: "2026-12-19",
  title: "Rutina",
  status: "planned",
  source: "manual",
  equipment: [],
  items: [],
};

interface Captured {
  method: string;
  path: string;
  body: unknown;
}

function captureServer(
  method: string,
  path: string,
  response: unknown,
  status = 200,
): Captured[] {
  const calls: Captured[] = [];
  server.use(
    http.all(`http://test.local${path}`, async ({ request }) => {
      const text = await request.text();
      calls.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body: text ? JSON.parse(text) : null,
      });
      if (status === 204) return new HttpResponse(null, { status: 204 });
      return HttpResponse.json(response as object, { status });
    }),
  );
  void method;
  return calls;
}

describe("exercise API query builders", () => {
  it("builds catalog queries with include_inactive only when requested", () => {
    expect(exerciseCatalogQuery({ limit: 100 })).toBe("limit=100");
    expect(
      exerciseCatalogQuery({
        q: " press ",
        muscle: "chest",
        equipment: "bands",
        level: "beginner",
        category: "strength",
        home_only: true,
        include_inactive: true,
        limit: 100,
      }),
    ).toBe(
      "q=press&muscle=chest&equipment=bands&level=beginner&category=strength&home_only=true&include_inactive=true&limit=100",
    );
    expect(exerciseCatalogKey({ include_inactive: true, limit: 100 })).toBe(
      "exercise/catalog?include_inactive=true&limit=100",
    );
  });

  it("builds workout list and detail keys", () => {
    expect(exerciseWorkoutListQuery({ from: "2026-12-07", to: "2026-12-26" })).toBe(
      "from=2026-12-07&to=2026-12-26",
    );
    expect(
      exerciseWorkoutListQuery({ from: "2026-12-07", status: "done", template: true }),
    ).toBe("from=2026-12-07&status=done&template=true");
    expect(exerciseWorkoutsKey({ status: "planned" })).toBe(
      "exercise/workouts?status=planned",
    );
    expect(exerciseWorkoutDetailKey("w/1")).toBe("exercise/workouts/w%2F1");
    expect(EXERCISE_TEMPLATES_KEY).toBe("exercise/templates");
  });
});

describe("exercise catalog API functions", () => {
  it("creates a custom exercise via POST /catalog", async () => {
    const calls = captureServer(
      "POST",
      "/api/exercise/catalog",
      catalogRow,
      201,
    );
    const body = {
      name: "Band Press",
      equipment: ["bands"],
      primary_muscles: ["chest"],
      instructions: ["Press"],
      name_es: "Press con banda",
    };
    await expect(createExerciseCatalog(body)).resolves.toEqual(catalogRow);
    expect(calls).toEqual([
      { method: "POST", path: "/api/exercise/catalog", body },
    ]);
  });

  it("patches dataset translations/active or custom fields via PATCH /catalog/:id", async () => {
    const calls = captureServer("PATCH", "/api/exercise/catalog/img%2F1", catalogRow);
    await patchExerciseCatalog("img/1", {
      name_es: "Press de banca",
      instructions_es: ["Acostate"],
      active: false,
    });
    expect(calls[0]).toEqual({
      method: "PATCH",
      path: "/api/exercise/catalog/img%2F1",
      body: {
        name_es: "Press de banca",
        instructions_es: ["Acostate"],
        active: false,
      },
    });
  });

  it("deletes custom exercises via DELETE /catalog/:id", async () => {
    const calls = captureServer("DELETE", "/api/exercise/catalog/custom-1", null, 204);
    await expect(deleteExerciseCatalog("custom-1")).resolves.toBeUndefined();
    expect(calls).toEqual([
      { method: "DELETE", path: "/api/exercise/catalog/custom-1", body: null },
    ]);
  });

  it("PUTs the manual media list to /catalog/:id/media and returns visible media", async () => {
    const mediaRows: ExerciseMediaWire[] = [
      {
        id: "m-global",
        exercise_id: "ex/1",
        type: "youtube",
        url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
        position: 0,
        source: "exercemus",
        license: "CC BY-SA 4.0",
        attribution_text: "Autor / exercemus",
        match_confidence: "exact",
      },
      {
        id: "m-manual",
        exercise_id: "ex/1",
        type: "image",
        url: "https://cdn.jsdelivr.net/gh/example/a.jpg",
        position: 1,
        source: "manual",
        license: null,
        attribution_text: null,
        match_confidence: "manual",
      },
    ];
    const calls = captureServer(
      "PUT",
      "/api/exercise/catalog/ex%2F1/media",
      mediaRows,
    );
    const input = [
      {
        type: "youtube" as const,
        url: "https://youtu.be/dQw4w9WgXcQ",
        source: "manual",
      },
      {
        type: "image" as const,
        url: "https://cdn.jsdelivr.net/gh/example/a.jpg",
        source: "manual",
        license: null,
        attribution_text: null,
      },
    ];
    await expect(setExerciseMedia("ex/1", input)).resolves.toEqual(mediaRows);
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/api/exercise/catalog/ex%2F1/media",
        body: { media: input },
      },
    ]);
  });

  it("DELETEs one media row via /catalog/:id/media/:media_id", async () => {
    const calls = captureServer(
      "DELETE",
      "/api/exercise/catalog/ex-1/media/media%2F1",
      null,
      204,
    );
    await expect(removeExerciseMedia("ex-1", "media/1")).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        method: "DELETE",
        path: "/api/exercise/catalog/ex-1/media/media%2F1",
        body: null,
      },
    ]);
  });
});

describe("exercise session set API", () => {
  it("unlogs a set via DELETE /sessions/:id/sets/:item/:set with encoded path", async () => {
    const calls = captureServer(
      "DELETE",
      "/api/exercise/sessions/s%2F1/sets/i%2F1/2",
      null,
      204,
    );
    await expect(unlogSessionSet("s/1", "i/1", 2)).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        method: "DELETE",
        path: "/api/exercise/sessions/s%2F1/sets/i%2F1/2",
        body: null,
      },
    ]);
  });
});

describe("exercise workout API functions", () => {
  it("fetches routine detail via GET /workouts/:id", async () => {
    const calls = captureServer("GET", "/api/exercise/workouts/w-1", workout);
    await expect(getExerciseWorkout("w-1")).resolves.toEqual(workout);
    expect(calls).toEqual([
      { method: "GET", path: "/api/exercise/workouts/w-1", body: null },
    ]);
  });

  it("patches metadata via PATCH /workouts/:id", async () => {
    const calls = captureServer("PATCH", "/api/exercise/workouts/w-1", {
      ...workout,
      title: "Nueva",
      warnings: [],
    });
    await patchExerciseWorkout("w-1", {
      date: "2026-12-20",
      title: "Nueva",
      focus: null,
      planned_minutes: 30,
      estimated_minutes: null,
      equipment: ["bands"],
      coach_notes: "Coach",
      user_notes: null,
    });
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].body).toEqual({
      date: "2026-12-20",
      title: "Nueva",
      focus: null,
      planned_minutes: 30,
      estimated_minutes: null,
      equipment: ["bands"],
      coach_notes: "Coach",
      user_notes: null,
    });
  });

  it("replaces items via PUT /workouts/:id/items", async () => {
    const calls = captureServer("PUT", "/api/exercise/workouts/w-1/items", {
      ...workout,
      warnings: [],
    });
    await replaceExerciseWorkoutItems("w-1", [
      { position: 0, phase: "warmup", custom_name: "Movilidad", sets: 1, duration_seconds: 60 },
    ]);
    expect(calls[0]).toEqual({
      method: "PUT",
      path: "/api/exercise/workouts/w-1/items",
      body: {
        items: [
          {
            position: 0,
            phase: "warmup",
            custom_name: "Movilidad",
            sets: 1,
            duration_seconds: 60,
          },
        ],
      },
    });
  });

  it("adds, patches and deletes routine items", async () => {
    const addCalls = captureServer(
      "POST",
      "/api/exercise/workouts/w-1/items",
      { id: "i-1" },
      201,
    );
    await addExerciseWorkoutItem("w-1", {
      exercise_id: "ex-1",
      sets: 3,
      reps: 10,
    });
    expect(addCalls[0].method).toBe("POST");
    expect(addCalls[0].body).toEqual({ exercise_id: "ex-1", sets: 3, reps: 10 });

    const patchCalls = captureServer(
      "PATCH",
      "/api/exercise/workouts/w-1/items/i-1",
      { id: "i-1" },
    );
    await patchExerciseWorkoutItem("w-1", "i-1", {
      phase: "main",
      sets: 4,
      reps: null,
      duration_seconds: 45,
      rest_seconds: 30,
      target_weight: null,
      notes: null,
    });
    expect(patchCalls[0].body).toEqual({
      phase: "main",
      sets: 4,
      reps: null,
      duration_seconds: 45,
      rest_seconds: 30,
      target_weight: null,
      notes: null,
    });

    const deleteCalls = captureServer(
      "DELETE",
      "/api/exercise/workouts/w-1/items/i-1",
      null,
      204,
    );
    await deleteExerciseWorkoutItem("w-1", "i-1");
    expect(deleteCalls[0].method).toBe("DELETE");
  });

  it("reorders items via POST /workouts/:id/items/reorder", async () => {
    const calls = captureServer(
      "POST",
      "/api/exercise/workouts/w-1/items/reorder",
      { ...workout, warnings: [] },
    );
    await reorderExerciseWorkoutItems("w-1", ["i-2", "i-1"]);
    expect(calls[0].body).toEqual({ ordered_item_ids: ["i-2", "i-1"] });
  });

  it("changes status, duplicates, deletes, saves template and creates from template", async () => {
    const statusCalls = captureServer(
      "PATCH",
      "/api/exercise/workouts/w-1/status",
      { ...workout, status: "in_progress" },
    );
    await patchExerciseWorkoutStatus("w-1", "in_progress");
    expect(statusCalls[0].body).toEqual({ status: "in_progress" });

    const duplicateCalls = captureServer(
      "POST",
      "/api/exercise/workouts/w-1/duplicate",
      { ...workout, id: "w-2", date: "2026-12-21", warnings: [] },
      201,
    );
    await duplicateExerciseWorkout("w-1", "2026-12-21");
    expect(duplicateCalls[0].body).toEqual({ new_date: "2026-12-21" });

    const deleteCalls = captureServer("DELETE", "/api/exercise/workouts/w-1", null, 204);
    await deleteExerciseWorkout("w-1");
    expect(deleteCalls[0].method).toBe("DELETE");

    const templateCalls = captureServer(
      "POST",
      "/api/exercise/workouts/w-1/save-as-template",
      { ...workout, id: "t-1", date: null, is_template: true, warnings: [] },
      201,
    );
    await saveExerciseWorkoutAsTemplate("w-1");
    expect(templateCalls[0].body).toEqual({});

    const createCalls = captureServer(
      "POST",
      "/api/exercise/templates/t-1/create",
      { ...workout, id: "w-3", source: "template", warnings: [] },
      201,
    );
    await createExerciseWorkoutFromTemplate("t-1", "2026-12-22");
    expect(createCalls[0].body).toEqual({ date: "2026-12-22" });
  });
});

const bodyPayload: BodySummary = {
  today: "2026-12-19",
  height_cm: 180,
  height: 180,
  age: 36,
  current_weight: 70.5,
  bmi: 21.8,
  bmi_category: "normal",
  bmi_note: null,
  bmr_kcal: 1650,
  bmr_source: "estimation",
  bmr_label: "estimación",
  tdee_kcal: 2558,
  tdee_label: "estimación",
  activity_factor: 1.55,
  target_weight: 68,
  distance_to_target: -2.5,
  trend: {
    change_7d: null,
    change_30d: -1.5,
    change_90d: null,
    weekly_rate_kg: null,
    moving_average_7d: [{ date: "2026-12-19", weight: 70.5 }],
    target_weight: 68,
    distance_to_target: -2.5,
    latest_date: "2026-12-19",
    days_since_last: 0,
  },
  missing_fields: [],
  hints: [],
  profile_complete: true,
  range: { days: 30, from: "2026-11-20", to: "2026-12-19" },
  measurements: [
    {
      date: "2026-12-19",
      weight: 70.5,
      body_fat: 23,
      waist: 82,
      notes: "En ayunas",
      source: "manual",
    },
  ],
};

const measurementPayload: MeasurementWire = {
  date: "2026-12-19",
  weight_kg: 70.5,
  body_fat_pct: 22.5,
  waist_cm: 82,
  notes: "En ayunas",
  source: "manual",
};

describe("exercise body and measurements API (T13/S1)", () => {
  it("builds body and measurement SWR keys under exercise/", () => {
    expect(exerciseBodyQuery()).toBe("range=90d");
    expect(exerciseBodyQuery("30d")).toBe("range=30d");
    expect(exerciseBodyKey()).toBe("exercise/body?range=90d");
    expect(exerciseBodyKey("14d")).toBe("exercise/body?range=14d");
    expect(exerciseMeasurementsQuery()).toBe("");
    expect(exerciseMeasurementsQuery({ from: "2026-12-01", to: "2026-12-19" })).toBe(
      "from=2026-12-01&to=2026-12-19",
    );
    expect(exerciseMeasurementsKey()).toBe("exercise/measurements");
    expect(exerciseMeasurementsKey({ to: "2026-12-19" })).toBe(
      "exercise/measurements?to=2026-12-19",
    );
  });

  it("fetches the shared body summary and measurement list via GET", async () => {
    const bodyCalls = captureServer(
      "GET",
      "/api/exercise/body?range=30d",
      bodyPayload,
    );
    await expect(getExerciseBody("30d")).resolves.toEqual(bodyPayload);
    expect(bodyCalls).toEqual([
      { method: "GET", path: "/api/exercise/body", body: null },
    ]);

    const listCalls = captureServer(
      "GET",
      "/api/exercise/measurements?from=2026-12-01&to=2026-12-19",
      [measurementPayload],
    );
    await expect(
      listExerciseMeasurements({ from: "2026-12-01", to: "2026-12-19" }),
    ).resolves.toEqual([measurementPayload]);
    expect(listCalls).toEqual([
      {
        method: "GET",
        path: "/api/exercise/measurements",
        body: null,
      },
    ]);
  });

  it("upserts, patches and deletes measurements against the user-scoped routes", async () => {
    const putCalls = captureServer(
      "PUT",
      "/api/exercise/measurements",
      measurementPayload,
    );
    const putBody = {
      date: "2026-12-19",
      weight_kg: 70.5,
      body_fat_pct: 22.5,
      waist_cm: 82,
      notes: "En ayunas",
      source: "manual" as const,
    };
    await expect(putExerciseMeasurement(putBody)).resolves.toEqual(
      measurementPayload,
    );
    expect(putCalls).toEqual([
      {
        method: "PUT",
        path: "/api/exercise/measurements",
        body: putBody,
      },
    ]);

    const patchCalls = captureServer(
      "PATCH",
      "/api/exercise/measurements/2026-12-19",
      { ...measurementPayload, body_fat_pct: null, notes: null },
    );
    await patchExerciseMeasurement("2026-12-19", {
      weight_kg: 69.5,
      body_fat_pct: null,
      waist_cm: 81,
      notes: null,
    });
    expect(patchCalls).toEqual([
      {
        method: "PATCH",
        path: "/api/exercise/measurements/2026-12-19",
        body: {
          weight_kg: 69.5,
          body_fat_pct: null,
          waist_cm: 81,
          notes: null,
        },
      },
    ]);

    const deleteCalls = captureServer(
      "DELETE",
      "/api/exercise/measurements/2026-12-19",
      null,
      204,
    );
    await expect(deleteExerciseMeasurement("2026-12-19")).resolves.toBeUndefined();
    expect(deleteCalls).toEqual([
      {
        method: "DELETE",
        path: "/api/exercise/measurements/2026-12-19",
        body: null,
      },
    ]);
  });

  it("sends the extended body fields in the full-replace profile PUT", async () => {
    const calls = captureServer("PUT", "/api/exercise/profile", {
      user_id: "u1",
      equipment: [],
      level: null,
      goals: null,
      limitations: null,
      days_per_week: null,
      default_minutes: null,
      notes: null,
      height_cm: 180,
      birth_date: "1990-05-10",
      sex_for_formula: "male",
      activity_level: "moderate",
      target_weight_kg: 68,
      bmr_override_kcal: null,
      created_at: "2026-12-19T12:00:00Z",
      updated_at: "2026-12-19T12:00:00Z",
    });
    const body = {
      equipment: [],
      level: null,
      goals: null,
      limitations: null,
      days_per_week: null,
      default_minutes: null,
      notes: null,
      height_cm: 180,
      birth_date: "1990-05-10",
      sex_for_formula: "male" as const,
      activity_level: "moderate" as const,
      target_weight_kg: 68,
      bmr_override_kcal: null,
    };
    await updateExerciseProfile(body);
    expect(calls[0]).toEqual({
      method: "PUT",
      path: "/api/exercise/profile",
      body,
    });
  });
});

