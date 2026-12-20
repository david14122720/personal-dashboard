import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseContextWire,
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
const contextRequests: string[] = [];
const sessionPosts: Array<{ workout_id: string }> = [];
const setPuts: Array<{ id: string; body: Record<string, unknown> }> = [];
const completePosts: Array<{ id: string; body: Record<string, unknown> }> = [];
const skipPosts: Array<{ id: string }> = [];
const finishPosts: Array<{ id: string; body: Record<string, unknown> }> = [];

const server = setupServer(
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
  contextRequests.length = 0;
  sessionPosts.length = 0;
  setPuts.length = 0;
  completePosts.length = 0;
  skipPosts.length = 0;
  finishPosts.length = 0;
});
afterEach(() => {
  server.resetHandlers();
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
    expect(within(stage).getByText(/calent\./)).toBeInTheDocument();
    expect(within(stage).getByText(/trabajo/)).toBeInTheDocument();
    expect(within(stage).getByText(/cierre/)).toBeInTheDocument();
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
