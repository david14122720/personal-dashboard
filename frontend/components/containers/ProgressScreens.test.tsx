import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { SWRConfig } from "swr";
import ProgressScreens from "@/components/containers/ProgressScreens";
import { todayInBogota } from "@/lib/finance/finance";
import { habitStatusOnBogotaDay } from "@/lib/productivity/habitDashboard";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

const server = setupServer(
  http.get("http://test.local/api/debts", () =>
    HttpResponse.json([
      { id: "d1", name: "Loan", creditor: "Bank", original_amount: "500.00", pending_amount: "320.00", currency: "COP", status: "active", due_date: null },
    ]),
  ),
  http.get("http://test.local/api/net-worth", () =>
    HttpResponse.json({
      per_currency: [{ currency: "COP", assets: "5000000.00", debts: "1000000.00", net_worth: "4000000.00" }],
    }),
  ),
  http.get("http://test.local/api/habits/today", () =>
    HttpResponse.json([
      { habit_id: "h1", name: "Leer", habit_frequency: "daily", days_of_week: [], current_streak: 3, today_status: "pending" },
    ]),
  ),
  http.get("http://test.local/api/habits/logs", () =>
    HttpResponse.json([{ habit_id: "h1", log_date: "2026-09-10", status: "done" }]),
  ),
  http.get("http://test.local/api/goals", () =>
    HttpResponse.json([
      { id: "g1", name: "Maratón", description: null, area: "health", start_date: "2026-01-01", due_date: null, progress: 60, status: "active", color: null },
    ]),
  ),
  http.get("http://test.local/api/savings-goals", () =>
    HttpResponse.json([{ id: "s1", name: "Fondo", goal: "1000000.00", saved: "250000.00" }]),
  ),
  http.get("http://test.local/api/tasks", () =>
    HttpResponse.json([
      { id: "t1", title: "Hecha", description: null, priority: "medium", status: "completed", due_date: null, completed_at: "2026-09-10T12:00:00Z", goal_id: null, sort_order: 0 },
    ]),
  ),
  http.get("http://test.local/api/events", () =>
    HttpResponse.json([
      { id: "e1", title: "Cita", description: null, kind: "event", starts_at: "2026-09-20T12:00:00Z", ends_at: null, all_day: false, location: null },
    ]),
  ),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
});
afterAll(() => server.close());

function renderProgress() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ProgressScreens now={new Date(2026, 8, 15)} />
    </SWRConfig>,
  );
}

const DISCLAIMER = /orientativo/i;

describe("ProgressScreens S4 RED", () => {
  it("muestra 4 indicadores etiquetados de puntaje por área", async () => {
    renderProgress();
    const score = await screen.findByRole("region", { name: "Puntaje por área" });
    for (const label of ["Finanzas", "Hábitos", "Metas", "Productividad"]) {
      expect(within(score).getByText(label)).toBeInTheDocument();
    }
    expect(within(score).getAllByRole("progressbar")).toHaveLength(4);
  });

  it("área sin datos → visual neutro, nunca puntaje fabricado", async () => {
    server.use(http.get("http://test.local/api/habits/logs", () => HttpResponse.json([])));
    renderProgress();
    const score = await screen.findByRole("region", { name: "Puntaje por área" });
    expect(within(score).getAllByText("Sin datos").length).toBeGreaterThanOrEqual(1);
    const habitsBar = within(score).getByRole("progressbar", { name: /Hábitos/ });
    expect(habitsBar).toHaveAttribute("aria-valuenow", "0");
  });

  it("finance block shows patrimonio neto only, no debt or savings figures", async () => {
    renderProgress();
    const finance = await screen.findByRole("region", { name: "Finanzas actuales" });
    expect(within(finance).getByText("Patrimonio neto")).toBeInTheDocument();
    expect(within(finance).queryByText("Deudas")).not.toBeInTheDocument();
    expect(within(finance).queryByText("Ahorros")).not.toBeInTheDocument();
    expect(within(finance).queryByText("Ingreso")).not.toBeInTheDocument();
    expect(within(finance).queryByText("Gasto")).not.toBeInTheDocument();
  });

  it("finance block renders from net worth alone when /debts and /savings-goals fail", async () => {
    server.use(
      http.get("http://test.local/api/debts", () => HttpResponse.json({ message: "caído" }, { status: 500 })),
      http.get("http://test.local/api/savings-goals", () => HttpResponse.json({ message: "caído" }, { status: 500 })),
    );
    renderProgress();
    const finance = await screen.findByRole("region", { name: "Finanzas actuales" });
    expect(within(finance).getByText("Patrimonio neto")).toBeInTheDocument();
    expect(within(finance).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disclaimer visible en estado poblado y en vacío", async () => {
    renderProgress();
    expect(await screen.findByText(DISCLAIMER)).toBeVisible();
    server.use(
      http.get("http://test.local/api/debts", () => HttpResponse.json([])),
      http.get("http://test.local/api/net-worth", () => HttpResponse.json({ per_currency: [] })),
      http.get("http://test.local/api/habits/today", () => HttpResponse.json([])),
      http.get("http://test.local/api/habits/logs", () => HttpResponse.json([])),
      http.get("http://test.local/api/goals", () => HttpResponse.json([])),
      http.get("http://test.local/api/savings-goals", () => HttpResponse.json([])),
      http.get("http://test.local/api/tasks", () => HttpResponse.json([])),
      http.get("http://test.local/api/events", () => HttpResponse.json([])),
    );
    const { unmount } = render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ProgressScreens now={new Date(2026, 8, 15)} />
      </SWRConfig>,
    );
    expect((await screen.findAllByText(DISCLAIMER)).length).toBeGreaterThanOrEqual(1);
    unmount();
  });

  it("patrimonio sin ningún control de escritura", async () => {
    renderProgress();
    const worth = await screen.findByRole("region", { name: "Patrimonio" });
    expect(within(worth).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(worth).queryByRole("spinbutton")).not.toBeInTheDocument();
    expect(within(worth).queryByRole("button")).not.toBeInTheDocument();
    expect(within(worth).queryByRole("combobox")).not.toBeInTheDocument();
    expect(worth.innerHTML).not.toMatch(/valuar|valuación/i);
  });
});

describe("ProgressScreens JD-1 fixes", () => {
  it("C-01: pide /events con RFC 3339 (una fecha desnuda sería 422)", async () => {
    const events: string[] = [];
    server.use(
      http.get("http://test.local/api/events", ({ request }) => {
        events.push(decodeURIComponent(request.url));
        return HttpResponse.json([]);
      }),
    );
    renderProgress();
    await waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1));
    for (const url of events) {
      expect(url).toMatch(/from=\d{4}-\d{2}-\d{2}T00:00:00\.000Z/);
      expect(url).toMatch(/to=\d{4}-\d{2}-\d{2}T23:59:59\.999Z/);
    }
  });

  it("deriva las ventanas de 30 días y 14 días del día calendario Bogotá", async () => {
    const habitUrls: string[] = [];
    const eventUrls: string[] = [];
    server.use(
      http.get("http://test.local/api/habits/logs", ({ request }) => {
        habitUrls.push(decodeURIComponent(request.url));
        return HttpResponse.json([]);
      }),
      http.get("http://test.local/api/events", ({ request }) => {
        eventUrls.push(decodeURIComponent(request.url));
        return HttpResponse.json([]);
      }),
    );
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ProgressScreens now={new Date("2026-10-01T02:30:00Z")} />
      </SWRConfig>,
    );
    await waitFor(() => {
      expect(habitUrls.some((url) => url.includes("from=2026-09-01&to=2026-09-30"))).toBe(true);
      expect(
        eventUrls.some(
          (url) =>
            url.includes("from=2026-09-30T00:00:00.000Z") &&
            url.includes("to=2026-10-14T23:59:59.999Z"),
        ),
      ).toBe(true);
    });
  });

  it("C-02: lee los próximos 14 días en su propia ventana y los muestra", async () => {
    server.use(
      http.get("http://test.local/api/events", ({ request }) => {
        const from = new URL(request.url).searchParams.get("from") ?? "";
        // Ventana de período [hoy-29, hoy] frente a la ventana de próximos 14 días [hoy, hoy+14].
        return from.startsWith("2026-08")
          ? HttpResponse.json([
              { id: "e-past", title: "Evento del período", kind: "event", starts_at: "2026-09-01T12:00:00Z", ends_at: null },
            ])
          : HttpResponse.json([
              { id: "e-next", title: "Evento próximo", kind: "event", starts_at: "2026-09-20T12:00:00Z", ends_at: null },
            ]);
      }),
    );
    renderProgress();
    expect(await screen.findByText("Evento próximo")).toBeInTheDocument();
    expect(screen.queryByText("Evento del período")).not.toBeInTheDocument();
  });

  it("W-01: el retry de hábitos revalida también /habits/today, no solo el historial", async () => {
    // Clock pinned so the real Bogotá day is deterministic and the default
    // fixture log (2026-09-10) never coincides with it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-12T00:09:00Z"));
    server.use(
      http.get("http://test.local/api/habits/today", () => HttpResponse.json({ message: "caído" }, { status: 500 })),
      http.get("http://test.local/api/habits/logs", () => HttpResponse.json({ message: "caído" }, { status: 500 })),
    );
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <ProgressScreens now={new Date(2026, 8, 15)} />
      </SWRConfig>,
    );
    const habitsRegion = await screen.findByRole("region", { name: "Hábitos" });
    const retry = await within(habitsRegion).findByRole("button", { name: "Reintentar" });
    server.resetHandlers();
    fireEvent.click(retry);
    expect(await screen.findByText("Leer")).toBeInTheDocument();
  });

  it("W-06: el disclaimer vive dentro de la sección del score, bajo las barras", async () => {
    renderProgress();
    const score = await screen.findByRole("region", { name: "Puntaje por área" });
    expect(within(score).getByText(DISCLAIMER)).toBeVisible();
  });
});

describe("ProgressScreens T8c coherence pass (chrome only)", () => {
  it("los bloques usan el panel compartido con su cabecera de hairline", async () => {
    renderProgress();
    const habits = await screen.findByRole("region", { name: "Hábitos" });
    expect(habits.className).toContain("bg-card");
    expect(habits.className).toContain("border-hair");
    // El header del panel es el compartido (`pb-3 border-b border-hair`).
    expect(habits.querySelector("h2")?.className).toContain("text-instrument");
  });

  it("un bloque sin datos renderiza el marco de estado vacío compartido (D10)", async () => {
    server.use(
      http.get("http://test.local/api/habits/today", () => HttpResponse.json([])),
      http.get("http://test.local/api/habits/logs", () => HttpResponse.json([])),
    );
    renderProgress();
    const habits = await screen.findByRole("region", { name: "Hábitos" });
    const title = await within(habits).findByText("Sin registros de hábitos en estos 30 días");
    const frame = title.closest('[role="status"]');
    expect(frame).not.toBeNull();
    expect(frame?.className).toContain("border-dashed");
  });

  it("el estado de error conserva su copy y su acción de 44px", async () => {
    server.use(http.get("http://test.local/api/goals", () => HttpResponse.json({ message: "caído" }, { status: 500 })));
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <ProgressScreens now={new Date(2026, 8, 15)} />
      </SWRConfig>,
    );
    const goals = await screen.findByRole("region", { name: "Metas" });
    const alert = await within(goals).findByRole("alert");
    expect(alert).toHaveTextContent("No se pudo cargar este bloque");
    expect(alert).toHaveTextContent("Revisa tu conexión e inténtalo de nuevo.");
    const retry = within(alert).getByRole("button", { name: "Reintentar" });
    expect(retry.className).toContain("min-h-11");
  });
});

/**
 * T8e: `GET /habits/today` builds `today_status` from the database's UTC
 * `CURRENT_DATE`; from 19:00 Bogotá that is already the next day, so the
 * `PENDIENTES DE HOY` list must derive each habit's state from the real logs
 * of the Bogotá business day, never from the endpoint field.
 */
describe("ProgressScreens PENDIENTES DE HOY: UTC/Bogotá boundary (T8e)", () => {
  /** 00:09 UTC on the 12th = 19:09 on the 11th in America/Bogota. */
  const bogotaBoundary = new Date("2026-10-12T00:09:00Z");
  const pendingRow = {
    habit_id: "h1",
    name: "Leer",
    habit_frequency: "daily",
    days_of_week: [] as number[],
    current_streak: 3,
    today_status: "pending",
  };

  it("habitStatusOnBogotaDay: la fila real manda; solo un log ausente cae al calendario", () => {
    const day = "2026-10-11";
    expect(
      habitStatusOnBogotaDay(pendingRow, day, [
        { habit_id: "h1", log_date: day, status: "done" },
      ]),
    ).toBe("done");
    expect(habitStatusOnBogotaDay(pendingRow, day, [])).toBe("pending");
    // 2026-10-12 es lunes; una máscara de solo domingos no lo espera.
    expect(habitStatusOnBogotaDay({ ...pendingRow, days_of_week: [0] }, "2026-10-12", [])).toBe("skipped");
  });

  it("no lista como pendiente lo que el log real del día Bogotá dice hecho", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(bogotaBoundary);
    const day = todayInBogota();
    expect(day).toBe("2026-10-11");
    server.use(
      http.get("http://test.local/api/habits/today", () => HttpResponse.json([pendingRow])),
      http.get("http://test.local/api/habits/logs", () =>
        HttpResponse.json([{ habit_id: "h1", log_date: day, status: "done" }]),
      ),
    );
    renderProgress();

    const habits = await screen.findByRole("region", { name: "Hábitos" });
    expect(within(habits).getByText("Pendientes de hoy")).toBeInTheDocument();
    expect(await within(habits).findByText("Ninguno pendiente hoy")).toBeInTheDocument();
    // El campo `today_status` por sí solo habría listado el hábito como pendiente.
    expect(within(habits).queryByText("Leer")).toBeNull();
  });

  it("no afirma pendientes mientras la lectura del día real no ha respondido", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(bogotaBoundary);
    server.use(
      http.get("http://test.local/api/habits/today", () => HttpResponse.json([pendingRow])),
      http.get("http://test.local/api/habits/logs", () => new Promise<Response>(() => {})),
    );
    renderProgress();

    const habits = await screen.findByRole("region", { name: "Hábitos" });
    // El bloque está en carga; la lista de pendientes (y su título) no se afirma.
    expect(within(habits).getByRole("status")).toBeInTheDocument();
    expect(within(habits).queryByText("Pendientes de hoy")).toBeNull();
    expect(within(habits).queryByText("Leer")).toBeNull();
  });
});
