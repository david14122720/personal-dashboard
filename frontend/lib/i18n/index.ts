import { es } from "./es";

export type Paths<T, P extends string = ""> = T extends string
  ? P
  : { [K in keyof T]: Paths<T[K], `${P}${P extends "" ? "" : "."}${K & string}`> }[keyof T];

export type EsKey = Paths<typeof es>;

function lookup(key: EsKey): string {
  let node: unknown = es;
  for (const part of key.split(".")) {
    node = (node as Record<string, unknown>)[part];
  }
  if (typeof node !== "string") throw new Error(`Unknown i18n key: ${key}`);
  return node;
}

export function t(key: EsKey, vars?: Record<string, string | number>): string {
  const template = lookup(key);
  if (!vars) return template;
  return Object.entries(vars).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    template,
  );
}

/**
 * Max distinct `--color-*` props remembered for one root signature. The live
 * vocabulary is a small constant set (see `chartTheme.ts`); the cap only guards
 * against a caller passing arbitrary prop names.
 */
const CHART_TOKEN_CACHE_LIMIT = 64;

/**
 * Cheap fingerprint of everything that can replace a root-level token without
 * a reload: the theme is the root class (`.light` vs the dark default, applied
 * by the FOUC guard) and inline overrides land in the root `style` attribute.
 * Reading two attributes is cheap; resolving computed styles is not.
 */
function rootTokenSignature(root: HTMLElement): string {
  return `${root.className}\u0000${root.getAttribute("style") ?? ""}`;
}

let tokenSignature: string | null = null;
let tokenStyle: CSSStyleDeclaration | null = null;
const tokenValues = new Map<string, string>();

/**
 * Resolves a CSS custom property from the root computed style, one snapshot per
 * root theme signature: repeated tokens in the same theme reuse the computed
 * style and each token's resolved value. Any root class/style change (light/dark
 * toggle) drops the snapshot so the next lookup reads the new theme. Server
 * renders return `""`, letting `chartTok` fall back to `var(--token)`.
 */
export function chartToken(prop: `--color-${string}`): string {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof getComputedStyle === "undefined"
  ) {
    return "";
  }
  const root = document.documentElement;
  const signature = rootTokenSignature(root);
  if (signature !== tokenSignature) {
    tokenSignature = signature;
    tokenStyle = null;
    tokenValues.clear();
  }
  const cached = tokenValues.get(prop);
  if (cached !== undefined) return cached;
  tokenStyle ??= getComputedStyle(root);
  const computed = tokenStyle.getPropertyValue(prop).trim();
  const value = computed || root.style.getPropertyValue(prop).trim();
  if (tokenValues.size >= CHART_TOKEN_CACHE_LIMIT) tokenValues.clear();
  tokenValues.set(prop, value);
  return value;
}

/**
 * Bounded LRU for `Intl` constructors (the same small helper each `Intl`
 * boundary keeps locally). The locale is caller-supplied, so the cache is
 * capped: a hit refreshes recency and the least recently used entry is evicted.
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

/** Chart month labels are already rendered in es-CO; other locales are rare. */
const MONTH_FORMATTER_CACHE_LIMIT = 8;

const monthFormatters = memoizeFormatter<Intl.DateTimeFormat>(MONTH_FORMATTER_CACHE_LIMIT);

export function formatMonth(monthKey: string, locale = "es-CO"): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return monthKey;
  const date = new Date(Date.UTC(year, month - 1, 1));
  return monthFormatters(
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }),
  ).format(date);
}
