import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MovementSummaryWire } from "@/lib/api/finance";
import { chartDeckFrameClass } from "@/components/ui/chartTheme";
import { currentPeriodRange, trendBuckets } from "@/lib/finance/finance";
import { bogotaDateAtNoon, parseYmd } from "@/lib/time/bogota";
import TotalTrendSection from "./TotalTrendSection";

const mock = vi.hoisted(() => ({
  movements: vi.fn(),
  movementsRange: vi.fn(),
  summary: vi.fn(),
  accounts: vi.fn(),
  prefs: vi.fn(),
  mutate: vi.fn(),
  chart: { current: null as Record<string, unknown> | null },
}));

vi.mock("next/dynamic", () => ({
  default: () => (props: Record<string, unknown>) => {
    mock.chart.current = props;
    return <div data-testid="total-trend-chart" />;
  },
}));

vi.mock("swr", () => ({ useSWRConfig: () => ({ mutate: mock.mutate }) }));

vi.mock("@/lib/api/finance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/finance")>()),
  useMovements: () => mock.movements(),
  useMovementsRange: (range: unknown) => mock.movementsRange(range),
  useMovementsSummary: (query: unknown) => mock.summary(query),
}));

vi.mock("@/lib/api/dashboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/dashboard")>()),
  useAccounts: () => mock.accounts(),
  usePreferences: () => mock.prefs(),
}));

const account = { id: "a1", name: "Billetera", type: "cash", currency: "COP", balance: "0.00" };

const EMPTY_SUMMARY: MovementSummaryWire = {
  totals: { expense: "0.00", income: "0.00", count: 0 },
  by_account: [],
  by_category: [],
  buckets: [],
  recent: [],
  recent_total: 0,
};

function summary(partial: Partial<MovementSummaryWire> = {}): MovementSummaryWire {
  return { ...EMPTY_SUMMARY, ...partial };
}

/** One non-empty bucket in the last window of `group`, mirroring the server
 * keys (`YYYY-MM-DD` | `YYYY-Www` | `YYYY-MM` | `YYYY`). */
function lastBucket(group: "day" | "week" | "month" | "year", expense: string, income = "0.00") {
  const last = trendBuckets(group).at(-1)!;
  return { key: last.key, from: last.from, to: last.to, expense, income };
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.chart.current = null;
  mock.movements.mockReturnValue({ data: [], error: undefined, isLoading: false });
  mock.movementsRange.mockReturnValue({ data: [], error: undefined, isLoading: false });
  // S1: el panel lee el summary (agregado en servidor); la ventana la elige la
  // propia vista y el mock devuelve un bucket no vacío en su último periodo.
  mock.summary.mockImplementation((query: { group: "day" | "week" | "month" | "year" }) => ({
    data: summary({
      totals: { expense: "100.00", income: "0.00", count: 1 },
      buckets: [lastBucket(query.group, "100.00")],
      recent_total: 1,
    }),
    error: undefined,
    isLoading: false,
  }));
  mock.accounts.mockReturnValue({ data: [account], error: undefined, isLoading: false });
  mock.prefs.mockReturnValue({
    data: { preferences: { currency_code: "COP", locale: "es-CO" } },
    error: undefined,
    isLoading: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function renderOpen() {
  render(<TotalTrendSection />);
}

describe("TotalTrendSection", () => {
  it.each([
    { label: "Día", from: "2026-01-01", to: "2026-01-01", group: "day", first: "2026-01-01", last: "2026-01-01", count: 1, outside: "2025-12-31" },
    { label: "Semana", from: "2025-12-29", to: "2026-01-04", group: "day", first: "2025-12-29", last: "2026-01-04", count: 7, outside: "2026-01-05" },
    { label: "Año", from: "2026-01-01", to: "2026-12-31", group: "month", first: "2026-01", last: "2026-12", count: 12, outside: "2025-12" },
  ])("shows only the current calendar period for $label", ({ label, from, to, group, first, last, count, outside }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 1, 12));
    const bucket = (key: string, expense: string, income: string) => ({ key, from, to, expense, income });
    mock.summary.mockReturnValue({
      data: summary({ buckets: [
        bucket(first, "30.00", "10.00"),
        ...(count === 1 ? [] : [bucket(last, "70.00", "30.00")]),
        bucket(outside, "999.00", "999.00"),
      ] }),
      error: undefined,
      isLoading: false,
    });
    renderOpen();
    fireEvent.click(screen.getByRole("radio", { name: label }));
    expect(mock.summary).toHaveBeenLastCalledWith({ from, to, group });
    const rows = mock.chart.current?.data as { bucket: string; expense: number; income: number }[];
    expect(rows).toHaveLength(count);
    expect(rows[0]).toMatchObject({ bucket: first, expense: 30, income: 10 });
    if (count > 1) {
      expect(rows[1]).toMatchObject({ expense: 0, income: 0 });
      expect(rows.at(-1)).toMatchObject({ bucket: last, expense: 70, income: 30 });
    }
    expect(screen.getByText(/^Gastos:/)).toHaveTextContent(`Gastos: $ ${count === 1 ? 30 : 100}`);
    expect(screen.getByText(/^Ingresos:/)).toHaveTextContent(`Ingresos: $ ${count === 1 ? 10 : 40}`);
  });

  it.each([
    [new Date(2025, 11, 29, 12), "2025-12-29", "2026-01-04"],
    [new Date(2026, 0, 4, 12), "2025-12-29", "2026-01-04"],
  ])("keeps the same Monday–Sunday week on %s", (date, from, to) => {
    vi.useFakeTimers();
    vi.setSystemTime(date);
    renderOpen();
    fireEvent.click(screen.getByRole("radio", { name: "Semana" }));
    expect(mock.summary).toHaveBeenLastCalledWith({ from, to, group: "day" });
    const rows = mock.chart.current?.data as { bucket: string }[];
    expect(rows).toHaveLength(7);
    expect(rows[0].bucket).toBe(from);
    expect(rows.at(-1)?.bucket).toBe(to);
  });

  it.each([
    [2024, 2, 1, 29],
    [2026, 2, 28, 28],
    [2026, 4, 15, 30],
    [2026, 12, 31, 31],
  ])("shows the current month by day for %i-%i-%i", (year, month, day, days) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(year, month - 1, day, 12));
    const prefix = `${year}-${String(month).padStart(2, "0")}`;
    const first = `${prefix}-01`;
    const last = `${prefix}-${days}`;
    mock.summary.mockReturnValue({
      data: summary({ buckets: [
        { key: first, from: first, to: first, expense: "30.00", income: "10.00" },
        { key: last, from: last, to: last, expense: "70.00", income: "30.00" },
        { key: "2020-01-01", from: "2020-01-01", to: "2020-01-01", expense: "999.00", income: "999.00" },
      ] }),
      error: undefined,
      isLoading: false,
    });
    renderOpen();
    expect(mock.summary).toHaveBeenCalledWith({ from: first, to: last, group: "day" });
    const rows = mock.chart.current?.data as { bucket: string; expense: number; income: number }[];
    expect(rows).toHaveLength(days);
    expect(rows[0]).toMatchObject({ bucket: first, expense: 30, income: 10 });
    expect(rows[1]).toMatchObject({ bucket: `${prefix}-02`, expense: 0, income: 0 });
    expect(rows.at(-1)).toMatchObject({ bucket: last, expense: 70, income: 30 });
    expect(screen.getByText(/^Gastos:/)).toHaveTextContent("Gastos: $ 100");
    expect(screen.getByText(/^Ingresos:/)).toHaveTextContent("Ingresos: $ 40");
  });
  it("arranca abierta con los hooks de datos y el panel montados", () => {
    render(<TotalTrendSection />);
    const trigger = screen.getByRole("button", { name: "Gastos vs. ingresos" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("group", { name: "Periodo de la tendencia" })).toBeInTheDocument();
    expect(screen.getByTestId("total-trend-chart")).toBeInTheDocument();
    expect(mock.summary).toHaveBeenCalledTimes(1);
    expect(mock.movementsRange).not.toHaveBeenCalled();
    expect(mock.movements).not.toHaveBeenCalled();
    expect(mock.prefs).toHaveBeenCalledTimes(1);
  });

  it("usa el periodo Mes por defecto al montar el panel", () => {
    renderOpen();
    expect(screen.getByRole("button", { name: "Gastos vs. ingresos" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByRole("radio", { name: "Mes" })).toBeChecked();
    expect(mock.summary).toHaveBeenCalledTimes(1);
    expect(mock.movements).not.toHaveBeenCalled();
    expect(mock.prefs).toHaveBeenCalledTimes(1);
    const today = new Date();
    expect(mock.chart.current?.data).toHaveLength(new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate());
  });

  it("bautiza su grupo de radio con el nombre del panel total", () => {
    renderOpen();
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("name"))).toEqual([
      "dashboard-total-trend-period",
      "dashboard-total-trend-period",
      "dashboard-total-trend-period",
      "dashboard-total-trend-period",
    ]);
  });

  it("cambia el número de buckets por periodo", () => {
    renderOpen();
    const today = new Date();
    expect(mock.chart.current?.data).toHaveLength(new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate());
    fireEvent.click(screen.getByRole("radio", { name: "Día" }));
    expect(mock.chart.current?.data).toHaveLength(1);
    fireEvent.click(screen.getByRole("radio", { name: "Semana" }));
    expect(mock.chart.current?.data).toHaveLength(7);
    fireEvent.click(screen.getByRole("radio", { name: "Año" }));
    expect(mock.chart.current?.data).toHaveLength(12);
  });

  it("pasa las dos series con las etiquetas existentes y la moneda del usuario", () => {
    renderOpen();
    expect(mock.chart.current?.series).toEqual([
      { key: "expense", label: "Gastos", token: "--color-signal" },
      { key: "income", label: "Ingresos", token: "--color-flow" },
    ]);
    expect(mock.chart.current?.currency).toBe("COP");
    expect(mock.chart.current?.locale).toBe("es-CO");
    expect(mock.chart.current?.ariaLabel).toBe("Gastos e ingresos por periodo");
    expect(mock.chart.current?.animate).toBe(true);
  });

  it("muestra la nota en cero nombrando la moneda del usuario en el periodo", () => {
    mock.summary.mockReturnValue({ data: summary(), error: undefined, isLoading: false });
    renderOpen();
    expect(screen.getByText("Sin movimientos en COP en este periodo")).toBeInTheDocument();
    expect(screen.queryByText("Sin movimientos en este periodo")).not.toBeInTheDocument();
    expect(screen.getByTestId("total-trend-chart")).toBeInTheDocument();
  });

  it("nombra la moneda del usuario cuando no es COP", () => {
    mock.summary.mockReturnValue({ data: summary(), error: undefined, isLoading: false });
    mock.prefs.mockReturnValue({
      data: { preferences: { currency_code: "USD", locale: "es-CO" } },
      error: undefined,
      isLoading: false,
    });
    renderOpen();
    expect(screen.getByText("Sin movimientos en USD en este periodo")).toBeInTheDocument();
  });

  it("muestra el estado de carga en español", () => {
    mock.summary.mockReturnValue({ data: undefined, error: undefined, isLoading: true });
    renderOpen();
    expect(screen.getByRole("status")).toHaveTextContent("Cargando…");
  });

  it("muestra el error en español y reintenta las lecturas SWR", () => {
    mock.summary.mockReturnValue({ data: undefined, error: new Error("boom"), isLoading: false });
    renderOpen();
    expect(screen.getByRole("alert")).toHaveTextContent("No se pudieron cargar los movimientos");
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    // El reintento revalida la clave del summary por prefijo (SWR 2.5.1).
    expect(mock.mutate).toHaveBeenCalledWith(expect.any(Function));
    const predicates = mock.mutate.mock.calls
      .map(([arg]) => arg)
      .filter((arg): arg is (key: unknown) => boolean => typeof arg === "function");
    expect(predicates).toHaveLength(1);
    const revalidateMovements = predicates[0];
    expect(revalidateMovements("finance/movements-summary:2026-01-01:2026-12-31:month")).toBe(true);
    expect(revalidateMovements("finance/movements")).toBe(true);
    expect(revalidateMovements("dashboard/accounts")).toBe(false);
    expect(mock.mutate).toHaveBeenCalledWith("dashboard/me");
  });

  it("al colapsar desmonta el panel sin volver a montar sus hooks y deja el destino de aria-controls", () => {
    renderOpen();
    expect(mock.chart.current).not.toBeNull();
    mock.summary.mockClear();
    mock.prefs.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Gastos vs. ingresos" }));
    expect(screen.queryByTestId("total-trend-chart")).not.toBeInTheDocument();
    const panel = document.getElementById("dashboard-total-trend-panel");
    expect(panel).not.toBeNull();
    expect(panel).toHaveAttribute("hidden");
    // El panel desmontado no vuelve a leer (montaje perezoso al reabrir).
    expect(mock.summary).not.toHaveBeenCalled();
    expect(mock.prefs).not.toHaveBeenCalled();
  });

  it("conserva el periodo elegido al colapsar y reabrir", () => {
    renderOpen();
    fireEvent.click(screen.getByRole("radio", { name: "Día" }));
    expect(mock.chart.current?.data).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Gastos vs. ingresos" }));
    fireEvent.click(screen.getByRole("button", { name: "Gastos vs. ingresos" }));
    expect(screen.getByRole("radio", { name: "Día" })).toBeChecked();
    expect(mock.chart.current?.data).toHaveLength(1);
  });

  it("aplica el marco D8 de chartTheme al contenedor del gráfico", () => {
    renderOpen();
    expect(screen.getByTestId("trend-chart-frame").className).toBe(chartDeckFrameClass);
  });

  it("muestra la leyenda con los totales reales del periodo, nunca las cifras del prototipo", () => {
    renderOpen();
    expect(screen.getByText(/^Gastos:/)).toHaveTextContent("Gastos: $ 100");
    expect(screen.getByText(/^Ingresos:/)).toHaveTextContent("Ingresos: $ 0");
    expect(screen.queryByText(/34\.100/)).not.toBeInTheDocument();
  });

  it("suprime la animación cuando el usuario prefiere menos movimiento", () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    renderOpen();
    expect(mock.chart.current?.animate).toBe(false);
    vi.unstubAllGlobals();
  });

  it("pide la ventana actual de cada periodo con su agrupación", () => {
    renderOpen();
    expect(mock.summary).toHaveBeenCalledWith({ ...currentPeriodRange("month"), group: "day" });

    fireEvent.click(screen.getByRole("radio", { name: "Día" }));
    expect(mock.summary).toHaveBeenCalledWith({ ...currentPeriodRange("day"), group: "day" });

    fireEvent.click(screen.getByRole("radio", { name: "Semana" }));
    expect(mock.summary).toHaveBeenCalledWith({ ...currentPeriodRange("week"), group: "day" });

    fireEvent.click(screen.getByRole("radio", { name: "Año" }));
    expect(mock.summary).toHaveBeenCalledWith({ ...currentPeriodRange("year"), group: "month" });
  });

  it("deriva la ventana del mes desde el día Bogotá cuando UTC ya cambió de mes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T02:30:00Z")); // 2026-09-30 21:30 Bogotá
    renderOpen();
    expect(mock.summary).toHaveBeenCalledWith({
      from: "2026-09-01",
      to: "2026-09-30",
      group: "day",
    });
    const rows = mock.chart.current?.data as { bucket: string }[];
    expect(rows).toHaveLength(30);
    expect(rows[0].bucket).toBe("2026-09-01");
    expect(rows.at(-1)?.bucket).toBe("2026-09-30");
  });

  it("mapea los buckets del servidor por key y rellena con 0/0 los que faltan (S1)", () => {
    const monthRange = currentPeriodRange("month");
    const dayCount = parseYmd(monthRange.to)?.day ?? 30;
    const windows = trendBuckets("day", bogotaDateAtNoon(monthRange.to)!, dayCount);
    const first = windows[0];
    const last = windows[windows.length - 1];
    mock.summary.mockReturnValue({
      data: summary({
        totals: { expense: "100.00", income: "40.00", count: 2 },
        buckets: [
          { key: first.key, from: first.from, to: first.to, expense: "30.00", income: "10.00" },
          { key: last.key, from: last.from, to: last.to, expense: "70.00", income: "30.00" },
        ],
      }),
      error: undefined,
      isLoading: false,
    });
    renderOpen();
    const rows = mock.chart.current?.data as { bucket: string; expense: number; income: number }[];
    expect(rows).toHaveLength(dayCount);
    expect(rows[0]).toMatchObject({ bucket: first.key, expense: 30, income: 10 });
    expect(rows[rows.length - 1]).toMatchObject({ bucket: last.key, expense: 70, income: 30 });
    // Las ventanas que el servidor omitió quedan en cero, nunca se descartan.
    expect(rows[1]).toMatchObject({ bucket: windows[1].key, expense: 0, income: 0 });
    expect(screen.getByText(/^Gastos:/)).toHaveTextContent("Gastos: $ 100");
    expect(screen.getByText(/^Ingresos:/)).toHaveTextContent("Ingresos: $ 40");
  });
});
