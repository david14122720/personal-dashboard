import { fireEvent, render, screen, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ExerciseWorkoutWire } from "@/lib/api/exercise";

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

function workout(
  overrides: Partial<ExerciseWorkoutWire> & { id: string; date: string; title: string },
): ExerciseWorkoutWire {
  return {
    focus: "Fuerza",
    planned_minutes: 20,
    estimated_minutes: 20,
    equipment: [],
    status: "planned",
    source: "agent",
    items: [],
    ...overrides,
  };
}

function makeWorkouts(): ExerciseWorkoutWire[] {
  return [
    workout({
      id: "w-past-done",
      date: "2026-12-07",
      title: "Empuje ligero y core",
      focus: "Empuje y core",
      planned_minutes: 15,
      estimated_minutes: 15,
      equipment: ["bands"],
      status: "done",
      source: "agent",
    }),
    workout({
      id: "w-past-skipped",
      date: "2026-12-08",
      title: "Cardio suave",
      focus: "Cardio",
      planned_minutes: 20,
      estimated_minutes: 20,
      equipment: ["dumbbell"],
      status: "skipped",
      source: "manual",
    }),
    workout({
      id: "w-past-planned",
      date: "2026-12-09",
      title: "Movilidad pendiente",
      focus: "Movilidad",
      planned_minutes: 10,
      estimated_minutes: 10,
      equipment: [],
      status: "planned",
      source: "agent",
    }),
    workout({
      id: "w-today",
      date: "2026-12-19",
      title: "Fuerza de cuerpo completo en casa",
      focus: "Fuerza y core",
      planned_minutes: 20,
      estimated_minutes: 20,
      equipment: ["dumbbell", "bands"],
      status: "in_progress",
      source: "agent",
    }),
    workout({
      id: "w-tomorrow",
      date: "2026-12-20",
      title: "Movilidad de cadera y espalda",
      focus: "Movilidad y recuperación",
      planned_minutes: 15,
      estimated_minutes: 15,
      equipment: ["exercise ball"],
      status: "planned",
      source: "manual",
    }),
  ];
}

let workoutsFixture: ExerciseWorkoutWire[] = makeWorkouts();
let failRequests = false;
let requestGate: Promise<void> | null = null;
const requests: string[] = [];

const server = setupServer(
  http.get("http://test.local/api/exercise/workouts", async ({ request }) => {
    const url = new URL(request.url);
    requests.push(url.search);
    if (requestGate) await requestGate;
    if (failRequests) {
      return HttpResponse.json({ code: "INTERNAL_ERROR", message: "boom" }, { status: 500 });
    }
    return HttpResponse.json(workoutsFixture);
  }),
);

beforeAll(() => server.listen());
beforeEach(() => {
  workoutsFixture = makeWorkouts();
  failRequests = false;
  requestGate = null;
  requests.length = 0;
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => server.close());

function renderScreen() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <WeekScreen />
    </SWRConfig>,
  );
}

describe("WeekScreen", () => {
  it("renders próximos días and semana pasada from GET /exercise/workouts", async () => {
    renderScreen();
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();

    // Bogotá calendar bounds: previous Monday through today + 7 days.
    expect(requests).toEqual(["?from=2026-12-07&to=2026-12-26"]);

    expect(screen.getByRole("heading", { level: 1, name: "Semana" })).toBeInTheDocument();
    const subnav = screen.getByRole("navigation", { name: "Secciones de Ejercicio" });
    expect(within(subnav).getByRole("link", { name: "Semana" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(subnav).getByRole("link", { name: "Hoy" })).not.toHaveAttribute("aria-current");

    const headerLinks = screen.getAllByRole("link");
    expect(headerLinks.find((link) => link.textContent?.trim() === "Ver hoy")).toHaveAttribute(
      "href",
      "/dashboard/ejercicio/",
    );
    expect(
      headerLinks.find((link) => link.textContent?.trim() === "Ir a Biblioteca"),
    ).toHaveAttribute("href", "/dashboard/ejercicio/biblioteca/");

    const upcoming = screen.getByRole("region", { name: "Próximos días" });
    const todayCard = within(upcoming).getByRole("article", {
      name: "Fuerza de cuerpo completo en casa",
    });
    expect(within(todayCard).getByText("Sábado 19 de diciembre")).toBeInTheDocument();
    expect(within(todayCard).getByText("Hoy")).toBeInTheDocument();
    expect(within(todayCard).getByText("En curso")).toBeInTheDocument();
    expect(within(todayCard).getByText("Coach")).toBeInTheDocument();
    expect(within(todayCard).getByText("Fuerza y core")).toBeInTheDocument();
    expect(within(todayCard).getByText("Plan 20 min")).toBeInTheDocument();
    expect(within(todayCard).getByText("Estimado 20 min")).toBeInTheDocument();
    expect(within(todayCard).getByText("Mancuernas")).toBeInTheDocument();
    expect(within(todayCard).getByText("Bandas elásticas")).toBeInTheDocument();
    expect(
      within(todayCard).getByRole("link", { name: "Ver Fuerza de cuerpo completo en casa en Hoy" }),
    ).toHaveAttribute("href", "/dashboard/ejercicio/");

    const tomorrowCard = within(upcoming).getByRole("article", {
      name: "Movilidad de cadera y espalda",
    });
    expect(within(tomorrowCard).getByText("Domingo 20 de diciembre")).toBeInTheDocument();
    expect(within(tomorrowCard).getByText("Planificada")).toBeInTheDocument();
    expect(within(tomorrowCard).getByText("Manual")).toBeInTheDocument();
    expect(within(tomorrowCard).getByText("Pelota de ejercicio")).toBeInTheDocument();
    expect(within(tomorrowCard).queryByText("Hoy")).toBeNull();

    const past = screen.getByRole("region", { name: "Semana pasada" });
    const doneCard = within(past).getByRole("article", { name: "Empuje ligero y core" });
    expect(within(doneCard).getByText("Completada")).toBeInTheDocument();
    expect(within(doneCard).getByText("Bandas elásticas")).toBeInTheDocument();
    const skippedCard = within(past).getByRole("article", { name: "Cardio suave" });
    expect(within(skippedCard).getByText("Omitida")).toBeInTheDocument();
    expect(within(skippedCard).getByText("Manual")).toBeInTheDocument();
    const plannedCard = within(past).getByRole("article", { name: "Movilidad pendiente" });
    expect(within(plannedCard).getByText("Planificada")).toBeInTheDocument();
    expect(within(plannedCard).getByText("Sin equipo")).toBeInTheDocument();
  });

  it("shows the loading skeleton until the week read resolves", async () => {
    let release!: () => void;
    requestGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderScreen();
    expect(
      screen.getByRole("status", { name: "Cargando tu semana" }),
    ).toBeInTheDocument();
    release();
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Cargando tu semana" })).toBeNull();
  });

  it("renders the error state with retry and recovers", async () => {
    failRequests = true;
    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo cargar la semana de ejercicio",
    );
    failRequests = false;
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("Fuerza de cuerpo completo en casa")).toBeInTheDocument();
    expect(requests.length).toBeGreaterThanOrEqual(2);
  });

  it("renders empty upcoming and past sections with library link", async () => {
    workoutsFixture = [];
    renderScreen();
    expect(await screen.findByText("Sin rutinas próximas")).toBeInTheDocument();
    expect(screen.getByText("Sin rutinas la semana pasada")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Crear rutina en la Biblioteca/ }),
    ).toHaveAttribute("href", "/dashboard/ejercicio/biblioteca/");
  });
});
