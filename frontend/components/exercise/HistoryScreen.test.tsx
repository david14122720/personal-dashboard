import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseSessionWire,
  ExerciseWorkoutWire,
} from "@/lib/api/exercise";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/historial/",
}));

import HistoryScreen from "./HistoryScreen";

function detailedSession(): ExerciseSessionWire {
  return {
    id: "s-detailed",
    workout_id: "w1",
    started_at: "2026-12-19T15:00:00Z",
    ended_at: "2026-12-19T15:20:00Z",
    duration_seconds: 1200,
    quick_complete: false,
    rpe: 7,
    energy: 4,
    discomfort: "Molestia leve en rodilla",
    notes: "Buena sesión",
    workout_title: "Fuerza de cuerpo completo en casa",
    workout_focus: "Fuerza y core",
    workout_date: "2026-12-19",
    total_sets: 2,
    set_logs: [
      {
        id: "log1",
        session_id: "s-detailed",
        workout_item_id: "i1",
        exercise_id: "ex-row",
        exercise_name: "Remo con mancuernas",
        primary_muscles: ["middle back", "lats"],
        secondary_muscles: ["biceps"],
        phase: "main",
        set_number: 1,
        reps: 10,
        duration_seconds: null,
        weight: 6,
        notes: "Controlado",
      },
      {
        id: "log2",
        session_id: "s-detailed",
        workout_item_id: "i2",
        exercise_id: "ex-stretch",
        exercise_name: "Estiramiento de isquiotibiales",
        primary_muscles: ["hamstrings"],
        secondary_muscles: [],
        phase: "cooldown",
        set_number: 1,
        reps: null,
        duration_seconds: 30,
        weight: null,
        notes: null,
      },
    ],
  };
}

function quickSession(): ExerciseSessionWire {
  return {
    id: "s-quick",
    workout_id: "w2",
    started_at: "2026-12-18T15:00:00Z",
    ended_at: "2026-12-18T15:05:00Z",
    duration_seconds: 300,
    quick_complete: true,
    rpe: null,
    energy: null,
    discomfort: null,
    notes: null,
    workout_title: "Empuje ligero",
    workout_focus: "Empuje y core",
    workout_date: "2026-12-18",
    total_sets: 1,
    set_logs: [
      {
        id: "log3",
        session_id: "s-quick",
        workout_item_id: "i3",
        exercise_id: "ex-push",
        exercise_name: "Band Pull Apart",
        primary_muscles: ["shoulders"],
        secondary_muscles: ["traps"],
        phase: "main",
        set_number: 1,
        reps: 12,
        duration_seconds: null,
        weight: null,
        notes: null,
      },
    ],
  };
}

function workout(id: string, completedBy: string): ExerciseWorkoutWire {
  return {
    id,
    date: "2026-12-19",
    title: id === "w1" ? "Fuerza de cuerpo completo en casa" : "Empuje ligero",
    status: "done",
    source: id === "w1" ? "manual" : "agent",
    completed_by: completedBy,
    items: [],
  };
}

function historyEntry(session: ExerciseSessionWire, setFilter?: (log: ExerciseSessionWire["set_logs"] extends Array<infer L> | null | undefined ? L : never) => boolean) {
  const logs = (session.set_logs ?? []).filter((log) => (setFilter ? setFilter(log) : true));
  return {
    session_id: session.id,
    workout_id: session.workout_id,
    date: session.workout_date,
    started_at: session.started_at,
    ended_at: session.ended_at,
    quick_complete: session.quick_complete,
    rpe: session.rpe,
    energy: session.energy,
    discomfort: session.discomfort,
    notes: session.notes,
    workout_title: session.workout_title,
    workout_focus: session.workout_focus,
    sets: logs,
    best_set: { reps: 12, duration_seconds: null, weight: null },
    total_sets: logs.length,
  };
}

let sessionsFixture: ExerciseSessionWire[] = [];
let failSessions = false;
let sessionsGate: Promise<void> | null = null;
let patchError: { code: string; message: string } | null = null;
const sessionsRequests: string[] = [];
const exerciseHistoryRequests: string[] = [];
const muscleHistoryRequests: string[] = [];
const patchRequests: Array<{ id: string; body: Record<string, unknown> }> = [];
const deleteRequests: string[] = [];
const sessionDetailRequests: string[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/sessions", async ({ request }) => {
    const url = new URL(request.url);
    sessionsRequests.push(url.search);
    if (sessionsGate) await sessionsGate;
    if (failSessions) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(sessionsFixture);
  }),
  http.get("http://test.local/api/exercise/sessions/:id", ({ params }) => {
    sessionDetailRequests.push(params.id as string);
    const session = sessionsFixture.find((entry) => entry.id === params.id);
    if (!session) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    return HttpResponse.json(session);
  }),
  http.get("http://test.local/api/exercise/workouts", () =>
    HttpResponse.json([workout("w1", "ui"), workout("w2", "agent_on_user_request")]),
  ),
  http.patch("http://test.local/api/exercise/sessions/:id", async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    patchRequests.push({ id: params.id as string, body });
    if (patchError) {
      return HttpResponse.json(patchError, { status: 422 });
    }
    const current = sessionsFixture.find((entry) => entry.id === params.id);
    if (!current) return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    const updated: ExerciseSessionWire = {
      ...current,
      rpe: (body.rpe as number | null) ?? null,
      energy: (body.energy as number | null) ?? null,
      discomfort: (body.discomfort as string | null) ?? null,
      notes: (body.notes as string | null) ?? null,
      set_logs: (current.set_logs ?? []).map((log) => {
        const patches = (body.set_logs as Array<Record<string, unknown>> | undefined) ?? [];
        const patch = patches.find((entry) => entry.id === log.id);
        if (!patch) return log;
        return {
          ...log,
          reps: patch.reps as number | null,
          duration_seconds: patch.duration_seconds as number | null,
          weight: patch.weight as number | string | null,
          notes: patch.notes as string | null,
        };
      }),
    };
    sessionsFixture = sessionsFixture.map((entry) =>
      entry.id === updated.id ? updated : entry,
    );
    return HttpResponse.json(updated);
  }),
  http.delete("http://test.local/api/exercise/sessions/:id", ({ params }) => {
    deleteRequests.push(params.id as string);
    sessionsFixture = sessionsFixture.filter((entry) => entry.id !== params.id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(
    "http://test.local/api/exercise/history/by-exercise/:exerciseId",
    ({ params }) => {
      const exerciseId = params.exerciseId as string;
      exerciseHistoryRequests.push(exerciseId);
      const matches = sessionsFixture.filter((session) =>
        (session.set_logs ?? []).some((log) => log.exercise_id === exerciseId),
      );
      return HttpResponse.json({
        exercise_id: exerciseId,
        exercise_name: "Remo con mancuernas",
        last_done: "2026-12-19",
        count: matches.length,
        total_sets: 1,
        sessions: matches.map((session) =>
          historyEntry(session, (log) => log.exercise_id === exerciseId),
        ),
      });
    },
  ),
  http.get(
    "http://test.local/api/exercise/history/by-muscle/:muscle",
    ({ params }) => {
      const muscle = params.muscle as string;
      muscleHistoryRequests.push(muscle);
      const matches = sessionsFixture.filter((session) =>
        (session.set_logs ?? []).some(
          (log) =>
            (log.primary_muscles ?? []).includes(muscle) ||
            (log.secondary_muscles ?? []).includes(muscle),
        ),
      );
      return HttpResponse.json({
        muscle,
        last_done: matches.length > 0 ? "2026-12-19" : null,
        count: matches.length,
        total_sets: matches.length,
        sessions: matches.map((session) =>
          historyEntry(session, (log) =>
            [...(log.primary_muscles ?? []), ...(log.secondary_muscles ?? [])].includes(
              muscle,
            ),
          ),
        ),
      });
    },
  ),
);

beforeAll(() => server.listen());
beforeEach(() => {
  sessionsFixture = [detailedSession(), quickSession()];
  failSessions = false;
  sessionsGate = null;
  patchError = null;
  sessionsRequests.length = 0;
  exerciseHistoryRequests.length = 0;
  muscleHistoryRequests.length = 0;
  patchRequests.length = 0;
  deleteRequests.length = 0;
  sessionDetailRequests.length = 0;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <HistoryScreen />
    </SWRConfig>,
  );
}

describe("HistoryScreen listing", () => {
  it("renders finished sessions with snapshots, Bogotá timestamps, quick_complete and attribution", async () => {
    renderScreen();
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();

    expect(screen.getByRole("heading", { level: 1, name: "Historial" })).toBeInTheDocument();
    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Historial" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getAllByText("2 sesiones").length).toBeGreaterThanOrEqual(1);

    const detailed = screen.getByRole("article", {
      name: /Fuerza de cuerpo completo en casa/,
    });
    expect(within(detailed).getByText("Sesión del sábado 19 de diciembre")).toBeInTheDocument();
    expect(within(detailed).getByText("Foco: Fuerza y core")).toBeInTheDocument();
    expect(within(detailed).getByText("Sábado 19 de diciembre · 10:00 (America/Bogotá)")).toBeInTheDocument();
    expect(within(detailed).getByText("Sábado 19 de diciembre · 10:20 (America/Bogotá)")).toBeInTheDocument();
    expect(within(detailed).getByText("20 min")).toBeInTheDocument();
    expect(within(detailed).getByText("7/10")).toBeInTheDocument();
    expect(within(detailed).getByText("4/5")).toBeInTheDocument();
    expect(within(detailed).getByText("Molestia leve en rodilla")).toBeInTheDocument();
    expect(within(detailed).getByText("Buena sesión")).toBeInTheDocument();
    expect(within(detailed).getByText("Completada desde la app")).toBeInTheDocument();
    expect(within(detailed).queryByText("Sesión rápida")).toBeNull();

    const rowHeading = within(detailed).getByRole("heading", {
      level: 4,
      name: "Remo con mancuernas",
    });
    const rowGroup = rowHeading.closest("div.rounded-lg");
    expect(rowGroup).not.toBeNull();
    expect(within(rowGroup as HTMLElement).getByText("Principal")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("Espalda media")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("Dorsales")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("Bíceps")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("Serie 1")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("10 reps")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("6 kg")).toBeInTheDocument();
    expect(within(rowGroup as HTMLElement).getByText("Nota: Controlado")).toBeInTheDocument();

    const stretchHeading = within(detailed).getByRole("heading", {
      level: 4,
      name: "Estiramiento de isquiotibiales",
    });
    const stretchGroup = stretchHeading.closest("div.rounded-lg");
    expect(stretchGroup).not.toBeNull();
    expect(within(stretchGroup as HTMLElement).getByText("Isquiotibiales")).toBeInTheDocument();
    expect(within(stretchGroup as HTMLElement).getByText("30 s")).toBeInTheDocument();

    const quick = screen.getByRole("article", { name: /Empuje ligero/ });
    expect(within(quick).getByText("Sesión rápida")).toBeInTheDocument();
    expect(
      within(quick).getByTitle(
        "Sin detalle real por serie: se contó lo planificado.",
      ),
    ).toBeInTheDocument();
    expect(within(quick).getByText("Completada por Hermes a tu pedido")).toBeInTheDocument();
    expect(within(quick).getAllByText("Sin registro").length).toBeGreaterThanOrEqual(4);
  });

  it("filters by exercise and muscle via the history endpoints and shows no-results", async () => {
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");

    fireEvent.change(screen.getByLabelText("Ejercicio"), {
      target: { value: "ex-row" },
    });
    await waitFor(() => expect(exerciseHistoryRequests).toEqual(["ex-row"]));
    await waitFor(() => expect(screen.queryByText("Empuje ligero")).toBeNull());
    expect(screen.getByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Filtros activos" })).toHaveTextContent(
      "Ejercicio: Remo con mancuernas",
    );

    fireEvent.click(screen.getByRole("button", { name: "Quitar filtro: Ejercicio: Remo con mancuernas" }));
    await waitFor(() => expect(screen.getByText("Empuje ligero")).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText("Músculo"), {
      target: { value: "shoulders" },
    });
    await waitFor(() => expect(muscleHistoryRequests).toEqual(["shoulders"]));
    await waitFor(() => expect(screen.queryByText("Fuerza de cuerpo completo en casa")).toBeNull());
    expect(screen.getByText("Empuje ligero")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Músculo"), {
      target: { value: "chest" },
    });
    expect(await screen.findByText("Sin sesiones para esos filtros")).toBeInTheDocument();
    expect(
      screen.getByText("Probá con otro ejercicio o músculo, o limpiá los filtros."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Limpiar filtros" })[0]);
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
    expect(screen.getByText("Empuje ligero")).toBeInTheDocument();
  });

  it("shows empty, loading and error states", async () => {
    sessionsFixture = [];
    const first = renderScreen();
    expect(await screen.findByText("Todavía no hay sesiones terminadas")).toBeInTheDocument();
    first.unmount();

    sessionsFixture = [detailedSession()];
    let release!: () => void;
    sessionsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando el historial de sesiones" }),
    ).toBeInTheDocument();
    release();
    await screen.findByText("Fuerza de cuerpo completo en casa");
    second.unmount();

    failSessions = true;
    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar el historial de sesiones",
    );
    failSessions = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
  });
});

describe("HistoryScreen edit and delete", () => {
  it("validates the edit form and PATCHes feedback and set-log corrections", async () => {
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");

    fireEvent.click(
      screen.getByRole("button", { name: "Editar sesión del sábado 19 de diciembre" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Editar sesión" });
    expect(within(dialog).getByLabelText("RPE (1-10, opcional)")).toHaveValue(7);
    expect(within(dialog).getByLabelText("Energía (1-5, opcional)")).toHaveValue(4);

    fireEvent.change(within(dialog).getByLabelText("RPE (1-10, opcional)"), {
      target: { value: "11" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "El RPE debe ser un número entero entre 1 y 10.",
    );
    expect(patchRequests).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("RPE (1-10, opcional)"), {
      target: { value: "8" },
    });
    fireEvent.change(within(dialog).getByLabelText("Energía (1-5, opcional)"), {
      target: { value: "5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Molestias o dolor (opcional)"), {
      target: { value: "Sin molestias" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas (opcional)"), {
      target: { value: "Sesión corregida" },
    });
    const firstSet = within(dialog).getByRole("listitem", {
      name: "Remo con mancuernas · Serie 1",
    });
    fireEvent.change(within(firstSet).getByLabelText(/^Reps/), {
      target: { value: "12" },
    });
    fireEvent.change(within(firstSet).getByLabelText(/^Peso \(kg\)/), {
      target: { value: "7.5" },
    });
    fireEvent.change(within(firstSet).getByLabelText(/^Notas/), {
      target: { value: "Corregido" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));
    await waitFor(() => expect(patchRequests).toHaveLength(1));
    expect(patchRequests[0]).toEqual({
      id: "s-detailed",
      body: {
        rpe: 8,
        energy: 5,
        discomfort: "Sin molestias",
        notes: "Sesión corregida",
        set_logs: [
          {
            id: "log1",
            reps: 12,
            duration_seconds: null,
            weight: "7.5",
            notes: "Corregido",
          },
          {
            id: "log2",
            reps: null,
            duration_seconds: 30,
            weight: null,
            notes: null,
          },
        ],
      },
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Sesión actualizada.");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText("Sesión corregida")).toBeInTheDocument();
    expect(await screen.findByText("Sin molestias")).toBeInTheDocument();
  });

  it("surfaces serverMessage errors from PATCH and keeps the modal open", async () => {
    patchError = { code: "VALIDATION_ERROR", message: "cada serie debe conservar reps o duration_seconds" };
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");
    fireEvent.click(
      screen.getByRole("button", { name: "Editar sesión del sábado 19 de diciembre" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Editar sesión" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "cada serie debe conservar reps o duration_seconds",
    );
    expect(screen.getByRole("dialog", { name: "Editar sesión" })).toBeInTheDocument();
  });

  it("requires confirmation and explicitly DELETEs a session", async () => {
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");

    fireEvent.click(
      screen.getByRole("button", { name: "Eliminar sesión del sábado 19 de diciembre" }),
    );
    expect(deleteRequests).toHaveLength(0);
    const confirm = screen.getByRole("group", { name: "¿Eliminar esta sesión?" });
    expect(within(confirm).getByText(/Esta acción no se puede deshacer/)).toBeInTheDocument();

    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));
    await waitFor(() => expect(deleteRequests).toEqual(["s-detailed"]));
    expect(await screen.findByRole("status")).toHaveTextContent("Sesión eliminada.");
    await waitFor(() =>
      expect(screen.queryByText("Fuerza de cuerpo completo en casa")).toBeNull(),
    );
    expect(screen.getByText("Empuje ligero")).toBeInTheDocument();
  });
});


describe("HistoryScreen session detail", () => {
  it("fetches GET /sessions/{id} when opening detail and renders the fetched payload", async () => {
    const fetched: ExerciseSessionWire = {
      ...detailedSession(),
      notes: "Nota fresca del servidor",
      rpe: 9,
      set_logs: [
        {
          id: "log1",
          session_id: "s-detailed",
          workout_item_id: "i1",
          exercise_id: "ex-row",
          exercise_name: "Remo con mancuernas",
          primary_muscles: ["middle back"],
          secondary_muscles: ["biceps"],
          phase: "main",
          set_number: 1,
          reps: 14,
          duration_seconds: null,
          weight: 8,
          notes: "Fresco",
        },
      ],
      total_sets: 1,
    };
    server.use(
      http.get("http://test.local/api/exercise/sessions/:id", ({ params }) => {
        sessionDetailRequests.push(params.id as string);
        return HttpResponse.json(fetched);
      }),
    );
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Ver detalle de la sesión del sábado 19 de diciembre",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Detalle de la sesión" });
    expect(sessionDetailRequests).toEqual(["s-detailed"]);
    expect(within(dialog).getByText("Nota fresca del servidor")).toBeInTheDocument();
    expect(within(dialog).getByText("9/10")).toBeInTheDocument();
    expect(within(dialog).getByText("14 reps")).toBeInTheDocument();
    expect(within(dialog).getByText("8 kg")).toBeInTheDocument();
    expect(within(dialog).getByText("Nota: Fresco")).toBeInTheDocument();
    expect(within(dialog).queryByText("Buena sesión")).toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("surfaces a detail load failure without opening the modal", async () => {
    server.use(
      http.get("http://test.local/api/exercise/sessions/:id", ({ params }) => {
        sessionDetailRequests.push(params.id as string);
        return HttpResponse.json(
          { code: "INTERNAL_ERROR", message: "boom" },
          { status: 500 },
        );
      }),
    );
    renderScreen();
    await screen.findByText("Fuerza de cuerpo completo en casa");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Ver detalle de la sesión del sábado 19 de diciembre",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar el detalle de la sesión. Inténtalo de nuevo.",
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
