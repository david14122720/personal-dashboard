import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmptyState from "./EmptyState";
import { chartTick, chartTok, chartTooltipStyle } from "./chartTheme";

// S3b: CategoryDonut/BalanceChart/SavingsChart/MonthlyExpensesChart/
// MonthCompareChart were deleted with the ledger; the surviving FlowChart was
// removed with the dead-code sweep (S2/T2), so this file keeps the live
// EmptyState coverage only.

describe("Recharts wrappers", () => {
  it("EmptyState announces itself as a live status", () => {
    render(<EmptyState title="Nothing pending" hint="All clear." />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Nothing pending");
    expect(status).toHaveTextContent("All clear.");
  });
});

// -- S9: chartTheme consumes the memoized chartToken snapshot --

const TOKENS: Record<string, { dark: string; light: string }> = {
  "--color-card": { dark: "#151a28", light: "#ffffff" },
  "--color-hair": { dark: "#1f273d", light: "#e2e8f0" },
  "--color-instrument": { dark: "#f8fafc", light: "#0f172a" },
  "--color-hull": { dark: "#1e293b", light: "#cbd5e1" },
};

let computedStyleReads = 0;
let theme: "dark" | "light" = "dark";
let run = 0;

describe("chart theme tokens (S9)", () => {
  beforeEach(() => {
    computedStyleReads = 0;
    theme = "dark";
    // Fresh root class per test: isolates the module-level token cache and
    // exercises the same invalidation seam the app theme uses.
    run += 1;
    document.documentElement.className = `charts-s9-${run}`;
    document.documentElement.removeAttribute("style");
    vi.spyOn(window, "getComputedStyle").mockImplementation((() => {
      computedStyleReads += 1;
      return {
        getPropertyValue: (prop: string) => TOKENS[prop]?.[theme] ?? "",
      } as unknown as CSSStyleDeclaration;
    }) as typeof window.getComputedStyle);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
  });

  it("shares one computed-style read across the tooltip and axis tokens", () => {
    const tooltip = chartTooltipStyle();
    expect(tooltip.backgroundColor).toBe("#151a28");
    expect(tooltip.border).toBe("1px solid #1f273d");
    expect(tooltip.color).toBe("#f8fafc");
    expect(chartTick().fill).toBe("#f8fafc");
    expect(chartTok("--color-hull")).toBe("#1e293b");
    expect(computedStyleReads).toBe(1);

    // A second render pass re-renders the same tokens without a new read.
    expect(chartTooltipStyle().backgroundColor).toBe("#151a28");
    expect(computedStyleReads).toBe(1);
  });

  it("picks up the light theme after the document root class changes", () => {
    expect(chartTok("--color-card")).toBe("#151a28");
    theme = "light";
    document.documentElement.className = "light";
    expect(chartTok("--color-card")).toBe("#ffffff");
    expect(chartTooltipStyle().border).toBe("1px solid #e2e8f0");
    expect(computedStyleReads).toBe(2);
  });

  it("keeps the var() fallback when a token cannot be resolved", () => {
    expect(chartTok("--color-missing-token")).toBe("var(--color-missing-token)");
  });
});
