import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MovementSummaryWire, MovementWire } from "@/lib/api/finance";
import { currentPeriodRange } from "@/lib/finance/finance";
import FinanceScreens from "./FinanceScreens";

const q = (data: unknown) => ({ data, error: undefined, isLoading: false });
const err = () => ({ data: undefined, error: new Error("boom"), isLoading: false });

/**
 * S10 harness: each stable child is wrapped in a `React.Profiler`, and the
 * probe counts the commits React reports for it. The budget is an integer count
 * of `update` phases (never a duration), so it cannot flake on machine speed.
 * `mounts` is the harness control: it proves the instrumentation actually ran
 * once per child before the interaction under measurement.
 */
const probe = vi.hoisted(() => {
  const commits: Record<string, { mount: number; update: number }> = {};
  function record(id: string, phase: string): void {
    const entry = (commits[id] ??= { mount: 0, update: 0 });
    if (phase === "mount") entry.mount += 1;
    else entry.update += 1;
  }
  const pick = (field: "mount" | "update") =>
    Object.fromEntries(Object.entries(commits).map(([id, entry]) => [id, entry[field]]));
  return {
    onRender: (id: string, phase: string) => record(id, phase),
    mounts: () => pick("mount"),
    updates: () => pick("update"),
    reset: () => {
      for (const key of Object.keys(commits)) delete commits[key];
    },
  };
});

/** The KPI row and both chart sections are the expensive, dialog-independent
 * children of the container: their props come from reads, never from which
 * dialog is open. Profiling them keeps the assertion about real content. */
const profiled = vi.hoisted(() => ({ names: ["finance-kpis", "category-chart", "account-chart"] }));

vi.mock("@/components/finance/FinanceKpis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/finance/FinanceKpis")>();
  const { Profiler } = await import("react");
  return {
    ...actual,
    default: (props: React.ComponentProps<typeof actual.default>) => (
      <Profiler id={profiled.names[0]} onRender={probe.onRender}>
        <actual.default {...props} />
      </Profiler>
    ),
  };
});

vi.mock("@/components/finance/CategoryCharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/finance/CategoryCharts")>();
  const { Profiler } = await import("react");
  return {
    ...actual,
    CategoryChartSection: (props: React.ComponentProps<typeof actual.CategoryChartSection>) => (
      <Profiler id={profiled.names[1]} onRender={probe.onRender}>
        <actual.CategoryChartSection {...props} />
      </Profiler>
    ),
  };
});

vi.mock("@/components/finance/AccountCharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/finance/AccountCharts")>();
  const { Profiler } = await import("react");
  return {
    ...actual,
    AccountChartSection: (props: React.ComponentProps<typeof actual.AccountChartSection>) => (
      <Profiler id={profiled.names[2]} onRender={probe.onRender}>
        <actual.AccountChartSection {...props} />
      </Profiler>
    ),
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const mock = vi.hoisted(() => ({
  summary: vi.fn(),
  movements: vi.fn(),
  movementsRange: vi.fn(),
  patchAccount: vi.fn(),
}));

/** S10: SWR returns the same data reference until the read really changes, so
 * every stable read below is one module-level result. A fresh object per render
 * would invalidate the container's `useMemo`/`memo` and hide the real behavior. */
vi.mock("@/lib/api/dashboard", async (importOriginal) => {
  const accounts = {
    data: [{ id: "a1", name: "Billetera", currency: "COP", balance: "500000.00" }],
    error: undefined,
    isLoading: false,
  };
  const prefs = {
    data: { preferences: { currency_code: "COP", locale: "es-CO" } },
    error: undefined,
    isLoading: false,
  };
  return {
    ...(await importOriginal<typeof import("@/lib/api/dashboard")>()),
    useAccounts: () => accounts,
    usePreferences: () => prefs,
  };
});

vi.mock("@/lib/api/finance", async (importOriginal) => {
  const categories = {
    data: [
      { id: "c1", kind: "finance", name: "Comida", is_archived: false },
      { id: "c-arch", kind: "finance", name: "Comida vieja", is_archived: true },
    ],
    error: undefined,
    isLoading: false,
  };
  const assets = { data: [], error: undefined, isLoading: false };
  return {
    ...(await importOriginal<typeof import("@/lib/api/finance")>()),
    useCategories: () => categories,
    useHistoryCategories: () => categories,
    useAssets: () => assets,
    useMovements: () => mock.movements(),
    useMovementsRange: (range: unknown) => mock.movementsRange(range),
    useMovementsSummary: (query: unknown) => mock.summary(query),
    patchAccount: (...args: unknown[]) => mock.patchAccount(...args),
  };
});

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

/** September ledger: outside the current cycle, so a browser-side aggregation
 * of this fixture would render the empty state. */
const SEPTEMBER_LEDGER: MovementWire[] = [
  {
    id: "m1",
    direction: "expense",
    amount: "100.00",
    occurred_on: "2026-09-10",
    description: null,
    account_id: "a1",
    category_id: "c1",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mock.patchAccount.mockReset();
  mock.patchAccount.mockResolvedValue({});
  // S10: each test starts with empty Profiler counters, so a mount count of 1
  // in one test can never be inflated by the renders of the previous one.
  probe.reset();
  mock.movements.mockReturnValue(q(SEPTEMBER_LEDGER));
  mock.movementsRange.mockReturnValue(q([]));
  mock.summary.mockReturnValue(
    q(
      summary({
        totals: { expense: "82000.00", income: "0.00", count: 3 },
        by_category: [
          { category_id: "c1", expense: "35000.00", income: "0.00" },
          { category_id: "c2", expense: "27000.00", income: "0.00" },
          { category_id: "c3", expense: "20000.00", income: "0.00" },
        ],
        recent_total: 3,
      }),
    ),
  );
});

describe("FinanceScreens cycle KPI (S1 summary)", () => {
  it("pide el summary del ciclo mensual y muestra su gasto con los chips por categoría", () => {
    render(<FinanceScreens />);
    expect(mock.summary).toHaveBeenCalledWith({
      ...currentPeriodRange("month"),
      group: "month",
    });

    const kpis = screen.getByRole("region", { name: "Métricas de finanzas" });
    // El ledger fixture es de septiembre: la cifra solo puede venir del summary.
    expect(within(kpis).getByText("$ 82.000")).toBeInTheDocument();
    expect(within(kpis).getByText("Gastos del Período")).toBeInTheDocument();
  });

  it("usa el summary para el estado vacío cuando no hay gasto en el ciclo", () => {
    mock.summary.mockReturnValue(q(summary()));
    render(<FinanceScreens />);
    expect(screen.getByText("Sin gastos registrados este ciclo")).toBeInTheDocument();
  });

  it("muestra el footer honesto cuando el summary falla", () => {
    mock.summary.mockReturnValue(err());
    render(<FinanceScreens />);
    expect(screen.getByText("No se pudieron cargar los gastos del ciclo")).toBeInTheDocument();
  });

  it("el historial de movimientos conserva la lectura /movements sin filtrar (contrato actual)", () => {
    render(<FinanceScreens />);
    // MovementHistory sigue llamando useMovements: el summary no reemplaza el
    // contrato del ledger (S1 lo deja intacto).
    expect(mock.movements).toHaveBeenCalled();
  });
});

describe("AccountChartSection clamp (S1)", () => {
  it("renderiza el bloque de cuentas exactamente debajo del de categorías", () => {
    render(<FinanceScreens />);
    const categories = screen.getByRole("region", { name: "Gastos e ingresos por categoría" });
    const accounts = screen.getByRole("region", { name: "Gastos e ingresos por cuenta" });
    // DOM order: the account block follows the categories block, so both the
    // desktop column and the mobile `order-*` sequence keep them adjacent.
    expect(
      categories.compareDocumentPosition(accounts) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("en móvil el orden aplanado es categorías → cuentas, nunca con el ledger en medio", () => {
    render(<FinanceScreens />);
    const categories = screen.getByRole("region", { name: "Gastos e ingresos por categoría" });
    const accounts = screen.getByRole("region", { name: "Gastos e ingresos por cuenta" });
    // css (order property) is jsdom-invisible; pin the computed-order contract
    // instead: both wrappers carry `max-lg:order-2` and the account wrapper is
    // the categories wrapper's immediate next sibling, so the order-2 tie
    // resolves categories -> account (the movements ledger stays order-3).
    const catWrap = categories.closest('[class*="max-lg:order-2"]');
    const accWrap = accounts.closest('[data-finance-account-chart]');
    expect(catWrap).not.toBeNull();
    expect(accWrap).not.toBeNull();
    expect(catWrap!.getAttribute("class")).toContain("max-lg:order-2");
    expect(accWrap!.getAttribute("class")).toContain("max-lg:order-2");
    expect(catWrap!.nextElementSibling).toBe(accWrap);
  });

  it("conserva el bloque de categorías: selector, píldoras y link Comparar", () => {
    render(<FinanceScreens />);
    const categories = screen.getByRole("region", { name: "Gastos e ingresos por categoría" });
    expect(within(categories).getByLabelText("Categoría")).toBeInTheDocument();
    expect(within(categories).getByRole("radio", { name: "Mes" })).toBeChecked();
    expect(
      within(categories).getByRole("link", { name: "Comparar categorías de gasto" }),
    ).toBeInTheDocument();
    expect(within(categories).getByRole("status")).toHaveTextContent(
      "Sin movimientos en esta categoría aún",
    );
  });

  it("el selector Cuenta lista dinámicamente las cuentas del usuario (S4)", () => {
    render(<FinanceScreens />);
    const accounts = screen.getByRole("region", { name: "Gastos e ingresos por cuenta" });
    const select = within(accounts).getByLabelText("Cuenta");
    expect(within(select).getByRole("option", { name: "Billetera" })).toBeInTheDocument();
  });
});

/**
 * S10: local dialog state (`movementModal`, `transferModal`) lives in this
 * container, so every open/close used to re-render the whole page, including
 * the KPI row and both chart sections, whose props do not depend on any dialog.
 * The counts below are React Profiler `update` commits (integers, no timings):
 * an open/close or an account filter must leave the stable content untouched,
 * while a real data change must still reach it.
 */
describe("S10 re-render budget de KPIs y gráficos (React Profiler)", () => {
  it("el arnés perfila cada hijo estable exactamente una vez al montar", () => {
    render(<FinanceScreens />);
    // Control del harness: si el mock dejara de envolver el componente real,
    // este test falla en vez de reportar un presupuesto vacío que siempre pasa.
    expect(probe.mounts()).toEqual({
      "account-chart": 1,
      "category-chart": 1,
      "finance-kpis": 1,
    });
  });

  it("abrir y cerrar el modal de transferencia no re-renderiza KPIs ni gráficos", () => {
    render(<FinanceScreens />);
    probe.reset();

    fireEvent.click(screen.getByRole("button", { name: "Mover dinero" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const afterOpen = probe.updates();

    probe.reset();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    expect({ afterOpen, afterClose: probe.updates() }).toEqual({
      afterOpen: {},
      afterClose: {},
    });
  });

  it("filtrar el historial por cuenta no re-renderiza KPIs ni gráficos", () => {
    render(<FinanceScreens />);
    const ledger = screen.getByRole("region", { name: "Movimientos" });
    const select = within(ledger).getByLabelText("Cuenta") as HTMLSelectElement;
    probe.reset();

    fireEvent.change(select, { target: { value: "a1" } });

    // El filtro sí se aplicó (comportamiento visible intacto) ...
    expect(select.value).toBe("a1");
    // ... pero el contenido estable no volvió a renderizarse.
    expect(probe.updates()).toEqual({});
  });

  it("una actualización real de datos sigue llegando al KPI (el memo no la bloquea)", () => {
    const view = render(<FinanceScreens />);
    const kpis = screen.getByRole("region", { name: "Métricas de finanzas" });
    expect(within(kpis).getByText("$ 82.000")).toBeInTheDocument();
    probe.reset();

    mock.summary.mockReturnValue(
      q(summary({ totals: { expense: "99000.00", income: "0.00", count: 1 } })),
    );
    view.rerender(<FinanceScreens />);

    expect(within(kpis).getByText("$ 99.000")).toBeInTheDocument();
    expect(probe.updates()).toEqual({ "finance-kpis": 1 });
  });
});

describe("E5 balance edit save guard", () => {
  it("saves the balance once when the action is clicked twice in the same tick", async () => {
    let resolvePatch!: (value: unknown) => void;
    mock.patchAccount.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );
    render(<FinanceScreens />);
    fireEvent.click(screen.getByRole("button", { name: "Editar saldo de Billetera" }));
    const input = screen.getByRole("textbox", { name: "Editar saldo de Billetera" });
    fireEvent.change(input, { target: { value: "700000.00" } });
    const save = screen.getByRole("button", { name: "Guardar" });
    act(() => {
      save.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      save.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(mock.patchAccount).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolvePatch({});
    });
  });
});
