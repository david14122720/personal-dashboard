import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseCatalogWire,
  ExerciseContextWire,
  ExerciseMediaWire,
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
  usePathname: () => "/dashboard/ejercicio/",
}));

import ExerciseScreen from "./ExerciseScreen";

const TODAY_ID = "w-today";
const PAST_ID = "w-past";

function item(overrides: Partial<ExerciseWorkoutItemWire> & { id: string }): ExerciseWorkoutItemWire {
  return {
    position: 1,
    phase: "main",
    exercise_name: "Exercise",
    name_es: "Ejercicio",
    equipment: "Tapete",
    sets: 2,
    reps: 10,
    rest_seconds: 30,
    ...overrides,
  };
}

function todayWorkout(overrides: Partial<ExerciseWorkoutWire> = {}): ExerciseWorkoutWire {
  return {
    id: TODAY_ID,
    date: "2026-12-19",
    title: "Fuerza de cuerpo completo en casa",
    focus: "Fuerza y core",
    planned_minutes: 20,
    estimated_minutes: 20,
    equipment: ["Tapete", "Banda elástica", "Mancuernas 3–6 kg"],
    status: "planned",
    source: "agent",
    coach_notes:
      "La armé para 20 minutos con lo que tenés en casa. Ayer fue empuje, así que hoy prioricé tirón y core con descansos cortos; cuidé tu rodilla derecha con sentadilla en rango cómodo y nada de saltos.",
    created_at: "2026-12-19T11:40:00Z",
    agent_name: "Hermes",
    phase_minutes: { warmup: 4, main: 12, cooldown: 4 },
    items: [
      item({
        id: "i1",
        position: 1,
        phase: "warmup",
        exercise_name: "Band Pull Apart",
        name_es: "Apertura con banda",
        equipment: "Banda elástica",
        sets: 2,
        reps: 12,
        rest_seconds: 15,
        notes: "Apertura controlada, sin encoger hombros",
      }),
      item({
        id: "i2",
        position: 2,
        phase: "warmup",
        exercise_name: "Bodyweight Squat",
        name_es: "Sentadilla con peso corporal",
        equipment: "Sin equipo",
        sets: 2,
        reps: 8,
        notes: "rango cómodo",
      }),
      item({
        id: "i3",
        position: 1,
        phase: "main",
        exercise_name: "Bent Over Two-Dumbbell Row",
        name_es: "Remo con mancuernas",
        equipment: "Mancuernas 4–6 kg",
        sets: 3,
        reps: 10,
      }),
      item({
        id: "i4",
        position: 2,
        phase: "main",
        exercise_name: "Dumbbell Shoulder Press",
        name_es: "Press de hombros con mancuernas",
        equipment: "Mancuernas 3–5 kg",
        sets: 3,
        reps: 10,
      }),
      item({
        id: "i7",
        position: 1,
        phase: "cooldown",
        exercise_name: "Seated Floor Hamstring Stretch",
        name_es: "Estiramiento de isquiotibiales",
        equipment: "Tapete",
        sets: 2,
        duration_seconds: 30,
        reps: null,
      }),
      item({
        id: "i8",
        position: 2,
        phase: "cooldown",
        exercise_name: "Child's Pose",
        name_es: "Postura del niño",
        equipment: "Tapete",
        sets: 1,
        duration_seconds: 45,
        reps: null,
      }),
    ],
    ...overrides,
  };
}

function upcomingWorkout(overrides: Partial<ExerciseWorkoutWire> & { id: string }): ExerciseWorkoutWire {
  return {
    date: "2026-12-20",
    title: "Movilidad de cadera y espalda",
    focus: "Movilidad y recuperación",
    planned_minutes: 15,
    estimated_minutes: 15,
    equipment: ["Tapete"],
    status: "planned",
    source: "agent",
    items: [],
    ...overrides,
  };
}

function makeContext(overrides: Partial<ExerciseContextWire> = {}): ExerciseContextWire {
  return {
    planned_workouts: [
      todayWorkout(),
      upcomingWorkout({ id: "w-tomorrow", date: "2026-12-20" }),
      upcomingWorkout({
        id: "w-after",
        date: "2026-12-21",
        title: "Tren inferior con banda",
        focus: "Fuerza y estabilidad",
        planned_minutes: 25,
        estimated_minutes: 25,
        equipment: ["Tapete", "Banda elástica", "Mancuernas 3–6 kg"],
        source: "manual",
      }),
    ],
    unconfirmed_past: [
      upcomingWorkout({
        id: PAST_ID,
        date: "2026-12-18",
        title: "Empuje ligero y core",
        focus: "Empuje y core",
        planned_minutes: 15,
        estimated_minutes: 15,
        source: "agent",
      }),
    ],
    profile: {
      equipment: ["Tapete", "Banda elástica", "Mancuernas 3–6 kg"],
      level: "Intermedio en casa",
      goals: "Fuerza y constancia",
      limitations: "Molestia leve en rodilla derecha",
    },
    profile_complete: true,
    adherence: {
      week_percent: 75,
      week_planned: 4,
      week_completed: 3,
      week_skipped: 1,
      current_streak_days: 4,
      best_streak_days: 9,
      minutes_this_week: 50,
      week_start: "2026-12-14",
      week_end: "2026-12-20",
      hint: "Si terminás la sesión de hoy, pasás a 4 de 4 y la racha sube a 5 días.",
    },
    hints: ["Pecho sin trabajar hace 5 días"],
    user_notes: [],
    ...overrides,
  };
}

let contextFixture: ExerciseContextWire = makeContext();
let failContext = false;
let contextGate: Promise<void> | null = null;
let serverErrorOnComplete: { code: string; message: string } | null = null;
let serverErrorOnUnlog: { code: string; message: string } | null = null;
const contextRequests: string[] = [];
const sessionPosts: Array<{ workout_id: string }> = [];
const setPuts: Array<{ id: string; body: Record<string, unknown> }> = [];
const setDeletes: Array<{ id: string; itemId: string; setNumber: string }> = [];
const completePosts: Array<{ id: string; body: Record<string, unknown> }> = [];
const skipPosts: Array<{ id: string }> = [];
const finishPosts: Array<{ id: string; body: Record<string, unknown> }> = [];
const catalogDetails: Record<string, ExerciseCatalogWire> = {};

function catalogDetail(
  id: string,
  overrides: Partial<ExerciseCatalogWire> = {},
): ExerciseCatalogWire {
  return {
    id,
    name: "Band Pull Apart",
    force: "pull",
    level: "beginner",
    mechanic: "isolation",
    equipment: ["bands"],
    primary_muscles: ["shoulders"],
    secondary_muscles: ["traps"],
    instructions: ["Pull the band apart"],
    category: "strength",
    images: [],
    source: "free-exercise-db",
    name_es: null,
    instructions_es: null,
    active: true,
    user_id: null,
    home_only: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const server = setupServer(
  http.get("http://test.local/api/exercise/catalog/:id", ({ params }) => {
    const detail = catalogDetails[params.id as string];
    if (!detail) {
      return HttpResponse.json({ code: "NOT_FOUND", message: "missing" }, { status: 404 });
    }
    return HttpResponse.json(detail);
  }),
  http.get("http://test.local/api/exercise/context", async ({ request }) => {
    const url = new URL(request.url);
    contextRequests.push(url.search);
    if (contextGate) await contextGate;
    if (failContext) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(contextFixture);
  }),
  http.post("http://test.local/api/exercise/sessions", async ({ request }) => {
    const body = (await request.json()) as { workout_id: string };
    sessionPosts.push(body);
    return HttpResponse.json(
      {
        id: "s1",
        workout_id: body.workout_id,
        started_at: "2026-12-19T15:00:00Z",
      },
      { status: 201 },
    );
  }),
  http.put("http://test.local/api/exercise/sessions/:id/sets", async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    setPuts.push({ id: params.id as string, body });
    return HttpResponse.json({ id: "log1", session_id: params.id, ...body });
  }),
  http.delete(
    "http://test.local/api/exercise/sessions/:id/sets/:itemId/:setNumber",
    ({ params }) => {
      const id = params.id as string;
      const itemId = params.itemId as string;
      const setNumber = params.setNumber as string;
      setDeletes.push({ id, itemId, setNumber });
      if (serverErrorOnUnlog) {
        return HttpResponse.json(serverErrorOnUnlog, { status: 422 });
      }
      const session = contextFixture.planned_workouts[0]?.active_session;
      if (session?.set_logs) {
        session.set_logs = session.set_logs.filter(
          (log) => !(log.workout_item_id === itemId && log.set_number === Number(setNumber)),
        );
      }
      return new HttpResponse(null, { status: 204 });
    },
  ),
  http.post("http://test.local/api/exercise/workouts/:id/complete", async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    if (serverErrorOnComplete) {
      return HttpResponse.json(serverErrorOnComplete, { status: 422 });
    }
    completePosts.push({ id: params.id as string, body });
    return HttpResponse.json({ ...todayWorkout(), id: params.id, status: "done" });
  }),
  http.post("http://test.local/api/exercise/workouts/:id/skip", async ({ params, request }) => {
    await request.json();
    skipPosts.push({ id: params.id as string });
    return HttpResponse.json({ ...todayWorkout(), id: params.id, status: "skipped" });
  }),
  http.post("http://test.local/api/exercise/sessions/:id/finish", async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    finishPosts.push({ id: params.id as string, body });
    return HttpResponse.json({
      id: params.id,
      workout_id: TODAY_ID,
      started_at: "2026-12-19T15:00:00Z",
      ended_at: "2026-12-19T15:20:00Z",
    });
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  contextFixture = makeContext();
  failContext = false;
  contextGate = null;
  serverErrorOnComplete = null;
  serverErrorOnUnlog = null;
  contextRequests.length = 0;
  sessionPosts.length = 0;
  setPuts.length = 0;
  setDeletes.length = 0;
  completePosts.length = 0;
  skipPosts.length = 0;
  finishPosts.length = 0;
  for (const key of Object.keys(catalogDetails)) delete catalogDetails[key];
});
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ExerciseScreen />
    </SWRConfig>,
  );
}

async function findTodayTitle(): Promise<HTMLElement> {
  return screen.findByText("Fuerza de cuerpo completo en casa");
}

describe("ExerciseScreen rendered context", () => {
  it("renders the selected session-focus artboard data from GET /exercise/context", async () => {
    renderScreen();
    await findTodayTitle();

    // Request contract: days_back=14&days_ahead=3 exactly once.
    expect(contextRequests).toEqual(["?days_back=14&days_ahead=3"]);

    expect(screen.getByRole("heading", { level: 1, name: "Ejercicio" })).toBeInTheDocument();
    expect(screen.getByText("Modo sesión · 20 listos")).toBeInTheDocument();

    // Module sub-navigation: all six destinations, Hoy current.
    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    const subLinks = within(subnav).getAllByRole("link");
    expect(subLinks.map((link) => link.textContent?.trim())).toEqual([
      "Hoy",
      "Semana",
      "Historial",
      "Biblioteca",
      "Progreso",
      "Perfil",
    ]);
    expect(within(subnav).getByRole("link", { name: "Hoy" })).toHaveAttribute("href", "/dashboard/ejercicio/");
    expect(within(subnav).getByRole("link", { name: "Hoy" })).toHaveAttribute("aria-current", "page");
    expect(within(subnav).getByRole("link", { name: "Semana" })).toHaveAttribute("href", "/dashboard/ejercicio/semana/");
    expect(within(subnav).getByRole("link", { name: "Historial" })).toHaveAttribute("href", "/dashboard/ejercicio/historial/");
    expect(within(subnav).getByRole("link", { name: "Biblioteca" })).toHaveAttribute("href", "/dashboard/ejercicio/biblioteca/");
    expect(within(subnav).getByRole("link", { name: "Progreso" })).toHaveAttribute("href", "/dashboard/ejercicio/progreso/");
    expect(within(subnav).getByRole("link", { name: "Perfil" })).toHaveAttribute("href", "/dashboard/ejercicio/perfil/");
    expect(within(subnav).getByRole("link", { name: "Semana" })).not.toHaveAttribute("aria-current");
    expect(screen.getAllByText("Hoy · sábado 19 de diciembre")).toHaveLength(2);

    // Unconfirmed past alert.
    const unconfirmed = screen.getByRole("region", { name: "Rutinas pasadas sin confirmar" });
    expect(within(unconfirmed).getByText("¿La hiciste?")).toBeInTheDocument();
    expect(within(unconfirmed).getByText(/Empuje ligero y core · 15 min · Coach/)).toBeInTheDocument();
    expect(within(unconfirmed).getByRole("button", { name: /Terminada: Empuje ligero y core/ })).toBeInTheDocument();
    expect(within(unconfirmed).getByRole("button", { name: /Omitida: Empuje ligero y core/ })).toBeInTheDocument();

    // Compact today header + coach notes attribution (Bogotá timezone).
    const todaySection = screen.getByRole("region", { name: "Fuerza de cuerpo completo en casa" });
    expect(within(todaySection).getByText("Plan 20 min · estimado 20 min")).toBeInTheDocument();
    expect(within(todaySection).getByText("Coach")).toBeInTheDocument();
    expect(within(todaySection).getByText("Fuerza y core")).toBeInTheDocument();
    expect(within(todaySection).getByText("Tapete")).toBeInTheDocument();
    expect(within(todaySection).getByText("Por qué la armé así")).toBeInTheDocument();
    expect(within(todaySection).getByText(/La armé para 20 minutos/)).toBeInTheDocument();
    expect(
      within(todaySection).getByText("Hermes · armada hoy 06:40 · America/Bogotá"),
    ).toBeInTheDocument();

    // Stage: timer ring, phase split, current exercise, sets and next controls.
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    expect(within(stage).getByText("Total estimado")).toBeInTheDocument();
    expect(within(stage).getByText("20:00")).toBeInTheDocument();
    const phases = within(stage).getByRole("group", { name: "Fases de la sesión" });
    expect(within(phases).getByText(/calent\./)).toBeInTheDocument();
    expect(within(phases).getByText(/trabajo/)).toBeInTheDocument();
    expect(within(phases).getByText(/cierre/)).toBeInTheDocument();
    expect(within(stage).getByText("Ejercicio actual · 01 de 06")).toBeInTheDocument();
    expect(within(stage).getByRole("heading", { name: "Apertura con banda" })).toBeInTheDocument();
    expect(within(stage).getByText("Band Pull Apart")).toBeInTheDocument();
    expect(within(stage).getByText("2 series × 12 reps")).toBeInTheDocument();
    expect(within(stage).getByText("15 s descanso")).toBeInTheDocument();
    expect(
      within(stage).getByRole("button", { name: /Apertura con banda, serie 1: Pendiente/ }),
    ).toBeInTheDocument();
    expect(within(stage).getByText("Después: Sentadilla con peso corporal · 2 series × 8 reps")).toBeInTheDocument();
    expect(within(stage).getByRole("button", { name: "Empezar" })).toBeInTheDocument();
    expect(within(stage).getByRole("button", { name: "Sesión terminada" })).toBeInTheDocument();
    expect(within(stage).getByRole("button", { name: "Omitir" })).toBeInTheDocument();

    // Full routine grouped by phase.
    const routine = screen.getByRole("region", { name: "Rutina completa" });
    expect(within(routine).getByText("Calentamiento")).toBeInTheDocument();
    expect(within(routine).getByText("Principal")).toBeInTheDocument();
    expect(within(routine).getByText("Enfriamiento")).toBeInTheDocument();
    expect(within(routine).getByText("Remo con mancuernas")).toBeInTheDocument();
    expect(
      within(routine).getByText(
        "Bent Over Two-Dumbbell Row · Mancuernas 4–6 kg · 30 s descanso",
      ),
    ).toBeInTheDocument();
    expect(within(routine).getByText("2×30 s")).toBeInTheDocument();
    expect(
      within(routine).getByText(
        "6 ejercicios · calentamiento 4 min + principal 12 min + enfriamiento 4 min",
      ),
    ).toBeInTheDocument();

    // Adherence card.
    const adherence = screen.getByRole("region", { name: "Adherencia semanal" });
    expect(within(adherence).getByText("75%")).toBeInTheDocument();
    expect(within(adherence).getByText("3 de 4 rutinas completadas")).toBeInTheDocument();
    expect(within(adherence).getByText("4 días")).toBeInTheDocument();
    expect(within(adherence).getByText("9 días")).toBeInTheDocument();
    expect(within(adherence).getByText("50 min")).toBeInTheDocument();
    expect(
      within(adherence).getByText("Si terminás la sesión de hoy, pasás a 4 de 4 y la racha sube a 5 días."),
    ).toBeInTheDocument();
    expect(within(adherence).getByRole("link", { name: /Ver progreso/ })).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/progreso/",
    );

    // Profile / equipment card.
    const profile = screen.getByRole("region", { name: "Tu equipo" });
    expect(within(profile).getByText("Intermedio en casa")).toBeInTheDocument();
    expect(within(profile).getByText("Fuerza y constancia")).toBeInTheDocument();
    expect(within(profile).getByText("Molestia leve en rodilla derecha")).toBeInTheDocument();
    expect(within(profile).getByRole("link", { name: /Editar perfil/ })).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/perfil/",
    );

    // Session rules.
    const rules = screen.getByRole("region", { name: "Reglas de la sesión" });
    expect(within(rules).getByText(/Solo tu toque o un pedido a Hermes/)).toBeInTheDocument();
    expect(within(rules).getByText(/sesión rápida/)).toBeInTheDocument();
    expect(within(rules).getByText(/snapshot inmutable/)).toBeInTheDocument();

    // Upcoming days.
    const upcoming = screen.getByRole("region", { name: "Mañana y pasado mañana" });
    expect(within(upcoming).getByText("Movilidad de cadera y espalda")).toBeInTheDocument();
    expect(within(upcoming).getByText("Tren inferior con banda")).toBeInTheDocument();
    expect(within(upcoming).getByText("Domingo · mañana")).toBeInTheDocument();
    expect(within(upcoming).getByText("Lunes · pasado mañana")).toBeInTheDocument();
    expect(within(upcoming).getByRole("link", { name: "Ver semana" })).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/semana/",
    );
    const cards = within(upcoming).getAllByRole("article");
    expect(within(cards[0]).getByText("Coach")).toBeInTheDocument();
    expect(within(cards[1]).getByText("Manual")).toBeInTheDocument();
  });

  it("navigates between exercises with previous/next controls", async () => {
    renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });

    fireEvent.click(within(stage).getByRole("button", { name: "Ejercicio siguiente" }));
    expect(within(stage).getByRole("heading", { name: "Sentadilla con peso corporal" })).toBeInTheDocument();
    expect(within(stage).getByText("Ejercicio actual · 02 de 06")).toBeInTheDocument();

    fireEvent.click(within(stage).getByRole("button", { name: "Ejercicio anterior" }));
    expect(within(stage).getByRole("heading", { name: "Apertura con banda" })).toBeInTheDocument();
  });
});

describe("ExerciseScreen mutations", () => {
  it("starts a session with POST /exercise/sessions", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Empezar" }));
    await waitFor(() => expect(sessionPosts).toEqual([{ workout_id: TODAY_ID }]));
    expect(await screen.findByText("En curso")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Empezar" })).toBeDisabled();
  });

  it("auto-starts a session then logs a set with PUT /exercise/sessions/{id}/sets", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(
      screen.getByRole("button", { name: /Apertura con banda, serie 1: Pendiente/ }),
    );
    await waitFor(() => expect(setPuts).toHaveLength(1));
    expect(sessionPosts).toEqual([{ workout_id: TODAY_ID }]);
    expect(setPuts[0]).toEqual({
      id: "s1",
      body: { workout_item_id: "i1", set_number: 1, reps: 12 },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Apertura con banda, serie 1: Hecho/ }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
  });

  it("one-tap Sesión terminada completes the workout when no session is active", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Sesión terminada" }));
    await waitFor(() => expect(completePosts).toEqual([{ id: TODAY_ID, body: {} }]));
    expect(finishPosts).toHaveLength(0);
    expect(await screen.findByRole("status")).toHaveTextContent("Sesión terminada y guardada.");
  });

  it("finishes the active session when one was started", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Empezar" }));
    await waitFor(() => expect(sessionPosts).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Empezar" })).toBeDisabled());

    fireEvent.click(screen.getByRole("button", { name: "Sesión terminada" }));
    await waitFor(() => expect(finishPosts).toEqual([{ id: "s1", body: {} }]));
    expect(completePosts).toHaveLength(0);
  });

  it("asks for confirmation before skipping and then calls POST /workouts/{id}/skip", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Omitir" }));
    expect(skipPosts).toHaveLength(0);
    expect(screen.getByText(/¿Omitir la rutina de hoy\?/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sí, omitir" }));
    await waitFor(() => expect(skipPosts).toEqual([{ id: TODAY_ID }]));
    expect(await screen.findByRole("status")).toHaveTextContent("Rutina de hoy omitida.");
  });

  it("confirms an unconfirmed past routine as done via complete", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: /Terminada: Empuje ligero y core/ }));
    await waitFor(() => expect(completePosts).toEqual([{ id: PAST_ID, body: {} }]));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Rutina pasada marcada como terminada.",
    );
    await waitFor(() => expect(screen.queryByText("¿La hiciste?")).toBeNull());
  });

  it("confirms an unconfirmed past routine as skipped via skip", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: /Omitida: Empuje ligero y core/ }));
    await waitFor(() => expect(skipPosts).toEqual([{ id: PAST_ID }]));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Rutina pasada marcada como omitida.",
    );
  });

  it("surfaces serverMessage Spanish validation errors", async () => {
    serverErrorOnComplete = {
      code: "VALIDATION_ERROR",
      message: "La sesión ya fue cerrada.",
    };
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Sesión terminada" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("La sesión ya fue cerrada.");
  });
});

describe("ExerciseScreen states", () => {
  it("shows the loading skeleton until the context read resolves", async () => {
    let release!: () => void;
    contextGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando tu sesión de hoy" }),
    ).toBeInTheDocument();
    release();
    await findTodayTitle();
    expect(
      screen.queryByRole("status", { name: "Cargando tu sesión de hoy" }),
    ).toBeNull();
  });

  it("renders the empty routine state with Hermes invite and manual create link", async () => {
    contextFixture = makeContext({
      planned_workouts: [],
      unconfirmed_past: [],
      profile: null,
      profile_complete: false,
      adherence: {
        week_percent: null,
        week_planned: 0,
        week_completed: 0,
        current_streak_days: 0,
        best_streak_days: 0,
        minutes_this_week: 0,
        week_start: "2026-12-14",
        week_end: "2026-12-20",
      },
    });
    renderScreen();

    expect(await screen.findByText("Sin rutina para hoy")).toBeInTheDocument();
    expect(screen.getByText(/Decile a Hermes/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Crear a mano" })).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/biblioteca/",
    );
    expect(screen.queryByRole("button", { name: "Empezar" })).toBeNull();
    expect(screen.getByText("Sin rutinas planificadas para mañana y pasado mañana.")).toBeInTheDocument();
    expect(screen.getByText("Completá tu equipo y limitaciones para que Hermes arme mejores rutinas.")).toBeInTheDocument();
  });

  it("renders the error state with retry and recovers on retry", async () => {
    failContext = true;
    renderScreen();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar el módulo de ejercicio",
    );
    failContext = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
    expect(contextRequests.length).toBeGreaterThanOrEqual(2);
  });
});


describe("ExerciseScreen advanced session mode", () => {
  it("runs the work/rest timer with start/pause/reset, cleans up on unmount and never auto-completes", async () => {
    const view = renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    const timerGroup = within(stage).getByRole("group", {
      name: "Temporizador de trabajo y descanso",
    });
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:00");
    expect(within(timerGroup).getByText("Trabajo abierto")).toBeInTheDocument();

    vi.useFakeTimers();
    fireEvent.click(within(timerGroup).getByRole("button", { name: "Iniciar temporizador" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      within(timerGroup).getByRole("timer", { name: "Temporizador de Trabajo: 00:01" }),
    ).toHaveTextContent("00:01");

    fireEvent.click(within(timerGroup).getByRole("button", { name: "Pausar temporizador" }));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:01");

    fireEvent.click(within(timerGroup).getByRole("button", { name: "Iniciar temporizador" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:02");

    fireEvent.click(within(timerGroup).getByRole("button", { name: "Reiniciar temporizador" }));
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:00");

    fireEvent.click(within(timerGroup).getByRole("button", { name: "Descanso" }));
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:15");
    expect(within(timerGroup).getByText("Descanso: 00:15")).toBeInTheDocument();

    fireEvent.click(within(timerGroup).getByRole("button", { name: "Iniciar temporizador" }));
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(within(timerGroup).getByRole("timer")).toHaveTextContent("00:00");
    expect(within(timerGroup).getByText("Tiempo cumplido")).toBeInTheDocument();
    expect(within(timerGroup).getByRole("button", { name: "Iniciar temporizador" })).toBeInTheDocument();
    expect(completePosts).toHaveLength(0);
    expect(finishPosts).toHaveLength(0);
    expect(setPuts).toHaveLength(0);
    expect(sessionPosts).toHaveLength(0);

    const clearSpy = vi.spyOn(window, "clearInterval");
    fireEvent.click(within(timerGroup).getByRole("button", { name: "Iniciar temporizador" }));
    expect(within(timerGroup).getByRole("button", { name: "Pausar temporizador" })).toBeInTheDocument();
    view.unmount();
    expect(clearSpy).toHaveBeenCalled();
  });

  it("shows the current exercise image and Spanish instructions from the catalog detail", async () => {
    const base = makeContext();
    base.planned_workouts[0].items = [
      item({
        id: "i1",
        position: 1,
        phase: "warmup",
        exercise_id: "ex-band",
        exercise_name: "Band Pull Apart",
        name_es: null,
        equipment: ["bands"],
        sets: 2,
        reps: 12,
        rest_seconds: 15,
      }),
    ];
    contextFixture = base;
    catalogDetails["ex-band"] = catalogDetail("ex-band", {
      images: ["https://cdn.example.test/band.jpg"],
      instructions: ["Pull the band apart"],
      instructions_es: ["Separá la banda"],
    });
    renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    expect(
      await within(stage).findByRole("img", { name: "Imagen de Band Pull Apart" }),
    ).toHaveAttribute("src", "https://cdn.example.test/band.jpg");
    expect(within(stage).getByText("Instrucciones")).toBeInTheDocument();
    expect(await within(stage).findByText("Separá la banda")).toBeInTheDocument();
    expect(within(stage).queryByText("Pull the band apart")).toBeNull();
  });

  it("renders ExerciseMedia cascade and visible attribution for the current exercise when media[] is present", async () => {
    const base = makeContext();
    base.planned_workouts[0].items = [
      item({
        id: "i1",
        position: 1,
        phase: "warmup",
        exercise_id: "ex-band",
        exercise_name: "Band Pull Apart",
        name_es: null,
        equipment: ["bands"],
        sets: 2,
        reps: 12,
        rest_seconds: 15,
      }),
    ];
    contextFixture = base;
    const media: ExerciseMediaWire[] = [
      {
        id: "repdb-1",
        exercise_id: "ex-band",
        type: "image",
        url: "https://cdn.jsdelivr.net/gh/repdb/pose.webp",
        position: 0,
        source: "repdb",
        license: "RepDB Free Tier License v1.0",
        attribution_text: "Exercise data by RepDB (repdb.co)",
        match_confidence: "high",
      },
    ];
    catalogDetails["ex-band"] = catalogDetail("ex-band", {
      images: ["https://cdn.example.test/legacy.jpg"],
      media,
    });
    renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    const img = await within(stage).findByRole("img", { name: "Imagen de Band Pull Apart" });
    expect(img).toHaveAttribute("src", media[0].url);
    expect(within(stage).getByText("Exercise data by RepDB (repdb.co)")).toBeInTheDocument();
    expect(within(stage).getByText("Fuente: repdb")).toBeInTheDocument();
    expect(
      within(stage).getByText("Licencia: RepDB Free Tier License v1.0"),
    ).toBeInTheDocument();
    expect(within(stage).queryByRole("img", { name: /legacy/ })).toBeNull();
  });

  it("stacks and bounds session media above details so a long title wraps by words on mobile and desktop", async () => {
    const base = makeContext();
    base.planned_workouts[0].items = [
      item({
        id: "i1",
        position: 1,
        phase: "warmup",
        exercise_id: "ex-stretch",
        exercise_name: "Dynamic Back Stretch",
        name_es: "Estiramiento dinámico de espalda",
        equipment: ["body only"],
        sets: 2,
        reps: 8,
        rest_seconds: 15,
      }),
    ];
    contextFixture = base;
    const media: ExerciseMediaWire[] = [
      {
        id: "free-1",
        exercise_id: "ex-stretch",
        type: "image",
        url: "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/Dynamic_Back_Stretch/0.jpg",
        position: 0,
        source: "free-exercise-db",
        license: "Unlicense (data); image license unclear — personal use only, do not redistribute",
        attribution_text:
          "Images from yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; upstream image rights unclear — personal use only, no redistribution",
        match_confidence: "exact",
      },
    ];
    catalogDetails["ex-stretch"] = catalogDetail("ex-stretch", {
      name: "Dynamic Back Stretch",
      name_es: "Estiramiento dinámico de espalda",
      images: [media[0].url],
      instructions: ["Stand tall and reach up"],
      instructions_es: ["Ponete de pie y estirá los brazos hacia arriba"],
      media,
    });
    renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    const image = await within(stage).findByRole("img", {
      name: "Imagen de Estiramiento dinámico de espalda",
    });
    const figure = image.closest("figure");
    expect(figure).toHaveClass("min-w-0", "max-w-full");
    const mediaSlot = figure?.parentElement;
    expect(mediaSlot).toHaveClass("mx-auto", "w-full", "max-w-sm");
    const layout = mediaSlot?.parentElement;
    expect(layout).toHaveClass("flex", "min-w-0", "flex-col");
    expect(layout).not.toHaveClass("sm:flex-row");
    const title = within(stage).getByRole("heading", {
      level: 3,
      name: "Estiramiento dinámico de espalda",
    });
    expect(title).toHaveClass("break-words");
    expect(title.parentElement).toHaveClass("min-w-0", "flex-1");
    expect(title.parentElement?.parentElement).toBe(layout);
  });

  it("falls back to English instructions and works without an image", async () => {
    const base = makeContext();
    base.planned_workouts[0].items = [
      item({
        id: "i1",
        position: 1,
        phase: "warmup",
        exercise_id: "ex-band",
        exercise_name: "Band Pull Apart",
        name_es: null,
        equipment: ["bands"],
        sets: 2,
        reps: 12,
        rest_seconds: 15,
      }),
    ];
    contextFixture = base;
    catalogDetails["ex-band"] = catalogDetail("ex-band", {
      images: [],
      instructions: ["Pull the band apart"],
      instructions_es: null,
    });
    renderScreen();
    await findTodayTitle();
    const stage = screen.getByRole("region", { name: "Sesión de hoy · vista previa" });
    expect(await within(stage).findByText("Pull the band apart")).toBeInTheDocument();
    expect(
      within(stage).queryByRole("img", { name: "Imagen de Band Pull Apart" }),
    ).toBeNull();
    expect(within(stage).getByRole("heading", { name: "Band Pull Apart" })).toBeInTheDocument();
  });

  it("unmarks a logged set via DELETE, persists after reload, and marks it again without restarting the active session", async () => {
    const base = makeContext();
    base.planned_workouts[0].status = "in_progress";
    base.planned_workouts[0].active_session = {
      id: "s-active",
      workout_id: TODAY_ID,
      started_at: "2026-12-19T15:00:00Z",
      set_logs: [{ id: "log1", workout_item_id: "i1", set_number: 1, reps: 12 }],
    };
    contextFixture = base;
    const { unmount } = renderScreen();
    await findTodayTitle();
    const marked = screen.getByRole("button", {
      name: /Apertura con banda, serie 1: Hecho/,
    });
    expect(marked).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(marked);
    await waitFor(() =>
      expect(setDeletes).toEqual([{ id: "s-active", itemId: "i1", setNumber: "1" }]),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Apertura con banda, serie 1: Pendiente/ }),
      ).toHaveAttribute("aria-pressed", "false"),
    );
    expect(setPuts).toHaveLength(0);
    expect(sessionPosts).toHaveLength(0);

    // Reload: the server no longer has the log, so the set stays unmarked.
    unmount();
    renderScreen();
    await findTodayTitle();
    expect(
      screen.getByRole("button", { name: /Apertura con banda, serie 1: Pendiente/ }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(setDeletes).toHaveLength(1);

    fireEvent.click(
      screen.getByRole("button", { name: /Apertura con banda, serie 1: Pendiente/ }),
    );
    await waitFor(() => expect(setPuts).toHaveLength(1));
    expect(setPuts[0]).toEqual({
      id: "s-active",
      body: { workout_item_id: "i1", set_number: 1, reps: 12 },
    });
    expect(sessionPosts).toHaveLength(0);
  });

  it("surfaces a DELETE failure without falsely unmarking the set", async () => {
    const base = makeContext();
    base.planned_workouts[0].status = "in_progress";
    base.planned_workouts[0].active_session = {
      id: "s-active",
      workout_id: TODAY_ID,
      started_at: "2026-12-19T15:00:00Z",
      set_logs: [{ id: "log1", workout_item_id: "i1", set_number: 1, reps: 12 }],
    };
    contextFixture = base;
    serverErrorOnUnlog = {
      code: "VALIDATION_ERROR",
      message: "La sesión ya fue cerrada.",
    };
    renderScreen();
    await findTodayTitle();

    fireEvent.click(
      screen.getByRole("button", { name: /Apertura con banda, serie 1: Hecho/ }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("La sesión ya fue cerrada.");
    expect(setDeletes).toEqual([{ id: "s-active", itemId: "i1", setNumber: "1" }]);
    expect(
      screen.getByRole("button", { name: /Apertura con banda, serie 1: Hecho/ }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(setPuts).toHaveLength(0);
  });

  it("offers optional feedback that can be submitted or skipped and calls session_finish when active", async () => {
    renderScreen();
    await findTodayTitle();

    fireEvent.click(screen.getByRole("button", { name: "Empezar" }));
    await waitFor(() => expect(sessionPosts).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Terminar con feedback" }));
    const dialog = screen.getByRole("dialog", { name: "Terminar sesión" });
    expect(within(dialog).getByLabelText("RPE (1-10, opcional)")).toHaveValue(null);
    expect(within(dialog).getByLabelText("Energía (1-5, opcional)")).toHaveValue(null);
    expect(within(dialog).getByText(/Podés terminar sin completar ningún campo/)).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("RPE (1-10, opcional)"), {
      target: { value: "11" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar feedback y terminar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "El RPE debe ser un número entero entre 1 y 10.",
    );
    expect(finishPosts).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("RPE (1-10, opcional)"), {
      target: { value: "7" },
    });
    fireEvent.change(within(dialog).getByLabelText("Energía (1-5, opcional)"), {
      target: { value: "4" },
    });
    fireEvent.change(within(dialog).getByLabelText("Molestias o dolor (opcional)"), {
      target: { value: "Molestia leve" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas (opcional)"), {
      target: { value: "Buen ritmo" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar feedback y terminar" }));

    await waitFor(() =>
      expect(finishPosts).toEqual([
        {
          id: "s1",
          body: {
            rpe: 7,
            energy: 4,
            discomfort: "Molestia leve",
            notes: "Buen ritmo",
          },
        },
      ]),
    );
    expect(completePosts).toHaveLength(0);
    expect(await screen.findByRole("status")).toHaveTextContent("Sesión terminada y guardada.");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("supports finishing without feedback from the optional panel when no session is active", async () => {
    renderScreen();
    await findTodayTitle();
    fireEvent.click(screen.getByRole("button", { name: "Terminar con feedback" }));
    const dialog = screen.getByRole("dialog", { name: "Terminar sesión" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Terminar sin feedback" }));
    await waitFor(() => expect(completePosts).toEqual([{ id: TODAY_ID, body: {} }]));
    expect(finishPosts).toHaveLength(0);
  });

  it("opens the shared Registrar peso modal from the Hoy header", async () => {
    renderScreen();
    await findTodayTitle();

    const trigger = screen.getByRole("button", { name: "Registrar peso" });
    expect(trigger).toHaveClass("min-h-11");
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    expect(within(dialog).getByLabelText("Fecha")).toHaveValue("2026-12-19");
    expect(within(dialog).getByLabelText("Peso (kg)")).toHaveClass("min-h-11");
    expect(within(dialog).getByRole("button", { name: "Guardar peso" })).toHaveClass(
      "min-h-11",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Registrar peso" })).toBeNull(),
    );
  });
});
