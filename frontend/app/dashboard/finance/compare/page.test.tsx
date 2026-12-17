import { createElement as h } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { SWRConfig } from "swr";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/dashboard/finance/compare/",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    h("a", { href, ...rest }, children),
}));

import ComparePage from "./page";
import { trendBuckets, trendRange } from "@/lib/finance/finance";
import type { MovementWire } from "@/lib/api/finance";

process.env.NEXT_PUBLIC_API_URL = "http://test.local/api";

function movement(id: string, overrides: Partial<MovementWire> = {}): MovementWire {
  return {
    id,
    direction: "expense",
    amount: "100.00",
    occurred_on: "2026-09-24",
    description: null,
    account_id: "a1",
    category_id: "c1",
    ...overrides,
  };
}

const categoryUrls: string[] = [];
const movementUrls: string[] = [];
let meFetches = 0;

const server = setupServer(
  http.get("http://test.local/api/me", () => {
    meFetches += 1;
    return HttpResponse.json({ preferences: { currency_code: "COP", locale: "es-CO" } });
  }),
  http.get("http://test.local/api/categories", ({ request }) => {
    categoryUrls.push(request.url);
    return HttpResponse.json([
      { id: "c1", kind: "finance", name: "Comida", color: null, icon: null, is_archived: false, created_at: "2026-09-01T00:00:00Z" },
      { id: "c2", kind: "finance", name: "Sueldo", color: null, icon: null, is_archived: false, created_at: "2026-09-01T00:00:00Z" },
      { id: "c3", kind: "subscription", name: "Streaming", color: null, icon: null, is_archived: false, created_at: "2026-09-01T00:00:00Z" },
      { id: "c4", kind: "habit", name: "Ejercicio", color: null, icon: null, is_archived: false, created_at: "2026-09-01T00:00:00Z" },
      { id: "c5", kind: "finance", name: "Comida vieja", color: null, icon: null, is_archived: true, created_at: "2026-09-01T00:00:00Z" },
    ]);
  }),
  http.get("http://test.local/api/movements", ({ request }) => {
    movementUrls.push(request.url);
    return HttpResponse.json([
      movement("m1", { category_id: "c1", direction: "expense", amount: "100.00", account_id: "a1" }),
      movement("m2", { category_id: "c1", direction: "income", amount: "20.00", account_id: "a1" }),
      movement("m3", { category_id: "c1", direction: "expense", amount: "999.00", account_id: "a2" }),
      movement("m4", { category_id: "c2", direction: "expense", amount: "50.00", account_id: "a1" }),
    ]);
  }),
  http.get("http://test.local/api/accounts", () => {
    return HttpResponse.json([
      { id: "a1", name: "Principal", type: "bank", currency: "COP", balance: "100000.00" },
      { id: "a2", name: "Bolsillo USD", type: "bank", currency: "USD", balance: "10.00" },
    ]);
  }),
);

beforeAll(() => server.listen());
afterEach(() => {
  server.resetHandlers();
  categoryUrls.length = 0;
  movementUrls.length = 0;
  meFetches = 0;
});
afterAll(() => server.close());

function renderPage() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ComparePage />
    </SWRConfig>,
  );
}

async function pickCategories() {
  const selectA = await screen.findByLabelText("Categoría A");
  // The reads now mount under the gate, so the options arrive after the probe
  // answers; pick only once the picker has them (S2).
  await within(selectA).findByRole("option", { name: "Comida" });
  fireEvent.change(selectA, { target: { value: "c1" } });
  fireEvent.change(screen.getByLabelText("Categoría B"), { target: { value: "c2" } });
}

/** Axis labels of `period` buckets that are currently rendered as text. */
function renderedPeriodLabels(container: HTMLElement, period: "day" | "month") {
  const text = container.textContent ?? "";
  return trendBuckets(period).filter((window) => text.includes(window.label));
}

describe("compare page (movement split)", () => {
  it("costs one GET /api/me on a cold visit (S2)", async () => {
    renderPage();
    await screen.findByLabelText("Categoría A");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(meFetches).toBe(1);
  });

  it("warns when both picks are the same category", async () => {
    renderPage();
    const selectA = await screen.findByLabelText("Categoría A");
    await within(selectA).findByRole("option", { name: "Comida" });
    fireEvent.change(selectA, { target: { value: "c1" } });
    fireEvent.change(screen.getByLabelText("Categoría B"), { target: { value: "c1" } });
    expect(await screen.findByText("Elegí dos categorías distintas para compararlas.")).toBeInTheDocument();
  });

  it("renders one four-line chart labeling expense and income of both categories", async () => {
    renderPage();
    await pickCategories();
    expect(
      await screen.findByRole("img", { name: "Tendencia de gastos e ingresos" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByText("Gastos · Comida")).toBeInTheDocument();
    expect(screen.getByText("Ingresos · Comida")).toBeInTheDocument();
    expect(screen.getByText("Gastos · Sueldo")).toBeInTheDocument();
    expect(screen.getByText("Ingresos · Sueldo")).toBeInTheDocument();
    expect(screen.getByText("Volver a Finanzas")).toHaveAttribute("href", "/dashboard/finance/");
  });

  it("switches the shared chart bucket labels between Mes and Día", async () => {
    const { container } = renderPage();
    await pickCategories();
    await screen.findByRole("img", { name: "Tendencia de gastos e ingresos" }, { timeout: 5000 });

    expect(renderedPeriodLabels(container, "month")).toHaveLength(12);

    fireEvent.click(screen.getByRole("radio", { name: "Día" }));

    expect(screen.getByRole("radio", { name: "Día" })).toBeChecked();
    expect(renderedPeriodLabels(container, "day")).toHaveLength(14);
    expect(renderedPeriodLabels(container, "month")).toHaveLength(0);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
  });

  it("fetches one unfiltered category set and lists every kind together", async () => {
    renderPage();
    const selectA = await screen.findByLabelText("Categoría A");
    expect(await within(selectA).findByRole("option", { name: "Comida" })).toBeInTheDocument();
    expect(within(selectA).getByRole("option", { name: "Streaming" })).toBeInTheDocument();
    expect(within(selectA).getByRole("option", { name: "Ejercicio" })).toBeInTheDocument();
    expect(categoryUrls.length).toBeGreaterThan(0);
    for (const url of categoryUrls) {
      expect(new URL(url).searchParams.has("kind")).toBe(false);
    }
  });

  it("incluye categorías archivadas en los selectores y pide include_archived=true (S3)", async () => {
    renderPage();
    const selectA = await screen.findByLabelText("Categoría A");
    expect(await within(selectA).findByRole("option", { name: "Comida vieja" })).toBeInTheDocument();
    expect(within(screen.getByLabelText("Categoría B")).getByRole("option", { name: "Comida vieja" })).toBeInTheDocument();
    expect(categoryUrls.length).toBeGreaterThan(0);
    expect(
      categoryUrls.every(
        (url) => new URL(url).searchParams.get("include_archived") === "true",
      ),
    ).toBe(true);
  });

  it("no pide el ledger hasta que ambas categorías están elegidas (S1)", async () => {
    renderPage();
    const selectA = await screen.findByLabelText("Categoría A");
    // Sin las dos categorías no hay comparación: la ventana no se descarga.
    expect(movementUrls).toHaveLength(0);
    await within(selectA).findByRole("option", { name: "Comida" });
    fireEvent.change(selectA, { target: { value: "c1" } });
    expect(movementUrls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Categoría B"), { target: { value: "c2" } });
    await screen.findByRole("img", { name: "Tendencia de gastos e ingresos" }, { timeout: 5000 });
    expect(movementUrls.length).toBeGreaterThan(0);
  });

  it("pide su propia ventana trendRange(period) con from/to codificados (T2)", async () => {
    renderPage();
    await pickCategories();
    await screen.findByRole("img", { name: "Tendencia de gastos e ingresos" }, { timeout: 5000 });
    expect(movementUrls.length).toBeGreaterThan(0);
    const expectedMonth = trendRange("month");
    const urls = movementUrls.map((u) => new URL(u));
    expect(urls.map((u) => u.searchParams.get("from"))).toContain(expectedMonth.from);
    expect(urls.map((u) => u.searchParams.get("to"))).toContain(expectedMonth.to);

    fireEvent.click(screen.getByRole("radio", { name: "Día" }));
    await screen.findByRole("img", { name: "Tendencia de gastos e ingresos" }, { timeout: 5000 });
    const expectedDay = trendRange("day");
    const urlsAfter = movementUrls.map((u) => new URL(u));
    expect(urlsAfter.map((u) => u.searchParams.get("from"))).toContain(expectedDay.from);
    expect(urlsAfter.map((u) => u.searchParams.get("to"))).toContain(expectedDay.to);
  });
});
