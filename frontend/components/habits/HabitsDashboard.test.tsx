import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HabitLogWire, HabitTodayWire, HabitWire } from "@/lib/api/productivity";
import HabitCreateModal from "./HabitCreateModal";
import HabitsDashboard from "./HabitsDashboard";
import TodayHabits from "@/components/dashboard/widgets/TodayHabits";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

/**
 * S6: the dashboard's default "today" must be the Bogota calendar day (the
 * same clock as `/habits/today` and `TodayHabits`), not the device clock.
 * The mocked Bogota day (Feb 2020) is far from the real run date, so a
 * device-clock default can never accidentally match the assertion.
 */
const { todayInBogota } = vi.hoisted(() => ({
  todayInBogota: vi.fn(() => "2020-02-15"),
}));

vi.mock("@/lib/finance/finance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/finance/finance")>();
  return { ...actual, todayInBogota };
});

function habit(overrides: Partial<HabitWire> = {}): HabitWire {
  return {
    id: "h1",
    name: "Ejercicio",
    direction: "build",
    frequency: "daily",
    days_of_week: [],
    start_date: "2020-02-01",
    end_date: null,
    category: null,
    short_label: null,
    color: null,
    icon: null,
    is_archived: false,
    ...overrides,
  };
}

function todayRow(overrides: Partial<HabitTodayWire> = {}): HabitTodayWire {
  return {
    habit_id: "h1",
    name: "Ejercicio",
    habit_frequency: "daily",
    days_of_week: [],
    current_streak: 0,
    today_status: "pending",
    ...overrides,
  };
}

let habitRows: HabitWire[] = [];
let habitLogs: HabitLogWire[] = [];
let habitToday: HabitTodayWire[] = [];
let mutations: Array<{ method: string; path: string }> = [];
let createAttempts = 0;
let failNextPost = false;
let failDayLogGets = 0;
let holdPost: { promise: Promise<void>; release: () => void } | null = null;

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as Response;
}

function emptyResponse(status: number): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => ({}) } as Response;
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "http://test.local");
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.pathname;

  if (path === "/api/habits" && method === "GET") return jsonResponse(habitRows);
  if (path === "/api/habits/today") return jsonResponse(habitToday);
  if (path === "/api/habits/logs" && method === "GET") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (from === "2020-02-15" && to === "2020-02-15" && failDayLogGets > 0) {
      failDayLogGets -= 1;
      return jsonResponse({ code: "INTERNAL_ERROR", message: "boom" }, 500);
    }
    return jsonResponse(
      habitLogs.filter(
        (log) => (!from || log.log_date >= from) && (!to || log.log_date <= to),
      ),
    );
  }
  if (path === "/api/habits" && method === "POST") {
    createAttempts += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return jsonResponse(
      {
        id: "h-new",
        direction: "build",
        frequency: "daily",
        days_of_week: [],
        start_date: "2020-02-15",
        end_date: null,
        category: null,
        short_label: null,
        color: null,
        icon: null,
        is_archived: false,
        ...body,
      },
      201,
    );
  }

  const logMatch = /^\/api\/habits\/([^/]+)\/logs(?:\/([^/]+))?$/.exec(path);
  if (logMatch) {
    const habitId = decodeURIComponent(logMatch[1]);
    const dateParam = logMatch[2] ? decodeURIComponent(logMatch[2]) : null;
    mutations.push({ method, path });
    if (method === "POST") {
      if (holdPost) await holdPost.promise;
      if (failNextPost) {
        failNextPost = false;
        return jsonResponse({ code: "INTERNAL_ERROR", message: "boom" }, 500);
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        log_date: string;
        status: string;
      };
      habitLogs = [
        ...habitLogs.filter(
          (log) => !(log.habit_id === habitId && log.log_date === body.log_date),
        ),
        { habit_id: habitId, log_date: body.log_date, status: body.status },
      ];
      return jsonResponse(
        { habit_id: habitId, log_date: body.log_date, status: body.status },
        201,
      );
    }
    if (method === "PATCH" && dateParam) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { status: string };
      habitLogs = [
        ...habitLogs.filter(
          (log) => !(log.habit_id === habitId && log.log_date === dateParam),
        ),
        { habit_id: habitId, log_date: dateParam, status: body.status },
      ];
      return jsonResponse({ habit_id: habitId, log_date: dateParam, status: body.status });
    }
    if (method === "DELETE" && dateParam) {
      habitLogs = habitLogs.filter(
        (log) => !(log.habit_id === habitId && log.log_date === dateParam),
      );
      return emptyResponse(204);
    }
  }

  return jsonResponse([]);
});

beforeEach(() => {
  habitRows = [];
  habitLogs = [];
  habitToday = [];
  mutations = [];
  createAttempts = 0;
  failNextPost = false;
  failDayLogGets = 0;
  holdPost = null;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWithSWR(ui: React.ReactNode) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      {ui}
    </SWRConfig>,
  );
}

function renderDashboard() {
  return renderWithSWR(<HabitsDashboard />);
}

describe("HabitsDashboard Bogota clock (S6)", () => {
  it("defaults today to todayInBogota, not the device clock", () => {
    renderDashboard();
    expect(todayInBogota).toHaveBeenCalled();
    // The visible month is anchored to the Bogota day: February 2020, 29 days.
    expect(screen.getByText("Febrero")).toBeInTheDocument();
    expect(screen.getByText("2020")).toBeInTheDocument();
    expect(screen.getByText("Ciclo Activo 29 Días")).toBeInTheDocument();
  });
});

describe("habits toggle consistency and guards (E2/E3)", () => {
  it("refreshes the mounted Hoy widget after a habit toggle without remounting it", async () => {
    habitRows = [habit()];
    habitToday = [todayRow()];

    renderWithSWR(
      <>
        <div data-testid="home-pane">
          <TodayHabits />
        </div>
        <div data-testid="habits-pane">
          <HabitsDashboard />
        </div>
      </>,
    );

    const home = await screen.findByRole("region", { name: "Hoy" });
    expect(await within(home).findByText("0 de 1 registrados")).toBeInTheDocument();

    const toggle = await screen.findByRole("button", {
      name: "Ejercicio, 15 de febrero: sin registrar",
    });
    fireEvent.click(toggle);

    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(await within(home).findByText("1 de 1 registrados")).toBeInTheDocument();
    expect(within(home).getByLabelText("Ejercicio, registrado hoy")).toBeChecked();
    // Same mounted widget node: the pane updated from the shared cache, not a remount.
    expect(within(screen.getByTestId("home-pane")).getByRole("region", { name: "Hoy" })).toBe(home);
    expect(
      screen.getByRole("button", { name: "Ejercicio, 15 de febrero: completado" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("ignores a rapid second toggle while the first request is in flight", async () => {
    habitRows = [habit()];
    habitToday = [todayRow()];
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    holdPost = { promise, release: () => release() };

    renderDashboard();

    const toggle = await screen.findByRole("button", {
      name: "Ejercicio, 15 de febrero: sin registrar",
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(
      screen.getByRole("button", { name: "Ejercicio, 15 de febrero: completado" }),
    ).toHaveAttribute("aria-pressed", "true");

    // Second click before the POST resolves: ignored, no DELETE/PATCH fires.
    fireEvent.click(toggle);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mutations).toHaveLength(1);

    await act(async () => {
      holdPost?.release();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Ejercicio, 15 de febrero: completado" }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    expect(mutations).toHaveLength(1);
    expect(mutations[0].method).toBe("POST");
  });

  it("rolls the optimistic cell back deterministically when the toggle fails", async () => {
    habitRows = [habit()];
    habitToday = [todayRow()];
    failNextPost = true;

    renderDashboard();

    const toggle = await screen.findByRole("button", {
      name: "Ejercicio, 15 de febrero: sin registrar",
    });
    fireEvent.click(toggle);

    expect(
      await screen.findByText("No se pudo actualizar el hábito. Inténtalo de nuevo."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Ejercicio, 15 de febrero: sin registrar" }),
      ).toHaveAttribute("aria-pressed", "false"),
    );
    expect(mutations).toHaveLength(1);
  });
});

describe("Hoy card shared day-log states (E2)", () => {
  it("keeps failed and unknown distinct on the shared hook and recovers through retry", async () => {
    habitToday = [todayRow()];
    habitLogs = [{ habit_id: "h1", log_date: "2020-02-15", status: "done" }];
    failDayLogGets = 1;

    renderWithSWR(<TodayHabits />);

    const card = await screen.findByRole("region", { name: "Hoy" });
    expect(
      await within(card).findByText("No se pudo comprobar el estado de hoy."),
    ).toBeInTheDocument();
    expect(
      within(card).getByLabelText("Ejercicio, estado de hoy sin registrar"),
    ).not.toBeChecked();
    expect(within(card).queryByText(/registrados/)).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Reintentar" }));

    expect(await within(card).findByText("1 de 1 registrados")).toBeInTheDocument();
    expect(within(card).getByLabelText("Ejercicio, registrado hoy")).toBeChecked();
    expect(within(card).queryByRole("alert")).toBeNull();
  });
});

describe("HabitCreateModal submit guard (E5)", () => {
  it("creates one habit when the form is submitted twice in the same tick", async () => {
    const onClose = vi.fn();
    renderWithSWR(<HabitCreateModal open onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Leer" } });
    const form = screen.getByRole("dialog").querySelector("form");
    expect(form).not.toBeNull();

    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(createAttempts).toBe(1);
  });
});
