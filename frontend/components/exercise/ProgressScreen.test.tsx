import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  BodyMeasurementPoint,
  BodySummary,
  ExerciseSessionWire,
  ExerciseStatsWire,
  MeasurementWire,
} from "@/lib/api/exercise";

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


function makeBody(overrides: Partial<BodySummary> = {}): BodySummary {
  return {
    today: "2026-12-19",
    height_cm: 180,
    height: 180,
    age: 36,
    current_weight: 70.5,
    bmi: 22.6,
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
      change_7d: -0.5,
      change_30d: -1.5,
      change_90d: null,
      weekly_rate_kg: -0.3,
      moving_average_7d: [
        { date: "2026-12-10", weight: 72 },
        { date: "2026-12-15", weight: 71.5 },
        { date: "2026-12-19", weight: 70.8 },
      ],
      target_weight: 68,
      distance_to_target: -2.5,
      latest_date: "2026-12-19",
      days_since_last: 0,
    },
    missing_fields: [],
    hints: ["Llevas 3 días con adherencia alta: mantené una progresión conservadora."],
    profile_complete: true,
    range: { days: 30, from: "2026-11-20", to: "2026-12-19" },
    measurements: [
      {
        date: "2026-12-10",
        weight: 72,
        body_fat: 24,
        waist: 84,
        notes: "Inicio",
        source: "manual",
      },
      {
        date: "2026-12-15",
        weight: 71,
        body_fat: 23.5,
        waist: 83,
        notes: null,
        source: "agent",
      },
      {
        date: "2026-12-19",
        weight: 70.5,
        body_fat: 23,
        waist: 82,
        notes: "En ayunas",
        source: "manual",
      },
    ],
    ...overrides,
  };
}

function makeMeasurementWire(
  date: string,
  body: Record<string, unknown>,
  fallback?: BodyMeasurementPoint,
): MeasurementWire {
  const weight = Number(body.weight_kg ?? fallback?.weight ?? 70);
  const bodyFat =
    body.body_fat_pct === undefined
      ? fallback?.body_fat ?? null
      : body.body_fat_pct === null
        ? null
        : Number(body.body_fat_pct);
  const waist =
    body.waist_cm === undefined
      ? fallback?.waist ?? null
      : body.waist_cm === null
        ? null
        : Number(body.waist_cm);
  const notes =
    body.notes === undefined
      ? fallback?.notes ?? null
      : body.notes === null
        ? null
        : String(body.notes).trim() || null;
  return {
    date,
    weight_kg: weight,
    body_fat_pct: bodyFat,
    waist_cm: waist,
    notes,
    source: String(body.source ?? fallback?.source ?? "manual"),
  };
}

let currentRange = "30d";
let failStats = false;
let statsGate: Promise<void> | null = null;
let bodyState: BodySummary = makeBody();
let bodyGate: Promise<void> | null = null;
let failBody = false;
let deleteError: { code: string; message: string } | null = null;
const statsRequests: string[] = [];
const sessionRequests: string[] = [];
const historyRequests: string[] = [];
const bodyRequests: string[] = [];
const bodyPutBodies: Record<string, unknown>[] = [];
const bodyPatchCalls: Array<{ date: string; body: Record<string, unknown> }> = [];
const bodyDeletes: string[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/body", async ({ request }) => {
    const url = new URL(request.url);
    bodyRequests.push(url.searchParams.get("range") ?? "90d");
    if (bodyGate) await bodyGate;
    if (failBody) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(bodyState);
  }),
  http.put("http://test.local/api/exercise/measurements", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    bodyPutBodies.push(body);
    const date = String(body.date ?? "2026-12-19");
    const point: BodyMeasurementPoint = {
      date,
      weight: Number(body.weight_kg),
      body_fat: body.body_fat_pct != null ? Number(body.body_fat_pct) : null,
      waist: body.waist_cm != null ? Number(body.waist_cm) : null,
      notes: (body.notes as string | null) ?? null,
      source: String(body.source ?? "manual"),
    };
    bodyState = {
      ...bodyState,
      current_weight: point.weight,
      measurements: [
        ...bodyState.measurements.filter((entry) => entry.date !== date),
        point,
      ].sort((a, b) => a.date.localeCompare(b.date)),
    };
    return HttpResponse.json({
      date,
      weight_kg: point.weight,
      body_fat_pct: point.body_fat,
      waist_cm: point.waist,
      notes: point.notes,
      source: point.source,
    });
  }),
  http.patch(
    "http://test.local/api/exercise/measurements/:date",
    async ({ params, request }) => {
      const date = params.date as string;
      const body = (await request.json()) as Record<string, unknown>;
      bodyPatchCalls.push({ date, body });
      const existing = bodyState.measurements.find((entry) => entry.date === date);
      if (!existing) {
        return HttpResponse.json(
          { code: "NOT_FOUND", message: "Medición no encontrada" },
          { status: 404 },
        );
      }
      const updated = makeMeasurementWire(date, body, existing);
      const point: BodyMeasurementPoint = {
        date,
        weight: updated.weight_kg,
        body_fat: updated.body_fat_pct,
        waist: updated.waist_cm,
        notes: updated.notes,
        source: updated.source,
      };
      bodyState = {
        ...bodyState,
        current_weight:
          bodyState.measurements[bodyState.measurements.length - 1]?.date === date
            ? point.weight
            : bodyState.current_weight,
        measurements: bodyState.measurements.map((entry) =>
          entry.date === date ? point : entry,
        ),
      };
      return HttpResponse.json(updated);
    },
  ),
  http.delete(
    "http://test.local/api/exercise/measurements/:date",
    ({ params }) => {
      const date = params.date as string;
      if (deleteError) {
        return HttpResponse.json(deleteError, { status: 422 });
      }
      bodyDeletes.push(date);
      bodyState = {
        ...bodyState,
        measurements: bodyState.measurements.filter((entry) => entry.date !== date),
      };
      return new HttpResponse(null, { status: 204 });
    },
  ),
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
  bodyState = makeBody();
  bodyGate = null;
  failBody = false;
  deleteError = null;
  statsRequests.length = 0;
  sessionRequests.length = 0;
  historyRequests.length = 0;
  bodyRequests.length = 0;
  bodyPutBodies.length = 0;
  bodyPatchCalls.length = 0;
  bodyDeletes.length = 0;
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

    const minutesChart = await screen.findByRole("img", {
      name: /Gráfica de minutos por semana: .*40 min.*55,5 min/,
    });
    expect(minutesChart).toBeInTheDocument();

    expect(
      await screen.findByRole("img", {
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
      await screen.findByRole("img", {
        name: /Gráfica de balance por grupo muscular: Pecho: 9 series \(60%\); Dorsales: 6 series \(40%\)/,
      }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("img", {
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
      await screen.findByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 4 series; Tríceps: 2 series/,
      }),
    ).toBeInTheDocument();

    fireEvent.click(within(windowGroup).getByRole("radio", { name: "30 días" }));
    expect(
      await screen.findByRole("img", {
        name: /Gráfica de volumen por músculo: Pecho: 7 series; Dorsales: 3 series/,
      }),
    ).toBeInTheDocument();

    fireEvent.click(within(windowGroup).getByRole("radio", { name: "Rango (30 días)" }));
    expect(
      await screen.findByRole("img", {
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
    expect((await screen.findAllByText("Sin series por músculo en esta ventana")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Sin progresión registrada")).toBeInTheDocument();
    expect(await screen.findByText("Sin datos de RPE o energía en este rango")).toBeInTheDocument();
    expect(await screen.findByText("Sin series con músculo primario en este rango")).toBeInTheDocument();
    expect(await screen.findByText("Sin datos de patrón de movimiento en este rango")).toBeInTheDocument();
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

describe("ProgressScreen body data section (T13/S1)", () => {
  function bodyKpi(label: string): HTMLElement {
    const region = screen.getByRole("region", { name: "Indicadores corporales" });
    const node = within(region).getByText(label).closest("article");
    if (!node) throw new Error(`Body KPI ${label} not found`);
    return node;
  }

  it("renders body KPIs, estimates, 30-day change, chart series/target, history and hints", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    await waitFor(() => expect(bodyRequests).toContain("30d"));

    expect(screen.getByRole("region", { name: "Datos corporales" })).toBeInTheDocument();
    expect(screen.getByText("El IMC no distingue músculo de grasa y las calorías son estimaciones")).toBeInTheDocument();

    expect(bodyKpi("Peso")).toHaveTextContent(/70,5\s*kg/);
    expect(bodyKpi("Peso")).toHaveTextContent("Cambio 30 días: -1,5 kg");
    expect(bodyKpi("IMC")).toHaveTextContent("22,6");
    expect(bodyKpi("IMC")).toHaveTextContent("Normal");
    expect(bodyKpi("TMB")).toHaveTextContent(/1\.650\s*kcal\/día/);
    expect(bodyKpi("TMB")).toHaveTextContent("estimación");
    expect(bodyKpi("Gasto total")).toHaveTextContent(/2\.558\s*kcal\/día/);
    expect(bodyKpi("Gasto total")).toHaveTextContent("estimación");

    const chart = await screen.findByRole("img", {
      name: /Gráfica de peso: .*19 de dic: 70,5 kg \(promedio 7 días: 70,8 kg\).*peso objetivo: 68 kg/,
    });
    expect(chart).toBeInTheDocument();
    const legend = screen.getByRole("list", { name: "Series de la gráfica de peso" });
    expect(within(legend).getByText("Peso")).toBeInTheDocument();
    expect(within(legend).getByText("Promedio móvil 7 días")).toBeInTheDocument();
    expect(within(legend).getByText("Peso objetivo")).toBeInTheDocument();

    const table = screen.getByRole("table", {
      name: "Mediciones corporales registradas en el rango elegido",
    });
    const row = within(table).getByRole("row", { name: /19 de diciembre/ });
    expect(within(row).getByText("70,5 kg")).toBeInTheDocument();
    expect(within(row).getByText("23 %")).toBeInTheDocument();
    expect(within(row).getByText("82 cm")).toBeInTheDocument();
    expect(within(row).getByText("En ayunas")).toBeInTheDocument();
    expect(within(row).getByText("Manual")).toBeInTheDocument();
    const agentRow = within(table).getByRole("row", { name: /15 de diciembre/ });
    expect(within(agentRow).getByText("Agente")).toBeInTheDocument();

    const hints = screen.getByRole("list", { name: "Señales corporales" });
    expect(
      within(hints).getByText(
        "Llevas 3 días con adherencia alta: mantené una progresión conservadora.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the manual BMR label and the exact missing-fields card for incomplete body data", async () => {
    const base = makeBody();
    bodyState = makeBody({
      bmr_kcal: 1500,
      bmr_source: "manual",
      bmr_label: "manual",
      tdee_kcal: 2325,
      tdee_label: "estimación",
      profile_complete: false,
      missing_fields: [
        "height_cm",
        "birth_date",
        "weight_kg",
        "sex_for_formula",
        "activity_level",
      ],
      trend: { ...base.trend, change_30d: null },
    });
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");

    expect(bodyKpi("TMB")).toHaveTextContent(/1\.500\s*kcal\/día/);
    expect(bodyKpi("TMB")).toHaveTextContent("manual");
    expect(bodyKpi("Gasto total")).toHaveTextContent(/2\.325\s*kcal\/día/);
    expect(bodyKpi("Gasto total")).toHaveTextContent("estimación");
    expect(bodyKpi("Peso")).toHaveTextContent("Cambio 30 días: —");

    expect(screen.getByText("Faltan datos corporales")).toBeInTheDocument();
    expect(
      screen.getByText("Para calcular IMC, TMB y gasto total faltan estos datos:"),
    ).toBeInTheDocument();
    const missing = screen.getByRole("list", { name: "Datos faltantes" });
    for (const label of [
      "Altura (cm)",
      "Fecha de nacimiento",
      "Peso actual",
      "Sexo para la fórmula",
      "Nivel de actividad",
    ]) {
      expect(within(missing).getByText(label)).toBeInTheDocument();
    }
  });

  it("renders the empty body state honestly with dashes and empty chart/history", async () => {
    bodyState = makeBody({
      height_cm: null,
      height: null,
      age: null,
      current_weight: null,
      bmi: null,
      bmi_category: null,
      bmi_note: null,
      bmr_kcal: null,
      bmr_source: null,
      bmr_label: null,
      tdee_kcal: null,
      tdee_label: null,
      activity_factor: null,
      target_weight: null,
      distance_to_target: null,
      trend: {
        change_7d: null,
        change_30d: null,
        change_90d: null,
        weekly_rate_kg: null,
        moving_average_7d: [],
        target_weight: null,
        distance_to_target: null,
        latest_date: null,
        days_since_last: null,
      },
      missing_fields: [
        "height_cm",
        "birth_date",
        "weight_kg",
        "sex_for_formula",
        "activity_level",
      ],
      hints: [],
      profile_complete: false,
      measurements: [],
    });
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");

    for (const label of ["Peso", "IMC", "TMB", "Gasto total"]) {
      expect(bodyKpi(label)).toHaveTextContent("—");
    }
    expect(bodyKpi("Peso")).toHaveTextContent("Cambio 30 días: —");
    expect(await screen.findByText("Sin mediciones registradas")).toBeInTheDocument();
    expect(await screen.findByText("Sin mediciones de peso")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Señales corporales" })).toBeNull();
    expect(
      screen.getByText("El IMC no distingue músculo de grasa y las calorías son estimaciones"),
    ).toBeInTheDocument();
  });

  it("edits a measurement via PATCH and revalidates the exercise body", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    const row = await screen.findByRole("row", { name: /19 de diciembre/ });
    fireEvent.click(within(row).getByRole("button", { name: /Editar medición/ }));

    const dialog = screen.getByRole("dialog", { name: "Editar medición" });
    expect(within(dialog).getByLabelText("Fecha")).toHaveValue("2026-12-19");
    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "69.5" },
    });
    fireEvent.change(within(dialog).getByLabelText("Grasa corporal (%)"), {
      target: { value: "" },
    });
    fireEvent.change(within(dialog).getByLabelText("Notas"), {
      target: { value: "" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar cambios" }));

    await waitFor(() => expect(bodyPatchCalls).toHaveLength(1));
    expect(bodyPatchCalls[0]).toEqual({
      date: "2026-12-19",
      body: {
        weight_kg: 69.5,
        body_fat_pct: null,
        waist_cm: 82,
        notes: null,
      },
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Medición actualizada.",
    );
    await waitFor(() => expect(bodyRequests.length).toBeGreaterThanOrEqual(2));
    const updatedRow = await screen.findByRole("row", { name: /19 de diciembre/ });
    expect(within(updatedRow).getByText("69,5 kg")).toBeInTheDocument();
    expect(within(updatedRow).getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });

  it("confirms deletion before DELETE and removes the measurement", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    const row = await screen.findByRole("row", { name: /19 de diciembre/ });
    fireEvent.click(within(row).getByRole("button", { name: /Eliminar medición/ }));
    expect(bodyDeletes).toHaveLength(0);

    const confirm = screen.getByRole("group", {
      name: /Confirmar eliminación de la medición/,
    });
    expect(confirm).toHaveTextContent("¿Eliminar la medición del");
    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));

    await waitFor(() => expect(bodyDeletes).toEqual(["2026-12-19"]));
    expect(await screen.findByRole("status")).toHaveTextContent("Medición eliminada.");
    await waitFor(() =>
      expect(screen.queryByRole("row", { name: /19 de diciembre/ })).toBeNull(),
    );
  });

  it("keeps the measurement and shows an error when DELETE fails", async () => {
    deleteError = {
      code: "VALIDATION_ERROR",
      message: "No se puede eliminar esta medición.",
    };
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    const row = await screen.findByRole("row", { name: /19 de diciembre/ });
    fireEvent.click(within(row).getByRole("button", { name: /Eliminar medición/ }));
    const confirm = screen.getByRole("group", {
      name: /Confirmar eliminación de la medición/,
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Sí, eliminar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se puede eliminar esta medición.",
    );
    expect(bodyDeletes).toHaveLength(0);
    expect(screen.getByRole("row", { name: /19 de diciembre/ })).toBeInTheDocument();
  });

  it("opens the shared weight modal from Progreso, PUTs a measurement and revalidates body", async () => {
    renderScreen();
    await screen.findByText("Pecho sin trabajar hace 5 días");
    fireEvent.click(screen.getByRole("button", { name: "Registrar peso" }));
    const dialog = screen.getByRole("dialog", { name: "Registrar peso" });
    fireEvent.change(within(dialog).getByLabelText("Peso (kg)"), {
      target: { value: "69.8" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar peso" }));

    await waitFor(() => expect(bodyPutBodies).toHaveLength(1));
    expect(bodyPutBodies[0]).toMatchObject({ weight_kg: 69.8, source: "manual" });
    expect(String(bodyPutBodies[0].date)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await screen.findByRole("status")).toHaveTextContent("Peso registrado.");
    await waitFor(() => expect(bodyRequests.length).toBeGreaterThanOrEqual(2));
  });

  it("renders a body load error with retry while keeping progress metrics visible", async () => {
    failBody = true;
    renderScreen();
    expect(await screen.findByText("Pecho sin trabajar hace 5 días")).toBeInTheDocument();
    expect(
      await screen.findByText("No se pudieron cargar tus datos corporales"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Registrar peso" })).toBeInTheDocument();

    failBody = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    await waitFor(() => expect(bodyRequests.length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText("Evolución del peso")).toBeInTheDocument();
    expect(screen.getByText("Normal")).toBeInTheDocument();
    expect(await screen.findByRole("img", { name: /Gráfica de peso:/ })).toBeInTheDocument();
  });
});
