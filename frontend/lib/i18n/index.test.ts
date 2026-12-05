/**
 * S9 caching contracts for `lib/i18n/index.ts`.
 *
 * The behavioral `chartToken`/`formatMonth` assertions (trimming, missing
 * token, invalid month keys, copy) live in `i18n.test.ts`; this file only
 * covers the memoization seams added by S9 so both concerns stay readable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chartToken, formatMonth } from "./index";

/** Constructor seam: count real formatter builds without exposing the module's
 * private cache. A plain function is used so `new` works through the spy. */
function countDateFormatConstructions(): { calls: () => number; restore: () => void } {
  const Original = Intl.DateTimeFormat;
  const spy = vi.spyOn(Intl, "DateTimeFormat");
  let calls = 0;
  function construct(
    locale?: string | string[],
    options?: Intl.DateTimeFormatOptions,
  ): Intl.DateTimeFormat {
    calls += 1;
    return new Original(locale, options);
  }
  spy.mockImplementation(construct as unknown as typeof Intl.DateTimeFormat);
  return { calls: () => calls, restore: () => spy.mockRestore() };
}

describe("formatMonth formatter reuse (S9)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("constructs one formatter per locale and reuses it", () => {
    const counter = countDateFormatConstructions();

    const first = formatMonth("2026-09", "nl-NL");
    expect(counter.calls()).toBe(1);
    expect(first).toContain("2026");
    expect(formatMonth("2026-10", "nl-NL")).toContain("2026");
    expect(counter.calls()).toBe(1);
    formatMonth("2026-09", "it-IT");
    expect(counter.calls()).toBe(2);
    expect(formatMonth("2026-09", "nl-NL")).toBe(first);
    expect(counter.calls()).toBe(2);
    counter.restore();
  });

  it("returns invalid keys untouched without constructing a formatter", () => {
    const counter = countDateFormatConstructions();

    expect(formatMonth("not-a-month")).toBe("not-a-month");
    expect(formatMonth("2026-13")).toBe("2026-13");
    expect(counter.calls()).toBe(0);
    counter.restore();
  });
});

// -- chartToken: one computed-style snapshot per root theme signature --

const TOKENS: Record<string, { dark: string; light: string }> = {
  "--color-flow": { dark: "#22c55e", light: "#16a34a" },
  "--color-card": { dark: "#151a28", light: "#ffffff" },
  "--color-instrument": { dark: "#f8fafc", light: "#0f172a" },
};

let computedStyleReads = 0;
let theme: "dark" | "light" = "dark";
let run = 0;

function installComputedStyleStub(): void {
  vi.spyOn(window, "getComputedStyle").mockImplementation((() => {
    computedStyleReads += 1;
    return {
      getPropertyValue: (prop: string) => TOKENS[prop]?.[theme] ?? "",
    } as unknown as CSSStyleDeclaration;
  }) as typeof window.getComputedStyle);
}

describe("chartToken memoization (S9)", () => {
  beforeEach(() => {
    computedStyleReads = 0;
    theme = "dark";
    // A fresh root class per test is both isolation (the module-level cache
    // invalidates on root changes) and the same signal the app theme uses.
    run += 1;
    document.documentElement.className = `s9-${run}`;
    document.documentElement.removeAttribute("style");
    installComputedStyleStub();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
  });

  it("resolves the computed style once for repeated tokens in one theme", () => {
    expect(chartToken("--color-flow")).toBe("#22c55e");
    expect(chartToken("--color-card")).toBe("#151a28");
    expect(chartToken("--color-instrument")).toBe("#f8fafc");
    expect(computedStyleReads).toBe(1);
    // Repeated lookups reuse the snapshot instead of touching computed style.
    expect(chartToken("--color-flow")).toBe("#22c55e");
    expect(computedStyleReads).toBe(1);
  });

  it("re-reads the computed style when the root theme class changes", () => {
    expect(chartToken("--color-flow")).toBe("#22c55e");
    expect(computedStyleReads).toBe(1);

    theme = "light";
    document.documentElement.className = "light";
    expect(chartToken("--color-flow")).toBe("#16a34a");
    expect(chartToken("--color-card")).toBe("#ffffff");
    expect(computedStyleReads).toBe(2);

    theme = "dark";
    document.documentElement.className = "";
    expect(chartToken("--color-flow")).toBe("#22c55e");
    expect(computedStyleReads).toBe(3);
  });

  it("invalidates the snapshot when an inline token override changes", () => {
    expect(chartToken("--color-flow")).toBe("#22c55e");
    expect(computedStyleReads).toBe(1);

    document.documentElement.style.setProperty("--color-flow", "  blue  ");
    expect(chartToken("--color-flow")).toBe("#22c55e"); // stub still answers
    expect(computedStyleReads).toBe(2);
  });

  it("caches an unset token without extra computed-style reads", () => {
    expect(chartToken("--color-missing-token")).toBe("");
    expect(chartToken("--color-missing-token")).toBe("");
    expect(computedStyleReads).toBe(1);
  });

  it("stays safe when computed styles are unavailable (server render)", () => {
    vi.stubGlobal("getComputedStyle", undefined);
    try {
      expect(chartToken("--color-flow")).toBe("");
      expect(computedStyleReads).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
