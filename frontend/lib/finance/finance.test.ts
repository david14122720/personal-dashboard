import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { SWRConfig } from "swr";
import { movementsRangeKey, useMovementsRange } from "@/lib/api/finance";
import {
  currentPeriodRange,
  formatMovementDate,
  normalizeManualAmount,
  toAccountCards,
  toAvailableBalance,
  toAccountTrend,
  toCategoryMovementTotals,
  toCategoryTrend,
  toExpenseByCategory,
  toPeriodRange,
  toSummaryExpenseSlices,
  toSummaryIncomeSlices,
  toTotalTrend,
  todayInBogota,
  TREND_BUCKETS,
  TREND_PERIODS,
  trendBuckets,
  trendRange,
} from "./finance";
import type { CategoryWire, MovementWire, MovementSummaryWire } from "@/lib/api/finance";

describe("finance transforms", () => {
  it("returns empty rows for nullish input", () => {
    expect(toAccountCards(null)).toEqual([]);
  });

  it("coerces the type-free account wire to the view model", () => {
    const rows = toAccountCards([
      { id: "a1", name: "Principal", currency: "COP", balance: "1500000.00" },
      { id: "a2", name: "Bolsillo", currency: "USD", balance: 20 },
    ]);
    expect(rows).toEqual([
      { id: "a1", name: "Principal", currency: "COP", balance: 1500000, isSavings: false },
      { id: "a2", name: "Bolsillo", currency: "USD", balance: 20, isSavings: false },
    ]);
    // W1: no type and no card metric survives on the view model.
    for (const removed of [
      "type",
      "isCard",
      "used",
      "available",
      "usagePct",
      "alertLevel",
      "statementBalance",
    ]) {
      expect(rows[0]).not.toHaveProperty(removed);
    }
  });

  it("marks preferred accounts as savings and ignores unknown ids", () => {
    const rows = toAccountCards(
      [
        { id: "a1", name: "Principal", currency: "COP", balance: "100.00" },
        { id: "a2", name: "Ahorros", currency: "COP", balance: "50.00" },
      ],
      ["a2", "ghost"],
    );
    expect(rows.map((row) => row.isSavings)).toEqual([false, true]);
    expect(toAccountCards(rows).map((row) => row.isSavings)).toEqual([false, false]);
  });

});

describe("toAvailableBalance", () => {
  const cards = [
    { id: "a1", name: "Principal", currency: "COP", balance: 100000, isSavings: false },
    { id: "a2", name: "Ahorros", currency: "COP", balance: 50000, isSavings: true },
    { id: "a3", name: "Nómina", currency: "COP", balance: -500, isSavings: false },
    { id: "a4", name: "Dólares", currency: "USD", balance: 999, isSavings: false },
    { id: "a5", name: "Ahorros USD", currency: "USD", balance: 500, isSavings: true },
  ];

  it("sums same-currency non-savings balances without converting", () => {
    expect(toAvailableBalance(cards, "COP")).toBe(99500);
    expect(toAvailableBalance(cards, "USD")).toBe(999);
    expect(toAvailableBalance(cards, "EUR")).toBe(0);
  });

  it("returns 0 for nullish input and when every account is savings", () => {
    expect(toAvailableBalance(null, "COP")).toBe(0);
    expect(toAvailableBalance([cards[1]], "COP")).toBe(0);
  });
});

// -- PR-3 S6 puros: toPeriodRange survives for the reports PeriodSelector --
describe("toPeriodRange (PR-3 RED)", () => {
  const now = new Date(2026, 8, 9, 12, 0, 0); // 2026-09-09 local
  it("defaults month to the current natural month", () => {
    expect(toPeriodRange({ kind: "month" }, now)).toEqual({ from: "2026-09-01", to: "2026-09-30" });
  });
  it("computes week as hoy-6..hoy and custom validates from<=to", () => {
    expect(toPeriodRange({ kind: "week" }, now)).toEqual({ from: "2026-09-03", to: "2026-09-09" });
    expect(toPeriodRange({ kind: "custom", from: "2026-07-01", to: "2026-09-09" }, now)).toEqual({
      from: "2026-07-01",
      to: "2026-09-09",
    });
    expect(() => toPeriodRange({ kind: "custom", from: "2026-09-10", to: "2026-09-01" }, now)).toThrow();
  });
  it("computes natural quarter and year ranges", () => {
    expect(toPeriodRange({ kind: "quarter" }, now)).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(toPeriodRange({ kind: "year" }, now)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
  });
});

// -- S1: manual amount normalizer (F1, 100x corruption) --
describe("normalizeManualAmount (formatos COP/US)", () => {
  it("normaliza miles con punto y decimales con coma (COP)", () => {
    expect(normalizeManualAmount("3.500.000")).toBe("3500000");
    expect(normalizeManualAmount("25.000")).toBe("25000");
    expect(normalizeManualAmount("1.000")).toBe("1000");
    expect(normalizeManualAmount("1.500.000,50")).toBe("1500000.50");
    expect(normalizeManualAmount("1.234,56")).toBe("1234.56");
  });

  it("normaliza miles con coma y decimales con punto (US)", () => {
    expect(normalizeManualAmount("25,000")).toBe("25000");
    expect(normalizeManualAmount("1,500")).toBe("1500");
    expect(normalizeManualAmount("1,500,000.50")).toBe("1500000.50");
  });

  it("acepta coma decimal sola y punto decimal solo", () => {
    expect(normalizeManualAmount("25,50")).toBe("25.50");
    expect(normalizeManualAmount("0,01")).toBe("0.01");
    expect(normalizeManualAmount("25.50")).toBe("25.50");
  });

  it("ignora espacios de miles tecleados a mano", () => {
    expect(normalizeManualAmount("1 000 000")).toBe("1000000");
  });

  it("rechaza formas ambiguas o no positivas", () => {
    expect(normalizeManualAmount(null)).toBeNull();
    expect(normalizeManualAmount("")).toBeNull();
    expect(normalizeManualAmount("abc")).toBeNull();
    expect(normalizeManualAmount("0")).toBeNull();
    expect(normalizeManualAmount("-5")).toBeNull();
    expect(normalizeManualAmount("1.2.3")).toBeNull();
    expect(normalizeManualAmount("1.000.00")).toBeNull();
    expect(normalizeManualAmount("1.2345")).toBeNull();
  });

  it("rechaza un cero inicial en el agrupado de miles", () => {
    // A leading zero cannot start a thousands grouping in COP.
    expect(normalizeManualAmount("0.500")).toBeNull();
    expect(normalizeManualAmount("0.001")).toBeNull();
    expect(normalizeManualAmount("0,500")).toBeNull();
    expect(normalizeManualAmount("0.501")).toBeNull();
  });
});

// -- E7: Bogotá calendar boundaries independent of host timezone --
describe("Bogotá calendar boundaries", () => {
  const lateBogota = new Date("2026-10-01T02:30:00Z"); // 2026-09-30 21:30 Bogotá

  it("derives period ranges from the Bogotá calendar day", () => {
    expect(toPeriodRange({ kind: "month" }, lateBogota)).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
    });
    expect(toPeriodRange({ kind: "week" }, lateBogota)).toEqual({
      from: "2026-09-24",
      to: "2026-09-30",
    });
    expect(toPeriodRange({ kind: "quarter" }, lateBogota)).toEqual({
      from: "2026-07-01",
      to: "2026-09-30",
    });
    expect(toPeriodRange({ kind: "year" }, lateBogota)).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
    });
  });

  it("derives currentPeriodRange and trend buckets from the Bogotá calendar day", () => {
    expect(currentPeriodRange("day", lateBogota)).toEqual({
      from: "2026-09-30",
      to: "2026-09-30",
    });
    expect(currentPeriodRange("week", lateBogota)).toEqual({
      from: "2026-09-28",
      to: "2026-10-04",
    });
    expect(currentPeriodRange("month", lateBogota)).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
    });
    expect(currentPeriodRange("year", lateBogota)).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(trendBuckets("day", lateBogota).at(-1)).toMatchObject({
      key: "2026-09-30",
      from: "2026-09-30",
      to: "2026-09-30",
    });
    expect(trendBuckets("month", lateBogota).at(-1)).toMatchObject({
      key: "2026-09",
      from: "2026-09-01",
      to: "2026-09-30",
    });
  });
});

// -- todayInBogota: exact UTC midnight boundary (probe f7 fold) --
describe("todayInBogota (borde UTC medianoche)", () => {
  it("permanece en la fecha local de Bogotá alrededor de la medianoche UTC", () => {
    expect(todayInBogota(new Date("2026-09-24T02:00:00Z"))).toBe("2026-09-23");
    expect(todayInBogota(new Date("2026-09-24T04:59:59Z"))).toBe("2026-09-23");
    expect(todayInBogota(new Date("2026-09-24T05:00:00Z"))).toBe("2026-09-24");
    expect(todayInBogota(new Date("2026-09-24T23:59:59Z"))).toBe("2026-09-24");
  });
});

// -- PR-3 TRIANGULATE (bordes: custom inválido, february bisiesto) --
describe("puros PR-3 triangulate", () => {
  it("toPeriodRange rechaza custom inválido y february bisiesto", () => {
    const now = new Date(2024, 1, 15, 12, 0, 0); // 2024-02-15 bisiesto
    expect(toPeriodRange({ kind: "month" }, now)).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(() => toPeriodRange({ kind: "custom", from: "2026-13-01", to: "2026-09-01" }, now)).toThrow();
    expect(() => toPeriodRange({ kind: "custom" }, now)).toThrow();
    expect(toPeriodRange({ kind: "quarter" }, new Date(2026, 0, 10))).toEqual({
      from: "2026-01-01",
      to: "2026-03-31",
    });
  });
});

// -- W3: tendencia por categoría (buckets puros, sin reloj real) --
describe("trendBuckets", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026

  it("expone el orden de periodos y el N fijo por periodo (14/8/12/5)", () => {
    expect(TREND_PERIODS).toEqual(["day", "week", "month", "year"]);
    expect(TREND_BUCKETS).toEqual({ day: 14, week: 8, month: 12, year: 5 });
    expect(trendBuckets("day", now)).toHaveLength(14);
    expect(trendBuckets("week", now)).toHaveLength(8);
    expect(trendBuckets("month", now)).toHaveLength(12);
    expect(trendBuckets("year", now)).toHaveLength(5);
  });

  it("emite de más viejo a más nuevo y el último bucket es la unidad en curso", () => {
    const days = trendBuckets("day", now);
    expect(days[0]).toMatchObject({ key: "2026-09-20", from: "2026-09-20", to: "2026-09-20" });
    expect(days[13]).toMatchObject({ key: "2026-10-03", from: "2026-10-03", to: "2026-10-03" });
    expect(days[13].label).toBe("3 oct");

    const weeks = trendBuckets("week", now);
    expect(weeks[0]).toMatchObject({ from: "2026-08-10", to: "2026-08-16" });
    expect(weeks[7]).toMatchObject({ key: "2026-W40", from: "2026-09-28", to: "2026-10-04" });
    expect(weeks[7].label).toMatch(/^sem 28 se/);

    const months = trendBuckets("month", now);
    expect(months[0]).toMatchObject({ key: "2025-11", from: "2025-11-01", to: "2025-11-30" });
    expect(months[11]).toMatchObject({ key: "2026-10", from: "2026-10-01", to: "2026-10-31" });
    expect(months[11].label).toBe("oct 26");

    const years = trendBuckets("year", now);
    expect(years[0]).toMatchObject({ key: "2022", from: "2022-01-01", to: "2022-12-31" });
    expect(years[4]).toMatchObject({ key: "2026", from: "2026-01-01", to: "2026-12-31" });
    expect(years[4].label).toBe("2026");
  });

  it("respeta el override de buckets", () => {
    expect(trendBuckets("day", now, 3).map((b) => b.key)).toEqual([
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
    ]);
  });

  it("usa semanas que arrancan en lunes (el domingo cierra su lunes)", () => {
    const weeks = trendBuckets("week", now);
    expect(weeks[6].to).toBe("2026-09-27");
    expect(weeks[7].from).toBe("2026-09-28");
  });
});

function trendMovement(overrides: Partial<MovementWire> = {}): MovementWire {
  return {
    id: "m1",
    direction: "expense",
    amount: "100.00",
    occurred_on: "2026-10-03",
    description: null,
    account_id: "a1",
    category_id: "c1",
    ...overrides,
  };
}

const TREND_ACCOUNTS = new Map([
  ["a1", "COP"],
  ["usd1", "USD"],
]);

const TREND_BASE = {
  categoryId: "c1",
  currencyByAccountId: TREND_ACCOUNTS,
  userCurrency: "COP",
} as const;

describe("toCategoryTrend", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026

  it("devuelve siempre N buckets y deja los vacíos en 0/0", () => {
    const buckets = toCategoryTrend([trendMovement()], { ...TREND_BASE, period: "day", now });
    expect(buckets).toHaveLength(14);
    expect(buckets[13]).toMatchObject({ bucket: "2026-10-03", expense: 100, income: 0 });
    expect(buckets.slice(0, 13).every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("acumula gasto e ingreso por separado en el mismo bucket (nunca netea)", () => {
    const buckets = toCategoryTrend(
      [
        trendMovement({ id: "e1", direction: "expense", amount: "25000.00" }),
        trendMovement({ id: "i1", direction: "income", amount: "40000.00" }),
      ],
      { ...TREND_BASE, period: "day", now },
    );
    expect(buckets[13]).toMatchObject({ expense: 25000, income: 40000 });
    expect(Object.keys(buckets[13]).sort()).toEqual(["bucket", "expense", "income", "label"]);
  });

  it("excluye movimientos de cuentas en otra moneda (sin convertir)", () => {
    const buckets = toCategoryTrend([trendMovement({ account_id: "usd1", amount: "999.00" })], {
      ...TREND_BASE,
      period: "day",
      now,
    });
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("excluye otras categorías, sin categoría y movimientos fuera de rango", () => {
    const buckets = toCategoryTrend(
      [
        trendMovement({ id: "x", category_id: "c2", amount: "555.00" }),
        trendMovement({ id: "z", category_id: null, amount: "666.00" }),
        trendMovement({ id: "y", occurred_on: "2026-09-19", amount: "777.00" }),
      ],
      { ...TREND_BASE, period: "day", now },
    );
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("incluye los bordes from/to exactos y excluye el día anterior", () => {
    const buckets = toCategoryTrend(
      [
        trendMovement({ id: "b1", occurred_on: "2026-09-20", amount: "10.00" }),
        trendMovement({ id: "b2", occurred_on: "2026-10-03", amount: "20.00" }),
        trendMovement({ id: "b3", occurred_on: "2026-09-19", amount: "30.00" }),
      ],
      { ...TREND_BASE, period: "day", now },
    );
    expect(buckets[0].expense).toBe(10);
    expect(buckets[13].expense).toBe(20);
    expect(buckets.reduce((sum, b) => sum + b.expense, 0)).toBe(30);
  });

  it("asigna la semana por lunes (el domingo cae en la semana de su lunes)", () => {
    const buckets = toCategoryTrend(
      [
        trendMovement({ id: "w1", occurred_on: "2026-10-04", amount: "40.00" }),
        trendMovement({ id: "w2", occurred_on: "2026-09-27", amount: "60.00" }),
      ],
      { ...TREND_BASE, period: "week", now },
    );
    expect(buckets[7].expense).toBe(40);
    expect(buckets[6].expense).toBe(60);
  });

  it("no desplaza el día por parsear la fecha como UTC (primero del mes)", () => {
    const buckets = toCategoryTrend(
      [trendMovement({ occurred_on: "2026-10-01", amount: "500.00" })],
      { ...TREND_BASE, period: "month", now },
    );
    expect(buckets[11]).toMatchObject({ bucket: "2026-10", expense: 500 });
    expect(buckets[10].expense).toBe(0);
  });

  it("tolera payload indefinido o vacío y mantiene los N buckets en cero", () => {
    const years = toCategoryTrend(undefined, { ...TREND_BASE, period: "year", now });
    expect(years).toHaveLength(5);
    expect(years.every((b) => b.expense === 0 && b.income === 0)).toBe(true);

    const weeks = toCategoryTrend([], { ...TREND_BASE, period: "week", now, buckets: 2 });
    expect(weeks.map((b) => b.bucket)).toEqual(["2026-W39", "2026-W40"]);
  });
});

// -- W4: tendencia por cuenta (molde de toCategoryTrend, filtro account_id) --
describe("toAccountTrend", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026
  // a2 shares the user currency: only the account filter can exclude it.
  const accounts = new Map([
    ["a1", "COP"],
    ["a2", "COP"],
    ["usd1", "USD"],
  ]);
  const base = {
    accountId: "a1",
    currencyByAccountId: accounts,
    userCurrency: "COP",
  } as const;

  it("devuelve siempre N buckets y deja los vacíos en 0/0", () => {
    const buckets = toAccountTrend([trendMovement()], { ...base, period: "day", now });
    expect(buckets).toHaveLength(14);
    expect(buckets[13]).toMatchObject({ bucket: "2026-10-03", expense: 100, income: 0 });
    expect(buckets.slice(0, 13).every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("filtra la cuenta exacta: excluye movimientos de otras cuentas", () => {
    const buckets = toAccountTrend(
      [
        trendMovement({ id: "mine", account_id: "a1", amount: "100.00" }),
        trendMovement({ id: "other", account_id: "a2", amount: "999.00" }),
        trendMovement({ id: "other-income", account_id: "a2", direction: "income", amount: "888.00" }),
      ],
      { ...base, period: "day", now },
    );
    expect(buckets[13]).toMatchObject({ expense: 100, income: 0 });
    expect(buckets.reduce((sum, b) => sum + b.expense + b.income, 0)).toBe(100);
  });

  it("acumula gasto e ingreso por separado en el mismo bucket (nunca netea)", () => {
    const buckets = toAccountTrend(
      [
        trendMovement({ id: "e1", direction: "expense", amount: "25000.00" }),
        trendMovement({ id: "i1", direction: "income", amount: "40000.00" }),
      ],
      { ...base, period: "day", now },
    );
    expect(buckets[13]).toMatchObject({ expense: 25000, income: 40000 });
    expect(Object.keys(buckets[13]).sort()).toEqual(["bucket", "expense", "income", "label"]);
  });

  it("excluye transferencias: no son gasto ni ingreso de ninguna cuenta", () => {
    const buckets = toAccountTrend(
      [
        trendMovement({ id: "t1", direction: "transfer", amount: "999.00", transfer_account_id: "a2" }),
        trendMovement({ id: "t2", direction: "transfer", account_id: "a2", amount: "777.00", transfer_account_id: "a1" }),
      ],
      { ...base, period: "day", now },
    );
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("aplica la regla de una sola moneda de toCategoryTrend (sin convertir)", () => {
    const usd = toAccountTrend(
      [trendMovement({ id: "usd", account_id: "usd1", amount: "999.00" })],
      { ...base, accountId: "usd1", period: "day", now },
    );
    expect(usd.every((b) => b.expense === 0 && b.income === 0)).toBe(true);

    const unknown = toAccountTrend(
      [trendMovement({ id: "ghost", account_id: "ghost", amount: "555.00" })],
      { ...base, accountId: "ghost", period: "day", now },
    );
    expect(unknown.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("no desplaza el día por parsear la fecha como UTC (primero del mes)", () => {
    const buckets = toAccountTrend(
      [trendMovement({ occurred_on: "2026-10-01", amount: "500.00" })],
      { ...base, period: "month", now },
    );
    expect(buckets[11]).toMatchObject({ bucket: "2026-10", expense: 500 });
    expect(buckets[10].expense).toBe(0);
  });

  it("tolera payload indefinido o vacío y mantiene los N buckets en cero", () => {
    const years = toAccountTrend(undefined, { ...base, period: "year", now });
    expect(years).toHaveLength(5);
    expect(years.every((b) => b.expense === 0 && b.income === 0)).toBe(true);

    const weeks = toAccountTrend([], { ...base, period: "week", now, buckets: 2 });
    expect(weeks.map((b) => b.bucket)).toEqual(["2026-W39", "2026-W40"]);
  });
});

// -- W2: tendencia total sin categoría (reusa trendBuckets, nunca netea) --
describe("toTotalTrend", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026
  const totalsBase = { currencyByAccountId: TREND_ACCOUNTS, userCurrency: "COP" } as const;

  it("devuelve siempre N buckets por periodo, de más viejo a más nuevo", () => {
    const counts: Array<["day" | "week" | "month" | "year", number]> = [
      ["day", 14],
      ["week", 8],
      ["month", 12],
      ["year", 5],
    ];
    for (const [period, count] of counts) {
      const buckets = toTotalTrend([], { ...totalsBase, period, now });
      expect(buckets).toHaveLength(count);
      expect(buckets.map((b) => b.bucket)).toEqual(
        trendBuckets(period, now).map((w) => w.key),
      );
    }
    expect(toTotalTrend([], { ...totalsBase, period: "day", now })[13].bucket).toBe("2026-10-03");
    expect(toTotalTrend([], { ...totalsBase, period: "month", now })[0].bucket).toBe("2025-11");
    expect(toTotalTrend([], { ...totalsBase, period: "year", now })[4].bucket).toBe("2026");
  });

  it("suma gasto e ingreso por separado en el mismo bucket (nunca netea)", () => {
    const buckets = toTotalTrend(
      [
        trendMovement({ id: "e1", direction: "expense", amount: "100.00" }),
        trendMovement({ id: "i1", direction: "income", amount: "20.00" }),
      ],
      { ...totalsBase, period: "day", now },
    );
    expect(buckets[13]).toMatchObject({ bucket: "2026-10-03", expense: 100, income: 20 });
    expect(Object.keys(buckets[13]).sort()).toEqual(["bucket", "expense", "income", "label"]);
  });

  it("incluye movimientos sin categoría (category_id null)", () => {
    const buckets = toTotalTrend(
      [trendMovement({ id: "z", category_id: null, amount: "666.00" })],
      { ...totalsBase, period: "day", now },
    );
    expect(buckets[13].expense).toBe(666);
  });

  // FIX de corrección monetaria: antes una cuenta ausente del mapa caía al
  // fallback de moneda del usuario; ahora se excluye igual que una cuenta en
  // otra moneda (las archivadas salen de /accounts pero siguen en /movements).
  it("excluye movimientos de cuentas en otra moneda y de cuentas ausentes del mapa", () => {
    const buckets = toTotalTrend(
      [
        trendMovement({ id: "usd", account_id: "usd1", amount: "999.00" }),
        trendMovement({ id: "missing", account_id: "a9", amount: "111.00" }),
      ],
      { ...totalsBase, period: "day", now },
    );
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("excluye movimientos fuera de rango y deja los buckets vacíos en 0/0", () => {
    const buckets = toTotalTrend(
      [trendMovement({ occurred_on: "2026-09-19", amount: "777.00" })],
      { ...totalsBase, period: "day", now },
    );
    expect(buckets).toHaveLength(14);
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  it("tolera payload indefinido y respeta el override de buckets", () => {
    const empty = toTotalTrend(undefined, { ...totalsBase, period: "year", now });
    expect(empty).toHaveLength(5);
    expect(empty.every((b) => b.expense === 0 && b.income === 0)).toBe(true);

    const overridden = toTotalTrend([], { ...totalsBase, period: "day", now, buckets: 3 });
    expect(overridden.map((b) => b.bucket)).toEqual(["2026-10-01", "2026-10-02", "2026-10-03"]);
  });
});

// -- W3: pastel de gasto por categoría del periodo actual (puros, sin fetch) --
describe("currentPeriodRange", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026

  it("día = solo hoy", () => {
    expect(currentPeriodRange("day", now)).toEqual({ from: "2026-10-03", to: "2026-10-03" });
  });

  // Decisión del owner (JD-B-001): «Semana» significa una sola cosa en la
  // página; el pastel usa la misma semana ISO lunes–domingo que el trend.
  it("semana = la semana ISO en curso, lunes a domingo, igual que el bucket actual del trend", () => {
    expect(currentPeriodRange("week", now)).toEqual({ from: "2026-09-28", to: "2026-10-04" });
    const currentWeek = trendBuckets("week", now)[TREND_BUCKETS.week - 1];
    expect(currentPeriodRange("week", now)).toEqual({
      from: currentWeek.from,
      to: currentWeek.to,
    });
  });

  it("mes = mes natural actual completo", () => {
    expect(currentPeriodRange("month", now)).toEqual({ from: "2026-10-01", to: "2026-10-31" });
  });

  it("año = año natural actual completo", () => {
    expect(currentPeriodRange("year", now)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
  });

  it("no desplaza el día por UTC (semana que cruza de mes y febrero bisiesto)", () => {
    const firstOfMarch = new Date("2026-03-02T05:30:00Z"); // lunes 2 de marzo, 00:30 Bogotá
    expect(currentPeriodRange("week", firstOfMarch)).toEqual({
      from: "2026-03-02",
      to: "2026-03-08",
    });
    // A las 21:00 del domingo 1 en Bogotá UTC ya es lunes 2: manda Bogotá.
    expect(currentPeriodRange("week", new Date("2026-03-02T02:00:00Z"))).toEqual({
      from: "2026-02-23",
      to: "2026-03-01",
    });
    expect(currentPeriodRange("month", new Date("2024-02-16T04:59:00Z"))).toEqual({
      from: "2024-02-01",
      to: "2024-02-29",
    });
    expect(currentPeriodRange("week", new Date("2026-01-02T17:00:00Z"))).toEqual({
      from: "2025-12-29",
      to: "2026-01-04",
    });
  });
});

function financeCategory(id: string, name: string): CategoryWire {
  return {
    id,
    kind: "finance",
    name,
    is_archived: false,
  };
}

describe("toExpenseByCategory", () => {
  const RANGE = { from: "2026-10-01", to: "2026-10-31" };
  const CATEGORIES = [
    financeCategory("c1", "Comida"),
    financeCategory("c2", "Transporte"),
    financeCategory("c3", "Ocio"),
  ];
  const base = {
    range: RANGE,
    categories: CATEGORIES,
    currencyByAccountId: TREND_ACCOUNTS,
    userCurrency: "COP",
  } as const;

  it("agrupa solo gastos por id persistido y ordena de mayor a menor", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "m1", category_id: "c2", amount: "50.00" }),
        trendMovement({ id: "m2", category_id: "c1", amount: "300.00" }),
        trendMovement({ id: "m3", category_id: "c1", amount: "200.00" }),
      ],
      base,
    );
    expect(slices).toEqual([
      { categoryId: "c1", name: "Comida", value: 500 },
      { categoryId: "c2", name: "Transporte", value: 50 },
    ]);
  });

  it("excluye ingresos aunque compartan categoría", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "e1", direction: "expense", amount: "100.00" }),
        trendMovement({ id: "i1", direction: "income", amount: "900.00" }),
      ],
      base,
    );
    expect(slices).toEqual([{ categoryId: "c1", name: "Comida", value: 100 }]);
  });

  it("excluye category_id null sin crear un bucket «sin categoría»", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "n1", category_id: null, amount: "777.00" }),
        trendMovement({ id: "m1", category_id: "c1", amount: "10.00" }),
      ],
      base,
    );
    expect(slices).toEqual([{ categoryId: "c1", name: "Comida", value: 10 }]);
  });

  it("excluye ids ausentes de la lista persistida (solo locales o desconocidos)", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "l1", category_id: "local-only", amount: "999.00" }),
        trendMovement({ id: "m1", category_id: "c1", amount: "20.00" }),
      ],
      base,
    );
    expect(slices).toEqual([{ categoryId: "c1", name: "Comida", value: 20 }]);
    expect(toExpenseByCategory([trendMovement({ category_id: "local-only" })], base)).toEqual([]);
  });

  it("incluye los bordes from/to exactos y excluye el día anterior y el posterior", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "before", occurred_on: "2026-09-30", amount: "1.00" }),
        trendMovement({ id: "from", occurred_on: "2026-10-01", amount: "2.00" }),
        trendMovement({ id: "to", occurred_on: "2026-10-31", amount: "3.00" }),
        trendMovement({ id: "after", occurred_on: "2026-11-01", amount: "4.00" }),
      ],
      base,
    );
    expect(slices).toEqual([{ categoryId: "c1", name: "Comida", value: 5 }]);
  });

  // FIX de corrección monetaria: la cuenta ausente del mapa ya no cae al
  // fallback de moneda del usuario; se excluye y nunca se convierte.
  it("excluye cuentas en otra moneda y cuentas ausentes del mapa", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "usd", account_id: "usd1", amount: "999.00" }),
        trendMovement({ id: "missing", account_id: "a9", amount: "111.00" }),
      ],
      base,
    );
    expect(slices).toEqual([]);
  });

  it("descarta los totales en cero (incluso si netean a cero)", () => {
    const slices = toExpenseByCategory(
      [
        trendMovement({ id: "zero", category_id: "c2", amount: "0.00" }),
        trendMovement({ id: "pos", amount: "100.00" }),
        trendMovement({ id: "neg", amount: "-100.00" }),
        trendMovement({ id: "real", category_id: "c3", amount: "250.00" }),
      ],
      base,
    );
    expect(slices).toEqual([{ categoryId: "c3", name: "Ocio", value: 250 }]);
  });

  it("tolera movimientos o categorías nulos o indefinidos", () => {
    expect(toExpenseByCategory(undefined, base)).toEqual([]);
    expect(toExpenseByCategory([trendMovement()], { ...base, categories: null })).toEqual([]);
    expect(toExpenseByCategory([trendMovement()], { ...base, categories: undefined })).toEqual([]);
  });
});

// -- FIX de corrección monetaria: cuenta ausente del mapa se excluye --
// Una cuenta archivada desaparece de `GET /accounts` pero sus movimientos
// siguen en `GET /movements`, así que el mapa queda sin su moneda: sus montos
// ya no pueden asumirse en la moneda del usuario (antes se sumaban a los
// totales y a las tendencias). La cobertura de `toCategoryMovementTotals`
// vive aquí porque `lib/finance/movements.test.ts` queda fuera del alcance de
// este fix.
describe("regla de una sola moneda: cuenta ausente del mapa excluida", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026
  const rows = [
    trendMovement({ id: "cop-gasto", account_id: "a1", amount: "10.00" }),
    trendMovement({ id: "cop-ingreso", account_id: "a1", direction: "income", amount: "20.00" }),
    trendMovement({ id: "usd-gasto", account_id: "usd1", amount: "1000.00" }),
    trendMovement({ id: "ausente-gasto", account_id: "a9", amount: "10000.00" }),
    trendMovement({
      id: "ausente-ingreso",
      account_id: "a9",
      direction: "income",
      amount: "20000.00",
    }),
  ];

  it("toCategoryMovementTotals cuenta solo la cuenta conocida en la moneda del usuario", () => {
    expect(toCategoryMovementTotals(rows, TREND_ACCOUNTS, "COP", "c1")).toEqual({
      expense: 10,
      income: 20,
    });
  });

  it("toCategoryTrend cuenta solo la cuenta conocida en la moneda del usuario", () => {
    const buckets = toCategoryTrend(rows, { ...TREND_BASE, period: "day", now });
    expect(buckets[13]).toMatchObject({ expense: 10, income: 20 });
  });

  it("toTotalTrend cuenta solo la cuenta conocida en la moneda del usuario", () => {
    const buckets = toTotalTrend(rows, {
      currencyByAccountId: TREND_ACCOUNTS,
      userCurrency: "COP",
      period: "day",
      now,
    });
    expect(buckets[13]).toMatchObject({ expense: 10, income: 20 });
  });

  it("toExpenseByCategory cuenta solo la cuenta conocida en la moneda del usuario", () => {
    expect(
      toExpenseByCategory(rows, {
        range: { from: "2026-10-03", to: "2026-10-03" },
        categories: [financeCategory("c1", "Comida")],
        currencyByAccountId: TREND_ACCOUNTS,
        userCurrency: "COP",
      }),
    ).toEqual([{ categoryId: "c1", name: "Comida", value: 10 }]);
  });
});

// -- W2 D2.6: una transferencia nunca entra a un agregado de dinero --
describe("transferencias excluidas de los agregados", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026
  const pieBase = {
    range: { from: "2026-10-03", to: "2026-10-03" },
    categories: [financeCategory("c1", "Comida")],
    currencyByAccountId: TREND_ACCOUNTS,
    userCurrency: "COP",
  };
  const copTransfer = trendMovement({
    id: "t1",
    direction: "transfer",
    category_id: "c1",
    account_id: "a1",
    transfer_account_id: "a2",
    amount: "500.00",
  });

  // D2.6 #2: sin la exclusión, la transferencia cae en la serie `ingreso`.
  it("toCategoryTrend no crea un punto de ingreso con una transferencia", () => {
    const buckets = toCategoryTrend(
      [copTransfer, trendMovement({ id: "i1", direction: "income", amount: "50.00" })],
      { ...TREND_BASE, period: "day", now },
    );
    expect(buckets[13]).toMatchObject({ expense: 0, income: 50 });
  });

  // D2.6 #3: un periodo solo con transferencias queda vacío (0/0), nunca inflado.
  it("toTotalTrend deja los buckets en 0/0 si el periodo solo tiene transferencias", () => {
    const buckets = toTotalTrend([copTransfer], {
      currencyByAccountId: TREND_ACCOUNTS,
      userCurrency: "COP",
      period: "day",
      now,
    });
    expect(buckets.every((b) => b.expense === 0 && b.income === 0)).toBe(true);
  });

  // D2.6 #4: el pastel excluye por gasto, pero la transferencia se salta
  // explícitamente aunque lleve una categoría persistida.
  it("toExpenseByCategory no agrega una rebanada por una transferencia", () => {
    const slices = toExpenseByCategory(
      [copTransfer, trendMovement({ id: "e1", category_id: "c1", amount: "100.00" })],
      pieBase,
    );
    expect(slices).toEqual([{ categoryId: "c1", name: "Comida", value: 100 }]);
  });

  it("excluye una transferencia entre cuentas que no están en la moneda del usuario (punto 8)", () => {
    const usdTransfer = trendMovement({
      id: "t-usd",
      direction: "transfer",
      category_id: "c1",
      account_id: "usd1",
      transfer_account_id: "a1",
      amount: "999.00",
    });
    expect(toCategoryMovementTotals([usdTransfer], TREND_ACCOUNTS, "COP", "c1")).toEqual({
      expense: 0,
      income: 0,
    });
    expect(
      toCategoryTrend([usdTransfer], { ...TREND_BASE, period: "day", now }).every(
        (b) => b.expense === 0 && b.income === 0,
      ),
    ).toBe(true);
    expect(
      toTotalTrend([usdTransfer], {
        currencyByAccountId: TREND_ACCOUNTS,
        userCurrency: "COP",
        period: "day",
        now,
      }).every((b) => b.expense === 0 && b.income === 0),
    ).toBe(true);
    expect(toExpenseByCategory([usdTransfer], pieBase)).toEqual([]);
  });
});

// -- T2 RED: trendRange cubre exactamente los buckets que trendBuckets dibuja --
describe("trendRange (T2)", () => {
  const now = new Date(2026, 9, 3, 12, 0, 0); // sábado 3 de octubre de 2026

  it("devuelve la ventana exacta primer-from/último-to para los cuatro periodos", () => {
    expect(trendRange("day", now)).toEqual({ from: "2026-09-20", to: "2026-10-03" });
    expect(trendRange("week", now)).toEqual({ from: "2026-08-10", to: "2026-10-04" });
    expect(trendRange("month", now)).toEqual({ from: "2025-11-01", to: "2026-10-31" });
    expect(trendRange("year", now)).toEqual({ from: "2022-01-01", to: "2026-12-31" });
  });

  it("se mantiene consistente con trendBuckets (ningún bucket fuera del rango)", () => {
    for (const period of TREND_PERIODS) {
      const range = trendRange(period, now);
      const buckets = trendBuckets(period, now);
      expect(range.from).toBe(buckets[0].from);
      expect(range.to).toBe(buckets[buckets.length - 1].to);
      for (const bucket of buckets) {
        expect(bucket.from >= range.from && bucket.to <= range.to).toBe(true);
      }
    }
  });

  it("respeta el override de buckets", () => {
    expect(trendRange("day", now, 3)).toEqual({ from: "2026-10-01", to: "2026-10-03" });
  });
});

// -- T2 RED: clave de rango + hook inactivo con rango null --
describe("movementsRangeKey (T2)", () => {
  it("construye una clave string con ambas cotas", () => {
    expect(movementsRangeKey({ from: "2026-10-01", to: "2026-10-31" })).toBe(
      "finance/movements:2026-10-01:2026-10-31",
    );
  });

  it("es null cuando el rango es null o está invertido", () => {
    expect(movementsRangeKey(null)).toBeNull();
    expect(movementsRangeKey(undefined)).toBeNull();
    expect(movementsRangeKey({ from: "2026-10-31", to: "2026-10-01" })).toBeNull();
  });

  it("useMovementsRange queda inactivo cuando el rango es null", async () => {
    const { result } = renderHook(() => useMovementsRange(null), {
      wrapper: ({ children }) =>
        h(SWRConfig, { value: { provider: () => new Map(), dedupingInterval: 0 } }, children),
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
  });
});

describe("toSummaryIncomeSlices (toggle Gastos/Ingresos)", () => {
  const categories: CategoryWire[] = [
    { id: "c1", kind: "finance", name: "Sueldo", is_archived: false },
    { id: "c2", kind: "finance", name: "Freelance", is_archived: false },
  ];
  // c2 keeps a positive income so the descending assertion can see two rows;
  // c3 is intentionally absent from `categories` (local-only id).

  const summary = {
    totals: { expense: "0.00", income: "0.00", count: 0 },
    by_account: [],
    by_category: [
      { category_id: "c1", expense: "999.00", income: "100.00" },
      { category_id: "c2", expense: "50.00", income: "300.00" },
      { category_id: "c3", expense: "0.00", income: "700.00" },
    ],
    buckets: [],
    recent: [],
    recent_total: 0,
  } as MovementSummaryWire;

  it("toma el income de cada categoría persistida, descarta ceros y ordena descendente", () => {
    expect(toSummaryIncomeSlices(summary, categories)).toEqual([
      { categoryId: "c2", name: "Freelance", value: 300 },
      { categoryId: "c1", name: "Sueldo", value: 100 },
    ]);
  });

  it("nunca mezcla el gasto de la misma categoría", () => {
    const onlyExpense = {
      ...summary,
      by_category: [{ category_id: "c1", expense: "420.00", income: "0.00" }],
    } as MovementSummaryWire;
    expect(toSummaryIncomeSlices(onlyExpense, categories)).toEqual([]);
  });

  it("el helper de gastos conserva su contrato tras compartir la implementación", () => {
    expect(toSummaryExpenseSlices(summary, categories)).toEqual([
      { categoryId: "c1", name: "Sueldo", value: 999 },
      { categoryId: "c2", name: "Freelance", value: 50 },
    ]);
  });
});

/**
 * S9 seam: count real `Intl.DateTimeFormat` constructions without exposing the
 * module-level cache, so a regression to per-call construction fails loudly.
 */
function countDateFormatConstructions(): { calls: () => number; restore: () => void } {
  const Original = Intl.DateTimeFormat;
  const spy = vi.spyOn(Intl, "DateTimeFormat");
  let calls = 0;
  function construct(locale?: string | string[], options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
    calls += 1;
    return new Original(locale, options);
  }
  spy.mockImplementation(construct as unknown as typeof Intl.DateTimeFormat);
  return { calls: () => calls, restore: () => spy.mockRestore() };
}

describe("Intl formatter reuse (S9)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses the single América/Bogotá formatter for todayInBogota", () => {
    const counter = countDateFormatConstructions();
    todayInBogota(new Date("2026-09-24T02:00:00Z")); // warm the fixed-locale cache
    const before = counter.calls();
    expect(todayInBogota(new Date("2026-09-25T02:00:00Z"))).toBe("2026-09-24");
    expect(todayInBogota(new Date("2026-09-24T05:00:00Z"))).toBe("2026-09-24");
    expect(counter.calls()).toBe(before);
    counter.restore();
  });

  it("constructs one formatter per movement-date locale and reuses it", () => {
    const counter = countDateFormatConstructions();
    const first = formatMovementDate("2026-09-24", "it-IT");
    expect(counter.calls()).toBe(1);
    expect(formatMovementDate("2026-09-25", "it-IT")).not.toBe("2026-09-25");
    expect(counter.calls()).toBe(1);
    formatMovementDate("2026-09-24", "fr-FR");
    expect(counter.calls()).toBe(2);
    expect(formatMovementDate("2026-09-24", "it-IT")).toBe(first);
    expect(counter.calls()).toBe(2);
    counter.restore();
  });

  it("keeps unparseable movement dates passing through without a new formatter", () => {
    const counter = countDateFormatConstructions();
    formatMovementDate("2026-09-24", "pt-PT");
    const before = counter.calls();
    expect(formatMovementDate("24/09/2026", "pt-PT")).toBe("24/09/2026");
    expect(counter.calls()).toBe(before);
    counter.restore();
  });
});
