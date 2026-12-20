import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseCatalogWire,
  ExerciseWorkoutItemWire,
  ExerciseWorkoutWire,
} from "@/lib/api/exercise";

vi.mock("@/lib/exercise/exercise", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/exercise/exercise")>();
  return { ...actual, todayInBogota: () => "2026-12-19" };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/semana/",
}));

import WeekScreen from "./WeekScreen";

const catalog: ExerciseCatalogWire[] = [
  {
    id: "ex-bench",
    name: "Barbell Bench Press",
    name_es: "Press de banca con barra",
    force: "push",
    level: "beginner",
    mechanic: "compound",
    equipment: ["barbell"],
    primary_muscles: ["chest"],
    secondary_muscles: ["triceps"],
    instructions: ["Press"],
    category: "strength",
    images: [],
    source: "free-exercise-db",
    instructions_es: null,
    active: true,
    user_id: null,
    home_only: false,
  },
  {
    id: "ex-band",
    name: "Band Pull Apart",
    force: "pull",
    level: "beginner",
    mechanic: "isolation",
    equipment: ["bands"],
    primary_muscles: ["shoulders"],
    secondary_muscles: [],
    instructions: ["Pull"],
    category: "strength",
    images: [],
    source: "free-exercise-db",
    name_es: null,
    instructions_es: null,
    active: true,
    user_id: null,
    home_only: true,
  },
];

function item(overrides: Partial<ExerciseWorkoutItemWire> & { id: string }): ExerciseWorkoutItemWire {
  return {
    position: 0,
    phase: "main",
    exercise_id: null,
    exercise_name: null,
    name_es: null,
    custom_name: null,
    equipment: null,
    sets: 3,
    reps: 10,
    duration_seconds: null,
    rest_seconds: 60,
    target_weight: null,
    notes: null,
    ...overrides,
  };
}

function detailWorkout(overrides: Partial<ExerciseWorkoutWire> = {}): ExerciseWorkoutWire {
  return {
    id: "w-1",
    date: "2026-12-19",
    title: "Fuerza detallada",
    focus: "Fuerza y core",
    planned_minutes: 20,
    estimated_minutes: 20,
    equipment: ["dumbbell"],
    status: "planned",
    source: "agent",
    coach_notes: "Nota coach",
    user_notes: "Nota usuario",
    is_template: false,
    items: [
      item({
        id: "i-1",
        position: 0,
        phase: "warmup",
        exercise_id: "ex-band",
        exercise_name: "Band Pull Apart",
        sets: 2,
        reps: 10,
        rest_seconds: 30,
        notes: "Suave",
      }),
      item({
        id: "i-2",
        position: 1,
        phase: "main",
        exercise_id: "ex-bench",
        exercise_name: "Barbell Bench Press",
        name_es: "Press de banca con barra",
        sets: 3,
        reps: 10,
        rest_seconds: 60,
        target_weight: 5,
      }),
      item({
        id: "i-3",
        position: 2,
        phase: "main",
        custom_name: "Remo con banda",
        sets: 3,
        reps: 12,
        rest_seconds: 45,
      }),
    ],
    ...overrides,
  };
}

function listWorkout(id: string, date: string, title: string, status: string): ExerciseWorkoutWire {
  return detailWorkout({ id, date, title, status, items: [] });
}

let listWorkouts: ExerciseWorkoutWire[] = [];
let details: Record<string, ExerciseWorkoutWire> = {};
let templates: ExerciseWorkoutWire[] = [];
let listRequests: string[] = [];
let workoutGetRequests: string[] = [];
let metadataRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let statusRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let duplicateRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let deleteWorkoutRequests: string[] = [];
let saveTemplateRequests: string[] = [];
let addItemRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let patchItemRequests: Array<{ id: string; itemId: string; body: Record<string, unknown> }> = [];
let deleteItemRequests: Array<{ id: string; itemId: string }> = [];
let reorderRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let templateCreateRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
let deleteConflict = false;
let metadataError: { code: string; message: string } | null = null;
let templateCreateError: { code: string; message: string } | null = null;
let nextItemNumber = 10;

function updateDetailItem(
  workoutId: string,
  itemId: string,
  patch: Record<string, unknown>,
): ExerciseWorkoutItemWire | null {
  const workout = details[workoutId];
  if (!workout) return null;
  let updatedItem: ExerciseWorkoutItemWire | null = null;
  workout.items = (workout.items ?? []).map((entry) => {
    if (entry.id !== itemId) return entry;
    updatedItem = {
      ...entry,
      phase: (patch.phase as string | undefined) ?? entry.phase,
      sets: (patch.sets as number | undefined) ?? entry.sets,
      reps:
        patch.reps === undefined ? entry.reps : (patch.reps as number | null),
      duration_seconds:
        patch.duration_seconds === undefined
          ? entry.duration_seconds
          : (patch.duration_seconds as number | null),
      rest_seconds: (patch.rest_seconds as number | undefined) ?? entry.rest_seconds,
      target_weight:
        patch.target_weight === undefined
          ? entry.target_weight
          : (patch.target_weight as number | string | null),
      notes: patch.notes === undefined ? entry.notes : (patch.notes as string | null),
    };
    return updatedItem;
  });
  return updatedItem;
}

function syncListFromDetails(): void {
  listWorkouts = listWorkouts.map((entry) => details[entry.id] ?? entry);
}

const server = setupServer(
  http.get("http://test.local/api/exercise/workouts", ({ request }) => {
    const url = new URL(request.url);
    listRequests.push(url.search);
    const status = url.searchParams.get("status");
    const rows = status
      ? listWorkouts.filter((entry) => entry.status === status)
      : listWorkouts;
    return HttpResponse.json(rows);
  }),
  http.get("http://test.local/api/exercise/workouts/:id", ({ params }) => {
    const id = params.id as string;
    workoutGetRequests.push(id);
    const workout = details[id];
    if (!workout) {
      return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    }
    return HttpResponse.json(workout);
  }),
  http.patch("http://test.local/api/exercise/workouts/:id", async ({ params, request }) => {
    const id = params.id as string;
    const body = (await request.json()) as Record<string, unknown>;
    metadataRequests.push({ id, body });
    if (metadataError) return HttpResponse.json(metadataError, { status: 422 });
    const current = details[id];
    if (!current) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    const updated: ExerciseWorkoutWire = {
      ...current,
      date: (body.date as string | undefined) ?? current.date,
      title: (body.title as string | undefined) ?? current.title,
      focus: body.focus === undefined ? current.focus : (body.focus as string | null),
      planned_minutes:
        body.planned_minutes === undefined
          ? current.planned_minutes
          : (body.planned_minutes as number | null),
      estimated_minutes:
        body.estimated_minutes === undefined
          ? current.estimated_minutes
          : (body.estimated_minutes as number | null),
      equipment: (body.equipment as string[] | undefined) ?? current.equipment,
      coach_notes:
        body.coach_notes === undefined
          ? current.coach_notes
          : (body.coach_notes as string | null),
      user_notes:
        body.user_notes === undefined
          ? current.user_notes
          : (body.user_notes as string | null),
    };
    details[id] = updated;
    syncListFromDetails();
    return HttpResponse.json({ ...updated, warnings: [] });
  }),
  http.post("http://test.local/api/exercise/workouts/:id/items", async ({ params, request }) => {
    const id = params.id as string;
    const body = (await request.json()) as Record<string, unknown>;
    addItemRequests.push({ id, body });
    const workout = details[id];
    if (!workout) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    const newItemId = `i-new-${nextItemNumber}`;
    nextItemNumber += 1;
    const catalogExercise = body.exercise_id
      ? catalog.find((entry) => entry.id === body.exercise_id)
      : undefined;
    const created: ExerciseWorkoutItemWire = {
      id: newItemId,
      position: (workout.items ?? []).length,
      phase: (body.phase as string) ?? "main",
      exercise_id: (body.exercise_id as string | undefined) ?? null,
      exercise_name: catalogExercise?.name ?? null,
      name_es: catalogExercise?.name_es ?? null,
      custom_name: (body.custom_name as string | undefined) ?? null,
      equipment: null,
      sets: (body.sets as number | undefined) ?? 1,
      reps: (body.reps as number | undefined) ?? null,
      duration_seconds: (body.duration_seconds as number | undefined) ?? null,
      rest_seconds: (body.rest_seconds as number | undefined) ?? 0,
      target_weight: (body.target_weight as number | string | undefined) ?? null,
      notes: (body.notes as string | undefined) ?? null,
    };
    workout.items = [...(workout.items ?? []), created];
    syncListFromDetails();
    return HttpResponse.json(created, { status: 201 });
  }),
  http.patch(
    "http://test.local/api/exercise/workouts/:id/items/:itemId",
    async ({ params, request }) => {
      const id = params.id as string;
      const itemId = params.itemId as string;
      const body = (await request.json()) as Record<string, unknown>;
      patchItemRequests.push({ id, itemId, body });
      const updated = updateDetailItem(id, itemId, body);
      if (!updated) {
        return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
      }
      syncListFromDetails();
      return HttpResponse.json(updated);
    },
  ),
  http.delete(
    "http://test.local/api/exercise/workouts/:id/items/:itemId",
    ({ params }) => {
      const id = params.id as string;
      const itemId = params.itemId as string;
      deleteItemRequests.push({ id, itemId });
      const workout = details[id];
      if (workout) {
        workout.items = (workout.items ?? []).filter((entry) => entry.id !== itemId);
        syncListFromDetails();
      }
      return new HttpResponse(null, { status: 204 });
    },
  ),
  http.post(
    "http://test.local/api/exercise/workouts/:id/items/reorder",
    async ({ params, request }) => {
      const id = params.id as string;
      const body = (await request.json()) as Record<string, unknown>;
      reorderRequests.push({ id, body });
      const workout = details[id];
      if (!workout) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
      const ordered = (body.ordered_item_ids as string[]) ?? [];
      const byId = new Map((workout.items ?? []).map((entry) => [entry.id, entry]));
      workout.items = ordered
        .map((itemId, index) => {
          const found = byId.get(itemId);
          return found ? { ...found, position: index } : null;
        })
        .filter((entry): entry is ExerciseWorkoutItemWire => entry !== null);
      syncListFromDetails();
      return HttpResponse.json({ ...workout, warnings: [] });
    },
  ),
  http.patch("http://test.local/api/exercise/workouts/:id/status", async ({ params, request }) => {
    const id = params.id as string;
    const body = (await request.json()) as Record<string, unknown>;
    statusRequests.push({ id, body });
    const status = String(body.status);
    if (status === "done" || status === "skipped") {
      return HttpResponse.json(
        {
          code: "VALIDATION_ERROR",
          message:
            "no se puede marcar una rutina como done por este endpoint: usa POST /api/exercise/workouts/{id}/complete o POST /api/exercise/sessions/{session_id}/finish",
        },
        { status: 422 },
      );
    }
    const workout = details[id];
    if (!workout) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    const updated = { ...workout, status };
    details[id] = updated;
    syncListFromDetails();
    return HttpResponse.json(updated);
  }),
  http.delete("http://test.local/api/exercise/workouts/:id", ({ params }) => {
    const id = params.id as string;
    deleteWorkoutRequests.push(id);
    if (deleteConflict) {
      return HttpResponse.json(
        {
          code: "CONFLICT",
          message:
            "no se puede eliminar una rutina con una sesión activa; termina la sesión o elimínala primero",
        },
        { status: 409 },
      );
    }
    delete details[id];
    listWorkouts = listWorkouts.filter((entry) => entry.id !== id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.post("http://test.local/api/exercise/workouts/:id/duplicate", async ({ params, request }) => {
    const id = params.id as string;
    const body = (await request.json()) as Record<string, unknown>;
    duplicateRequests.push({ id, body });
    const source = details[id];
    if (!source) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    const created: ExerciseWorkoutWire = {
      ...source,
      id: "w-dup",
      date: String(body.new_date),
      status: "planned",
    };
    details[created.id] = created;
    listWorkouts = [...listWorkouts, created];
    return HttpResponse.json(created, { status: 201 });
  }),
  http.post(
    "http://test.local/api/exercise/workouts/:id/save-as-template",
    ({ params }) => {
      const id = params.id as string;
      saveTemplateRequests.push(id);
      const source = details[id];
      if (!source) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
      const template: ExerciseWorkoutWire = {
        ...source,
        id: "t-saved",
        date: null,
        is_template: true,
      };
      templates = [template, ...templates];
      return HttpResponse.json({ ...template, warnings: [] }, { status: 201 });
    },
  ),
  http.get("http://test.local/api/exercise/templates", () => HttpResponse.json(templates)),
  http.post(
    "http://test.local/api/exercise/templates/:id/create",
    async ({ params, request }) => {
      const id = params.id as string;
      const body = (await request.json()) as Record<string, unknown>;
      templateCreateRequests.push({ id, body });
      if (templateCreateError) return HttpResponse.json(templateCreateError, { status: 409 });
      const template = templates.find((entry) => entry.id === id);
      if (!template) {
        return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
      }
      const created: ExerciseWorkoutWire = {
        ...template,
        id: `w-template-${listWorkouts.length + 1}`,
        date: String(body.date),
        is_template: false,
        source: "template",
        status: "planned",
      };
      details[created.id] = created;
      listWorkouts = [...listWorkouts, created];
      return HttpResponse.json(created, { status: 201 });
    },
  ),
  http.get("http://test.local/api/exercise/catalog", () => HttpResponse.json(catalog)),
);

beforeAll(() => server.listen());
beforeEach(() => {
  const today = detailWorkout();
  const done = listWorkout("w-done", "2026-12-10", "Rutina completada", "done");
  listWorkouts = [
    { ...today, title: "Fuerza listada", items: [] },
    done,
  ];
  details = { "w-1": today, "w-done": done };
  templates = [
    detailWorkout({
      id: "t-1",
      date: null,
      title: "Plantilla fuerza",
      is_template: true,
      items: [item({ id: "ti-1", custom_name: "Movilidad", sets: 1, reps: 5 })],
    }),
  ];
  listRequests = [];
  workoutGetRequests = [];
  metadataRequests = [];
  statusRequests = [];
  duplicateRequests = [];
  deleteWorkoutRequests = [];
  saveTemplateRequests = [];
  addItemRequests = [];
  patchItemRequests = [];
  deleteItemRequests = [];
  reorderRequests = [];
  templateCreateRequests = [];
  deleteConflict = false;
  metadataError = null;
  templateCreateError = null;
  nextItemNumber = 10;
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <WeekScreen />
    </SWRConfig>,
  );
}

async function openDetail(): Promise<HTMLElement> {
  fireEvent.click(
    screen.getByRole("button", { name: "Gestionar rutina Fuerza listada" }),
  );
  return screen.findByRole("dialog", { name: "Fuerza detallada" });
}

async function openEditor(): Promise<HTMLElement> {
  const detail = await openDetail();
  fireEvent.click(within(detail).getByRole("button", { name: "Editar rutina" }));
  return screen.findByRole("dialog", { name: "Editar rutina" });
}

describe("Semana status filter", () => {
  it("requests the status filter and narrows the visible cards", async () => {
    renderScreen();
    expect(await screen.findByText("Fuerza listada")).toBeInTheDocument();
    expect(screen.getByText("Rutina completada")).toBeInTheDocument();
    expect(listRequests[0]).toBe("?from=2026-12-07&to=2026-12-26");

    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "done" } });
    await waitFor(() =>
      expect(listRequests[listRequests.length - 1]).toBe(
        "?from=2026-12-07&to=2026-12-26&status=done",
      ),
    );
    await waitFor(() => expect(screen.queryByText("Fuerza listada")).toBeNull());
    expect(screen.getByText("Rutina completada")).toBeInTheDocument();
  });
});

describe("Routine detail via workout_get", () => {
  it("fetches the routine and renders items by phase, notes and status control", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openDetail();
    expect(workoutGetRequests).toEqual(["w-1"]);
    expect(within(dialog).getByText("Nota coach")).toBeInTheDocument();
    expect(within(dialog).getByText("Nota usuario")).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Calentamiento" })).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Principal" })).toBeInTheDocument();
    expect(within(dialog).getByText("Band Pull Apart")).toBeInTheDocument();
    expect(within(dialog).getByText("Press de banca con barra")).toBeInTheDocument();
    expect(within(dialog).getByText("Remo con banda")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("Estado"), {
      target: { value: "in_progress" },
    });
    await waitFor(() => expect(statusRequests).toHaveLength(1));
    expect(statusRequests[0]).toEqual({ id: "w-1", body: { status: "in_progress" } });
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Estado actualizado.");

    fireEvent.change(within(dialog).getByLabelText("Estado"), {
      target: { value: "done" },
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "no se puede marcar una rutina como done por este endpoint",
    );
    expect(screen.getByRole("dialog", { name: "Fuerza detallada" })).toBeInTheDocument();
  });

  it("duplicates to a new date with validation", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openDetail();
    const dateInput = within(dialog).getByLabelText("Nueva fecha");
    expect(dateInput).toHaveValue("2026-12-20");
    fireEvent.change(dateInput, { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Duplicar rutina" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "La fecha debe tener el formato YYYY-MM-DD.",
    );
    expect(duplicateRequests).toHaveLength(0);

    fireEvent.change(dateInput, { target: { value: "2026-12-25" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Duplicar rutina" }));
    await waitFor(() => expect(duplicateRequests).toHaveLength(1));
    expect(duplicateRequests[0]).toEqual({
      id: "w-1",
      body: { new_date: "2026-12-25" },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent("Rutina duplicada.");
  });

  it("deletes only after confirmation and surfaces an open-session conflict", async () => {
    deleteConflict = true;
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openDetail();
    fireEvent.click(within(dialog).getByRole("button", { name: "Eliminar rutina" }));
    expect(deleteWorkoutRequests).toHaveLength(0);
    const confirm = within(dialog).getByRole("group", { name: "¿Eliminar esta rutina?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "no se puede eliminar una rutina con una sesión activa",
    );
    expect(deleteWorkoutRequests).toEqual(["w-1"]);
    expect(screen.getByRole("dialog", { name: "Fuerza detallada" })).toBeInTheDocument();

    deleteConflict = false;
    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));
    await waitFor(() => expect(deleteWorkoutRequests).toEqual(["w-1", "w-1"]));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Rutina eliminada.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Fuerza listada")).toBeNull());
  });

  it("saves a routine as a template", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openDetail();
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar como plantilla" }));
    await waitFor(() => expect(saveTemplateRequests).toEqual(["w-1"]));
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Plantilla guardada.");
  });
});

describe("Templates modal", () => {
  it("lists templates, creates a routine for a date and surfaces conflicts", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    fireEvent.click(screen.getByRole("button", { name: "Plantillas" }));
    const dialog = await screen.findByRole("dialog", { name: "Plantillas de rutina" });
    expect(await within(dialog).findByText("Plantilla fuerza")).toBeInTheDocument();
    expect(within(dialog).getByText("1 ejercicio")).toBeInTheDocument();
    const dateInput = within(dialog).getByLabelText("Fecha de la nueva rutina");
    fireEvent.change(dateInput, { target: { value: "2026-12-24" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Crear rutina" }));
    await waitFor(() => expect(templateCreateRequests).toHaveLength(1));
    expect(templateCreateRequests[0]).toEqual({
      id: "t-1",
      body: { date: "2026-12-24" },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Rutina creada desde la plantilla.",
    );

    templateCreateError = {
      code: "CONFLICT",
      message: "ya existe una rutina para esa fecha; elige otra fecha o bórrala primero",
    };
    fireEvent.click(screen.getByRole("button", { name: "Plantillas" }));
    const reopened = await screen.findByRole("dialog", { name: "Plantillas de rutina" });
    expect(await within(reopened).findByText("Plantilla fuerza")).toBeInTheDocument();
    fireEvent.click(within(reopened).getByRole("button", { name: "Crear rutina" }));
    expect(await within(reopened).findByRole("alert")).toHaveTextContent(
      "ya existe una rutina para esa fecha",
    );
    expect(screen.getByRole("dialog", { name: "Plantillas de rutina" })).toBeInTheDocument();
  });
});

describe("Routine editor", () => {
  it("updates metadata with PATCH and supports clearing nullable fields", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openEditor();
    await waitFor(() => expect(workoutGetRequests).toEqual(["w-1"]));

    fireEvent.change(within(dialog).getByLabelText("Título"), {
      target: { value: "Fuerza editada" },
    });
    fireEvent.change(within(dialog).getByLabelText("Fecha"), {
      target: { value: "2026-12-20" },
    });
    fireEvent.change(within(dialog).getByLabelText("Foco"), { target: { value: "" } });
    fireEvent.change(within(dialog).getByLabelText("Minutos planificados"), {
      target: { value: "25" },
    });
    fireEvent.change(within(dialog).getByLabelText("Minutos estimados"), {
      target: { value: "24" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Bandas elásticas" }));
    fireEvent.change(within(dialog).getByLabelText("Notas del coach"), {
      target: { value: "Coach editado" },
    });
    fireEvent.change(within(dialog).getByLabelText("Tus notas"), {
      target: { value: "" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar datos" }));

    await waitFor(() => expect(metadataRequests).toHaveLength(1));
    expect(metadataRequests[0]).toEqual({
      id: "w-1",
      body: {
        date: "2026-12-20",
        title: "Fuerza editada",
        focus: null,
        planned_minutes: 25,
        estimated_minutes: 24,
        equipment: ["bands", "dumbbell"],
        coach_notes: "Coach editado",
        user_notes: null,
      },
    });
    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      "Datos de la rutina actualizados.",
    );
  });

  it("validates and surfaces metadata errors", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openEditor();
    fireEvent.change(within(dialog).getByLabelText("Título"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar datos" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Escribí un título para la rutina.",
    );
    expect(metadataRequests).toHaveLength(0);

    metadataError = {
      code: "VALIDATION_ERROR",
      message: "ya existe otra rutina para esa fecha",
    };
    fireEvent.change(within(dialog).getByLabelText("Título"), {
      target: { value: "Fuerza" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar datos" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "ya existe otra rutina para esa fecha",
    );
  });

  it("updates, reorders, removes and adds routine items via real endpoints", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openEditor();
    await within(dialog).findByRole("listitem", { name: "Ejercicio 3" });

    const second = within(dialog).getByRole("listitem", { name: "Ejercicio 2" });
    fireEvent.change(within(second).getByLabelText("Series"), {
      target: { value: "4" },
    });
    fireEvent.change(within(second).getByLabelText("Reps"), {
      target: { value: "12" },
    });
    fireEvent.change(within(second).getByLabelText("Descanso (s)"), {
      target: { value: "45" },
    });
    fireEvent.change(within(second).getByLabelText("Peso objetivo (kg, opcional)"), {
      target: { value: "7.5" },
    });
    fireEvent.change(within(second).getByLabelText("Notas (opcional)"), {
      target: { value: "Controlado" },
    });
    fireEvent.click(within(second).getByRole("button", { name: "Guardar ejercicio" }));
    await waitFor(() => expect(patchItemRequests).toHaveLength(1));
    expect(patchItemRequests[0]).toEqual({
      id: "w-1",
      itemId: "i-2",
      body: {
        phase: "main",
        sets: 4,
        reps: 12,
        duration_seconds: null,
        rest_seconds: 45,
        target_weight: "7.5",
        notes: "Controlado",
      },
    });
    await waitFor(() => expect(workoutGetRequests).toEqual(["w-1", "w-1"]));
    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      "Ejercicio actualizado.",
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Bajar Press de banca con barra" }),
    );
    await waitFor(() => expect(reorderRequests).toHaveLength(1));
    expect(reorderRequests[0]).toEqual({
      id: "w-1",
      body: { ordered_item_ids: ["i-1", "i-3", "i-2"] },
    });

    const beforeRemove = within(dialog).getByRole("listitem", { name: "Ejercicio 2" });
    expect(beforeRemove).toHaveTextContent("Remo con banda");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Quitar Remo con banda de la rutina",
      }),
    );
    await waitFor(() => expect(deleteItemRequests).toEqual([{ id: "w-1", itemId: "i-3" }]));

    fireEvent.change(within(dialog).getByLabelText("O nombre personalizado"), {
      target: { value: "Movilidad" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar a la rutina" }));
    await waitFor(() => expect(addItemRequests).toHaveLength(1));
    expect(addItemRequests[0]).toEqual({
      id: "w-1",
      body: {
        phase: "main",
        sets: 3,
        rest_seconds: 60,
        custom_name: "Movilidad",
        reps: 10,
      },
    });
    expect(await within(dialog).findByText("Movilidad")).toBeInTheDocument();
  });

  it("shows validation errors for invalid item edits", async () => {
    renderScreen();
    await screen.findByText("Fuerza listada");
    const dialog = await openEditor();
    const second = await within(dialog).findByRole("listitem", { name: "Ejercicio 2" });
    fireEvent.change(within(second).getByLabelText("Reps"), { target: { value: "" } });
    fireEvent.click(within(second).getByRole("button", { name: "Guardar ejercicio" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Cada ejercicio necesita reps o duración en segundos.",
    );
    expect(patchItemRequests).toHaveLength(0);
  });
});
