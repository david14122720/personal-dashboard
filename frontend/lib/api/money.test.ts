import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMoney, toNumber } from "./money";

describe("toNumber (wire string → number boundary)", () => {
  it("coerces decimal strings to numbers", () => {
    expect(toNumber("123.45")).toBe(123.45);
    expect(toNumber("1500000.00")).toBe(1500000);
    expect(toNumber("-42.5")).toBe(-42.5);
  });

  it("passes finite numbers through", () => {
    expect(toNumber(7)).toBe(7);
    expect(toNumber(0)).toBe(0);
  });

  it("maps empty, null, undefined, and garbage to 0", () => {
    expect(toNumber("")).toBe(0);
    expect(toNumber(null)).toBe(0);
    expect(toNumber(undefined)).toBe(0);
    expect(toNumber("abc")).toBe(0);
    expect(toNumber(Number.NaN)).toBe(0);
    expect(toNumber(Infinity)).toBe(0);
  });
});

describe("formatMoney (locale/currency preferences)", () => {
  it("formats COP per es-CO without decimals", () => {
    const rendered = formatMoney("1500000.00", { locale: "es-CO", currency: "COP" });
    expect(rendered).toContain("1.500.000");
  });

  it("keeps decimals for non-COP currencies", () => {
    const rendered = formatMoney("123.45", { locale: "en-US", currency: "USD" });
    expect(rendered).toContain("123.45");
  });

  it("falls back to Spanish (es-CO/COP) when Intl throws", () => {
    const rendered = formatMoney("1500000.00", { locale: "xx-YY", currency: "XX1" });
    expect(rendered).toContain("1.500.000");
  });
});

/**
 * S9 seam: the formatter constructor itself. The module keeps its cache
 * private, so the test proxies `Intl.NumberFormat` and counts real
 * constructions instead of reaching into mutable internals.
 */
function countNumberFormatConstructions(): { calls: () => number; restore: () => void } {
  const Original = Intl.NumberFormat;
  const spy = vi.spyOn(Intl, "NumberFormat");
  let calls = 0;
  function construct(locale?: string | string[], options?: Intl.NumberFormatOptions): Intl.NumberFormat {
    calls += 1;
    return new Original(locale, options);
  }
  spy.mockImplementation(construct as unknown as typeof Intl.NumberFormat);
  return { calls: () => calls, restore: () => spy.mockRestore() };
}

describe("formatMoney formatter reuse (S9)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("constructs one formatter per locale+currency and reuses it", () => {
    const counter = countNumberFormatConstructions();
    expect(formatMoney("10.00", { locale: "de-DE", currency: "EUR" })).toContain("10,00");
    expect(counter.calls()).toBe(1);
    expect(formatMoney("20.50", { locale: "de-DE", currency: "EUR" })).toContain("20,50");
    expect(counter.calls()).toBe(1);
    counter.restore();
  });

  it("keys the cache by both locale and currency", () => {
    const counter = countNumberFormatConstructions();
    formatMoney("1", { locale: "sv-SE", currency: "SEK" });
    expect(counter.calls()).toBe(1);
    formatMoney("1", { locale: "sv-SE", currency: "USD" });
    expect(counter.calls()).toBe(2);
    formatMoney("1", { locale: "da-DK", currency: "SEK" });
    expect(counter.calls()).toBe(3);
    formatMoney("1", { locale: "sv-SE", currency: "SEK" });
    expect(counter.calls()).toBe(3);
    counter.restore();
  });

  it("bounds the cache so arbitrary preferences cannot grow it", () => {
    const counter = countNumberFormatConstructions();
    // 40 > the documented cap: the least recently used entries are evicted.
    // JPY keeps these keys disjoint from the currency pairs used above.
    const locales = [
      "en-US", "en-GB", "en-AU", "en-CA", "en-NZ", "en-IE", "en-IN", "en-ZA",
      "en-SG", "en-HK", "es-ES", "es-MX", "es-AR", "es-CL", "es-CO", "es-PE",
      "es-VE", "es-UY", "es-EC", "es-BO", "fr-FR", "fr-BE", "fr-CA", "fr-CH",
      "de-DE", "de-AT", "de-CH", "it-IT", "pt-BR", "pt-PT", "nl-NL", "sv-SE",
      "da-DK", "fi-FI", "nb-NO", "pl-PL", "cs-CZ", "ru-RU", "tr-TR", "ja-JP",
    ];
    for (const locale of locales) formatMoney("1", { locale, currency: "JPY" });
    expect(counter.calls()).toBe(locales.length);
    // Oldest entry was evicted and must be rebuilt; the newest still hits.
    formatMoney("1", { locale: locales[0], currency: "JPY" });
    expect(counter.calls()).toBe(locales.length + 1);
    formatMoney("1", { locale: locales[locales.length - 1], currency: "JPY" });
    expect(counter.calls()).toBe(locales.length + 1);
    counter.restore();
  });
});
