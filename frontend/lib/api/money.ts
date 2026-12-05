/**
 * Money boundary: the backend sends decimal amounts as strings
 * (e.g. "123.45"). This module is the SOLE place that coerces them
 * to numbers for rendering. UI components receive numbers only.
 */

export function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface MoneyFormatOptions {
  locale?: string;
  currency?: string;
}

/**
 * Bounded LRU for `Intl` constructors. Building a formatter is the expensive
 * part, so one instance is reused per key. Every key here is caller-supplied
 * (locale/currency preferences), so the cache is capped: a hit refreshes
 * recency and the least recently used entry is evicted on overflow, which keeps
 * the few real preferences hot without letting arbitrary values grow memory.
 *
 * Kept local to each `Intl` boundary on purpose: the limits differ per call
 * site and a shared util module would add a dependency edge for ~12 lines.
 */
function memoizeFormatter<T>(limit: number): (key: string, create: () => T) => T {
  const cache = new Map<string, T>();
  return (key, create) => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const created = create();
    if (cache.size >= limit) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, created);
    return created;
  };
}

/** Documented cap: 32 distinct locale+currency pairs are enough for the real
 * preference set (one pair per user currency) with room for previews. */
const MONEY_FORMATTER_CACHE_LIMIT = 32;

const moneyFormatters = memoizeFormatter<Intl.NumberFormat>(MONEY_FORMATTER_CACHE_LIMIT);

function moneyFormatter(locale: string, currency: string): Intl.NumberFormat {
  return moneyFormatters(`${locale}\u0000${currency}`, () =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: currency === "COP" ? 0 : 2,
    }),
  );
}

/**
 * Locale-aware currency formatting. Defaults match the primary user
 * (es-CO / COP) but callers SHOULD pass the user's preferences.
 * Formatters are reused per locale+currency (bounded LRU, see above).
 */
export function formatMoney(
  value: string | number | null | undefined,
  { locale = "es-CO", currency = "COP" }: MoneyFormatOptions = {},
): string {
  const amount = toNumber(value);
  try {
    return moneyFormatter(locale, currency).format(amount);
  } catch {
    return moneyFormatter("es-CO", "COP").format(amount);
  }
}
