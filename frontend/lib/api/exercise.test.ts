import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
  EXERCISE_TEMPLATES_KEY,
  addExerciseWorkoutItem,
  createExerciseCatalog,
  createExerciseWorkoutFromTemplate,
  deleteExerciseCatalog,
  deleteExerciseWorkout,
  deleteExerciseWorkoutItem,
  duplicateExerciseWorkout,
  exerciseCatalogKey,
  exerciseCatalogQuery,
  exerciseWorkoutDetailKey,
  exerciseWorkoutListQuery,
  exerciseWorkoutsKey,
  getExerciseWorkout,
  patchExerciseCatalog,
  patchExerciseWorkout,
  patchExerciseWorkoutItem,
  patchExerciseWorkoutStatus,
  reorderExerciseWorkoutItems,
  replaceExerciseWorkoutItems,
  saveExerciseWorkoutAsTemplate,
  type ExerciseCatalogWire,
  type ExerciseWorkoutWire,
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
