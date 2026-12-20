import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ExerciseSessionWire, ExerciseStatsWire } from "@/lib/api/exercise";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/ejercicio/progreso/",
}));

import ProgressScreen from "./ProgressScreen";

function rangeDays(range: string): number {
  return Number(range.replace("d", "")) || 30;
}

function makeStats(range = "30d"): ExerciseStatsWire {
  const days = rangeDays(range);
  return {
    today: "2026-12-19",
    range: { days, from: "2026-11-20", to: "2026-12-19" },
    adherence: {
      week_percent: 80,
      week_planned: 5,
      week_completed: 4,
      week_skipped: 1,
      current_streak_days: 4,
      best_streak_days: 9,
      minutes_this_week: 60,
      week_start: "2026-12-14",
      week_end: "2026-12-20",
      days_7: { from: "2026-12-13", to: "2026-12-19", planned: 4, completed: 3, skipped: 1, percent: 75 },
      days_30: { from: "2026-11-20", to: "2026-12-19", planned: 12, completed: 9, skipped: 2, percent: 75 },
    },
    volume: {
      sessions_this_week: 2,
      minutes_this_week: 45,
      weekly: [
        { week_start: "2026-12-01", week_end: "2026-12-07", sessions: 2, minutes: 40 },
        { week_start: "2026-12-08", week_end: "2026-12-14", sessions: 3, minutes: 55.5 },
      ],
      muscle_volume_7d: {
        chest: { sets: 4, primary_sets: 3, secondary_sets: 1 },
        triceps: { sets: 2, primary_sets: 2, secondary_sets: 0 },
      },
      muscle_volume_30d: {
        chest: { sets: 7 },
        lats: { sets: 3 },
      },
      muscle_volume_range: {
        chest: { sets: 9 },
        lats: { sets: 4 },
        shoulders: { sets: 3 },
      },
    },
    variety: {
      distinct_exercises_14d: 4,
      distinct_exercises_30d: 6,
      top_repeated: [
        { exercise_id: "ex-bench", exercise_name: "Press de banca", sessions: 3, sets: 9 },
        { exercise_id: "ex-row", exercise_name: "Remo", sessions: 2, sets: 6 },
      ],
      stale: [
        { exercise_id: "ex-old", exercise_name: "Sentadilla", last_done: "2026-11-01", days_since: 48 },
      ],
    },
    progression: [
      {
        exercise_id: "ex-bench",
        exercise_name: "Press de banca",
        last_done: "2026-12-19",
        last_session_id: "s1",
        total_sessions: 3,
        total_sets: 9,
        best_set: { weight: 32.5, reps: 8, duration_seconds: null },
        trend: "up",
        trend_metric: "weight",
        latest_session: {
          session_id: "s1",
          date: "2026-12-19",
          best_set: { weight: 32.5, reps: 8, duration_seconds: null },
          total_sets: 3,
        },
        previous_session: {
          session_id: "s0",
          date: "2026-12-12",
          best_set: { weight: 30, reps: 8, duration_seconds: null },
          total_sets: 3,
        },
        weight_delta: 2.5,
        reps_delta: 0,
        duration_delta: null,
      },
      {
        exercise_id: "ex-row",
        exercise_name: "Remo",
        last_done: "2026-12-18",
        last_session_id: "s2",
        total_sessions: 2,
        total_sets: 6,
        best_set: { weight: null, reps: 12, duration_seconds: null },
        trend: "flat",
        trend_metric: "reps",
        latest_session: {
          session_id: "s2",
          date: "2026-12-18",
          best_set: { weight: null, reps: 12, duration_seconds: null },
          total_sets: 3,
        },
        previous_session: {
          session_id: "s-old",
          date: "2026-12-11",
          best_set: { weight: null, reps: 12, duration_seconds: null },
          total_sets: 3,
        },
      },
    ],
    effort: {
      avg_rpe_7d: 7,
      avg_rpe_30d: 7.2,
      avg_rpe_range: 7.2,
      avg_rpe_last_3: 7,
      rpe_trend: "up",
      avg_energy_7d: 3.5,
      avg_energy_30d: 3.8,
      avg_energy_range: 3.8,
      avg_energy_last_3: 4,
      energy_trend: "flat",
      discomforts: [
        { session_id: "s1", date: "2026-12-18", discomfort: "Molestia leve en rodilla" },
      ],
      discomfort_count: 1,
      duration: {
        sessions_compared: 4,
        planned_minutes_total: 80,
        actual_minutes_total: 72.5,
        avg_planned_minutes: 20,
        avg_actual_minutes: 18.1,
        actual_vs_planned_percent: 90.6,
        quick_complete_sessions_range: 1,
      },
    },
    balance: {
      window_days: days,
      by_muscle_group: {
        chest: { sets: 9, percent: 60 },
        lats: { sets: 6, percent: 40 },
      },
      by_force: {
        push: { sets: 8, percent: 50 },
        pull: { sets: 5, percent: 31.3 },
        static: { sets: 3, percent: 18.7 },
        unknown: { sets: 0, percent: 0 },
      },
    },
    hints: ["Pecho sin trabajar hace 5 días", "RPE promedio ≥8 en las últimas 3 sesiones"],
    last_done_by_exercise: [],
  };
}

function emptyStats(): ExerciseStatsWire {
  return {
    today: "2026-12-19",
    range: { days: 30, from: "2026-11-20", to: "2026-12-19" },
    adherence: {
      week_percent: 0,
      week_planned: 0,
      week_completed: 0,
      week_skipped: 0,
      current_streak_days: 0,
      best_streak_days: 0,
      minutes_this_week: 0,
      days_7: { planned: 0, completed: 0, skipped: 0, percent: 0 },
      days_30: { planned: 0, completed: 0, skipped: 0, percent: 0 },
    },
    volume: {
      sessions_this_week: 0,
      minutes_this_week: 0,
      weekly: [],
      muscle_volume_7d: {},
      muscle_volume_30d: {},
      muscle_volume_range: {},
    },
    variety: {
      distinct_exercises_14d: 0,
      distinct_exercises_30d: 0,
      top_repeated: [],
      stale: [],
    },
    progression: [],
    effort: {
      avg_rpe_7d: null,
      avg_rpe_30d: null,
      avg_rpe_range: null,
      avg_rpe_last_3: null,
      rpe_trend: "insufficient_data",
      avg_energy_7d: null,
      avg_energy_30d: null,
      avg_energy_range: null,
      avg_energy_last_3: null,
      energy_trend: "insufficient_data",
      discomforts: [],
      discomfort_count: 0,
      duration: {
        sessions_compared: 0,
        planned_minutes_total: 0,
        actual_minutes_total: 0,
        actual_vs_planned_percent: null,
        quick_complete_sessions_range: 0,
      },
    },
    balance: {
      window_days: 30,
      by_muscle_group: {},
      by_force: { push: { sets: 0, percent: 0 }, pull: { sets: 0, percent: 0 }, static: { sets: 0, percent: 0 } },
    },
    hints: [],
  };
}

const sessions: ExerciseSessionWire[] = [
  {
    id: "s0",
    workout_id: "w0",
    started_at: "2026-12-10T15:00:00Z",
    ended_at: "2026-12-10T15:20:00Z",
    rpe: 6,
    energy: 4,
  },
  {
    id: "s1",
    workout_id: "w1",
    started_at: "2026-12-19T15:00:00Z",
    ended_at: "2026-12-19T15:25:00Z",
    rpe: 8,
    energy: 3,
  },
];

let currentRange = "30d";
let failStats = false;
let statsGate: Promise<void> | null = null;
const statsRequests: string[] = [];
const sessionRequests: string[] = [];
const historyRequests: string[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/stats", async ({ request }) => {
    const url = new URL(request.url);
    const range = url.searchParams.get("range") ?? "30d";
    statsRequests.push(range);
    if (statsGate) await statsGate;
    if (failStats) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(
      currentRange === "empty" ? emptyStats() : makeStats(range),
    );
  }),
  http.get("http://test.local/api/exercise/sessions", ({ request }) => {
    const url = new URL(request.url);
    sessionRequests.push(url.search);
    return HttpResponse.json(currentRange === "empty" ? [] : sessions);
  }),
  http.get(
    "http://test.local/api/exercise/history/by-exercise/:exerciseId",
    ({ params }) => {
      const id = params.exerciseId as string;
      historyRequests.push(id);
      if (id === "ex-row") {
        return HttpResponse.json({
          exercise_id: id,
          exercise_name: "Remo",
          count: 2,
          total_sets: 6,
          sessions: [
            {
              session_id: "s-old",
              date: "2026-12-11",
              sets: [],
              best_set: { reps: 12, weight: null, duration_seconds: null },
            },
            {
              session_id: "s2",
              date: "2026-12-18",
              sets: [],
              best_set: { reps: 12, weight: null, duration_seconds: null },
            },
          ],
        });
      }
      return HttpResponse.json({
        exercise_id: id,
        exercise_name: "Press de banca",
        count: 3,
        total_sets: 9,
        sessions: [
          {
            session_id: "s-old",
            date: "2026-12-05",
            sets: [],
            best_set: { weight: 25, reps: 8, duration_seconds: null },
          },
          {
            session_id: "s0",
            date: "2026-12-12",
            sets: [],
            best_set: { weight: 30, reps: 8, duration_seconds: null },
          },
          {
            session_id: "s1",
            date: "2026-12-19",
            sets: [],
            best_set: { weight: 32.5, reps: 8, duration_seconds: null },
          },
        ],
      });
    },
  ),
);

beforeAll(() => server.listen());
beforeEach(() => {
  currentRange = "30d";
  failStats = false;
  statsGate = null;
  statsRequests.length = 0;
  sessionRequests.length = 0;
  historyRequests.length = 0;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <ProgressScreen />
    </SWRConfig>,
  );
}

describe("ProgressScreen metrics and charts", () => {
  it("renders KPIs, charts with data, effort summaries and hints from GET /exercise/stats", async () => {
    renderScreen();
    expect(await screen.findByRole("heading", { level: 1, name: "Progreso" })).toBeInTheDocument();
    await screen.findByText("Pecho sin trabajar hace 5 días");

    expect(statsRequests).toEqual(["30d"]);
    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Progreso" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const rangeGroup = screen.getByRole("group", { name: "Rango de tiempo" });
    expect(within(rangeGroup).getByRole("radio", { name: "30 días" })).toBeChecked();

    const kpis = screen.getByRole("region", { name: "Indicadores de progreso" });
    const kpi = (label: string): HTMLElement => {
      const node = within(kpis).getByText(label).closest("article");
      if (!node) throw new Error(`KPI ${label} not found`);
      return node;
    };
    expect(kpi("Racha actual")).toHaveTextContent("4días");
    expect(kpi("Mejor racha")).toHaveTextContent("9días");
    expect(kpi("Sesiones esta semana")).toHaveTextContent("2sesiones");
    expect(kpi("Minutos esta semana")).toHaveTextContent("45min");
    expect(kpi("Adherencia 7 días")).toHaveTextContent("75%3 de 4");
    expect(kpi("Adherencia 30 días")).toHaveTextContent("75%9 de 12");
    expect(kpi("Ejercicios distintos")).toHaveTextContent("4");
    expect(within(kpis).getByText("6 en 30 días")).toBeInTheDocument();

    const minutesChart = screen.getByRole("img", {
      name: /Gráfica de minutos por semana: .*40 min.*55,5 min/,
    });
    expect(minutesChart).toBeInTheDocument();

    expect(
      screen.getByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 9 series; Dorsales: 4 series; Hombros: 3 series/,
      }),
    ).toBeInTheDocument();

    await waitFor(() => expect(historyRequests).toContain("ex-bench"));
    expect(
      await screen.findByRole("img", {
        name: /Gráfica de progresión de Press de banca: .*32,5 kg/,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Última: 32,5 kg")).toBeInTheDocument();
    expect(screen.getByText("Anterior: 30 kg")).toBeInTheDocument();
    expect(screen.getByText("Subió")).toBeInTheDocument();

    expect(sessionRequests[sessionRequests.length - 1]).toBe(
      "?from=2026-11-20&to=2026-12-19",
    );
    expect(
      await screen.findByRole("img", {
        name: /Gráfica de RPE y energía por sesión: .*RPE 6, Energía 4.*RPE 8, Energía 3/i,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Tendencia al alza")).toBeInTheDocument();
    expect(screen.getByText("Tendencia estable")).toBeInTheDocument();
    expect(screen.getByText("Molestia leve en rodilla")).toBeInTheDocument();
    expect(screen.getByText("4 sesiones comparadas")).toBeInTheDocument();
    expect(screen.getByText("90,6% de lo planeado")).toBeInTheDocument();
    expect(screen.getByText("1 sesión rápida en el rango")).toBeInTheDocument();

    expect(
      screen.getByRole("img", {
        name: /Gráfica de balance por grupo muscular: Pecho: 9 series \(60%\); Dorsales: 6 series \(40%\)/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("img", {
        name: /Gráfica de balance por patrón: Empuje: 8 series \(50%\); Tracción: 5 series \(31,3%\); Isométrico: 3 series \(18,7%\)/,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("RPE promedio ≥8 en las últimas 3 sesiones")).toBeInTheDocument();
    expect(screen.getAllByText("Press de banca").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Sentadilla")).toBeInTheDocument();
  });

  it("changes stats range, refetches history/sessions and shows the selected range in the window label", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");

    const rangeGroup = screen.getByRole("group", { name: "Rango de tiempo" });
    fireEvent.click(within(rangeGroup).getByRole("radio", { name: "14 días" }));
    await waitFor(() => expect(statsRequests).toContain("14d"));
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: "Rango (14 días)" }),
      ).toBeInTheDocument(),
    );
    expect(within(rangeGroup).getByRole("radio", { name: "14 días" })).toBeChecked();
    expect(sessionRequests[sessionRequests.length - 1]).toBe(
      "?from=2026-11-20&to=2026-12-19",
    );
  });

  it("switches the muscle volume window between 7/30/range buckets", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");

    const windowGroup = screen.getByRole("group", { name: "Ventana de volumen muscular" });
    fireEvent.click(within(windowGroup).getByRole("radio", { name: "7 días" }));
    expect(
      screen.getByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 4 series; Tríceps: 2 series/,
      }),
    ).toBeInTheDocument();

    fireEvent.click(within(windowGroup).getByRole("radio", { name: "30 días" }));
    expect(
      screen.getByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 7 series; Dorsales: 3 series/,
      }),
    ).toBeInTheDocument();

    fireEvent.click(within(windowGroup).getByRole("radio", { name: "Rango (30 días)" }));
    expect(
      screen.getByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 9 series/,
      }),
    ).toBeInTheDocument();
  });

  it("selects another exercise for progression", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    await waitFor(() => expect(historyRequests).toContain("ex-bench"));

    fireEvent.change(screen.getByLabelText("Ejercicio"), {
      target: { value: "id:ex-row" },
    });
    await waitFor(() => expect(historyRequests).toContain("ex-row"));
    expect(
      await screen.findByRole("img", {
        name: /Gráfica de progresión de Remo: .*12 reps/,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Se mantuvo")).toBeInTheDocument();
  });

  it("handles an empty stats payload honestly without inventing figures", async () => {
    currentRange = "empty";
    renderScreen();
    expect(await screen.findByText("Sin señales por ahora")).toBeInTheDocument();

    const kpis = screen.getByRole("region", { name: "Indicadores de progreso" });
    expect(within(kpis).getByText("Racha actual")).toBeInTheDocument();
    expect(within(kpis).getAllByText("—").length).toBeGreaterThanOrEqual(2);
    expect(within(kpis).getAllByText("Sin rutinas planificadas")).toHaveLength(2);
    expect(within(kpis).getByText("0 en 30 días")).toBeInTheDocument();
    expect(
      screen.getAllByText("Sin minutos registrados en este rango").length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Sin series por músculo en esta ventana").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Sin progresión registrada")).toBeInTheDocument();
    expect(screen.getByText("Sin datos de RPE o energía en este rango")).toBeInTheDocument();
    expect(screen.getByText("Sin series con músculo primario en este rango")).toBeInTheDocument();
    expect(screen.getByText("Sin datos de patrón de movimiento en este rango")).toBeInTheDocument();
    expect(screen.getByText("Sin molestias reportadas en el rango")).toBeInTheDocument();
    expect(screen.getByText("Sin duraciones comparables")).toBeInTheDocument();
  });

  it("renders loading and error states with retry", async () => {
    let release!: () => void;
    statsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando tus métricas de progreso" }),
    ).toBeInTheDocument();
    release();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    first.unmount();

    failStats = true;
    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudieron cargar tus métricas",
    );
    failStats = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Pecho sin trabajar hace 5 días")).toBeInTheDocument();
  });
});
