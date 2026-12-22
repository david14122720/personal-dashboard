/**
 * Finance transform boundary for `/dashboard/finance`.
 *
 * Wire money arrives as decimal STRINGS (e.g. "50.00"). These pure helpers
 * are the only place (besides `lib/api/money.ts`) that coerce finance
 * payloads to numbers. UI components receive numbers only — they never
 * parse strings themselves. LED classes are reused from
 * `lib/dashboard/transforms.ts` (`ledDotClass`); this module maps no enums.
 */

import { toNumber } from "@/lib/api/money";
import {
  addDaysYmd,
  addMonthsYmd,
  dowYmd,
  endOfMonthYmd,
  formatYmd,
  isValidYmd,
  parseYmd,
  startOfMonthYmd,
  startOfWeekYmd,
  todayInBogota,
} from "@/lib/time/bogota";
import type {
  CategoryWire,
  MovementDirection,
  MovementSummaryWire,
  MovementWire,
} from "@/lib/api/finance";
import type { AccountWire } from "@/lib/api/dashboard";

export interface AccountCardView {
  id: string;
  name: string;
  currency: string;
  balance: number;
  /** `true` when the owner marked this account as savings. */
  isSavings: boolean;
}

/** Coerce account payloads to the type-free view model (W1: no card branch,
 * no card metric). The name stays for review focus; renaming is a non-goal.
 * `savingsIds` marks matching accounts as savings (none when omitted); stale
 * ids that match no row simply paint nothing. */
export function toAccountCards(
  rows: AccountWire[] | null | undefined,
  savingsIds?: readonly string[] | null,
): AccountCardView[] {
  if (!rows) return [];
  const savings = new Set(savingsIds ?? []);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    currency: row.currency,
    balance: toNumber(row.balance),
    isSavings: savings.has(row.id),
  }));
}

// -- S1 (captura manual en COP, sin UUIDs visibles) --

export interface NamedOption {
  id: string;
  name: string;
  /** Backend category kind (`finance`, `subscription`, …). Preserved so
   * callers can filter defensively; never sent back to the API. */
  kind?: string;
  /** Archived categories belong to history/filters, never to write pickers. */
  isArchived?: boolean;
}

/** Accounts/categories as name-sorted selector options (never raw UUID inputs). */
export function toAccountOptions(
  rows: { id: string; name: string }[] | null | undefined,
): NamedOption[] {
  if (!rows) return [];
  return [...rows]
    .map((row) => ({ id: row.id, name: row.name }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

export function toCategoryOptions(
  rows: CategoryWire[] | null | undefined,
): NamedOption[] {
  if (!rows) return [];
  return [...rows]
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      isArchived: row.is_archived === true,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

/**
 * Normalize a hand-typed COP amount to a wire string. Accepted shapes:
 * plain digits with optional dot decimals (`"150000"`, `"150000.50"`),
 * COP thousands dots with optional comma decimals (`"3.500.000"`,
 * `"1.500.000,50"`), US thousands commas with optional dot decimals
 * (`"1,500,000.50"`), and a lone decimal comma (`"25,50"`, `"0,01"`).
 * Spaces are stripped. Returns the numeric wire string with at most 2
 * decimals, or null when the input is not a positive amount (the form
 * then shows a Spanish inline error).
 */
export function normalizeManualAmount(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const s = raw.trim().replace(/\s+/g, "");
  if (!s) return null;
  let compact = s;
  // COP style: dots as thousands, optional comma decimals ("3.500.000", "1.500.000,50")
  if (/^[1-9]\d{0,2}(\.\d{3})+(,\d{1,2})?$/.test(s)) compact = s.replace(/\./g, "").replace(",", ".");
  // US style: commas as thousands, optional dot decimals ("1,500,000.50")
  else if (/^[1-9]\d{0,2}(,\d{3})+(\.\d{1,2})?$/.test(s)) compact = s.replace(/,/g, "");
  // decimal comma only ("25,50", "0,01")
  else if (/^\d+,\d{1,2}$/.test(s)) compact = s.replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(compact)) return null;
  const value = Number(compact);
  if (!Number.isFinite(value) || value <= 0) return null;
  return compact;
}

// -- PR-3 S6 puros (periodo + series + MoM + insights, sin JSX, sin fetch) --

export type PeriodKind = "week" | "month" | "quarter" | "year" | "custom";
export interface PeriodSel {
  kind: PeriodKind;
  from?: string;
  to?: string;
}

function pad2(n: number): string {
  return `${n}`.padStart(2, "0");
}

/** Periodo selector → rango from/to YYYY-MM-DD. custom valida from<=to y formato. */
export function toPeriodRange(sel: PeriodSel, now: Date = new Date()): { from: string; to: string } {
  const today = todayInBogota(now);
  const parts = parseYmd(today);
  if (!parts) throw new Error(`Invalid Bogotá day: ${today}`);
  switch (sel.kind) {
    case "week":
      return { from: addDaysYmd(today, -6), to: today };
    case "month":
      return { from: startOfMonthYmd(today), to: endOfMonthYmd(today) };
    case "quarter": {
      const qStart = Math.floor((parts.month - 1) / 3) * 3 + 1;
      const qEnd = qStart + 2;
      return {
        from: formatYmd(parts.year, qStart, 1),
        to: endOfMonthYmd(formatYmd(parts.year, qEnd, 1)),
      };
    }
    case "year":
      return { from: formatYmd(parts.year, 1, 1), to: formatYmd(parts.year, 12, 31) };
    case "custom": {
      const from = (sel.from ?? "").trim();
      const to = (sel.to ?? "").trim();
      if (!isValidYmd(from) || !isValidYmd(to) || from > to) {
        throw new Error(`Invalid custom range: ${from}..${to}`);
      }
      return { from, to };
    }
    default:
      throw new Error(`Unknown period kind: ${(sel as PeriodSel).kind}`);
  }
}

/**
 * Rango de fechas `YYYY-MM-DD` → rango RFC 3339 para `GET /events`, cuyo backend
 * exige un datetime RFC 3339 (una fecha desnuda es 422) y filtra por solape con
 * `starts_at < to` / `ends_at > from`.
 *
 * `marginDays` widens both edges by whole days before converting. Local-day
 * grids bucket client-side in the browser timezone, so a query pinned to UTC
 * midnight can drop an event that belongs to a visible local day near the
 * edges; calendar callers pass 1. Day-precision callers keep the default 0.
 */
export function toEventRange(
  range: { from: string; to: string },
  marginDays = 0,
): { from: string; to: string } {
  const from = marginDays > 0 ? addDaysYmd(range.from, -marginDays) : range.from;
  const to = marginDays > 0 ? addDaysYmd(range.to, marginDays) : range.to;
  return { from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.999Z` };
}

// -- Movements ledger (S-C): rows, aggregates, Bogota dates, paid derivation --

/** One movement ready to render: numbers only, names resolved. `displayDate`
 * is the Spanish rendering of `occurredOn` (see `formatMovementDate`); money
 * itself stays a number and components format it with `formatMoney`.
 * A transfer keeps `direction: "transfer"` (never re-labelled as income),
 * resolves its destination into `transferAccountName` from the same account
 * map as the origin, and is create/delete only (`editable: false`, D2.4). */
export interface MovementRowView {
  id: string;
  direction: MovementDirection;
  amount: number;
  occurredOn: string;
  displayDate: string;
  description: string | null;
  accountName: string;
  /** Transfer destination name; `null` for expense/income rows and for a
   * transfer whose destination is absent from the current account map (see
   * `transferAccountUnknown`). */
  transferAccountName: string | null;
  /** `true` only for a transfer whose destination account is missing from
   * the map (archived/removed): renderers show an explicit marker instead of
   * a raw identifier. `false` otherwise. */
  transferAccountUnknown: boolean;
  /** `false` for transfers: the renderer offers no edit affordance (D2.4). */
  editable: boolean;
  categoryName: string | null;
}

/**
 * Bounded LRU for `Intl` constructors. Building a formatter is the expensive
 * part, so one instance is reused per key. Keys here are caller-supplied
 * locales, so the cache is capped: a hit refreshes recency and the least
 * recently used entry is evicted on overflow. Kept local to this module (each
 * `Intl` boundary owns its limit) instead of adding a shared util dependency.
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

/** Movement dates render in the user locale; a handful of locales covers the
 * preference set, so the cache stays small and bounded. */
const DATE_FORMATTER_CACHE_LIMIT = 8;

const movementDateFormatters = memoizeFormatter<Intl.DateTimeFormat>(
  DATE_FORMATTER_CACHE_LIMIT,
);

/** The real calendar day `YYYY-MM-DD` as a Date anchored at UTC noon: the day
 * is never re-derived from a device-zone instant, so `formatMovementDate`
 * cannot shift it. */
function calendarDate(day: string): Date | null {
  const parts = parseYmd(day.trim());
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12));
}

/** `YYYY-MM-DD` → Spanish date (e.g. `24 de sept de 2026`). The input is a
 * calendar date, never an instant: it is read into UTC fields and formatted in
 * UTC, so the rendered day is always that same calendar day. (A local-midnight
 * `Date` formatted with `timeZone: "America/Bogota"` renders the previous day
 * on any device set to UTC or east of Bogotá.) Unparseable input passes
 * through. The formatter is reused per locale. */
export function formatMovementDate(occurredOn: string, locale = "es-CO"): string {
  const date = calendarDate(occurredOn);
  if (date === null) return occurredOn;
  if (Number.isNaN(date.getTime())) return occurredOn;
  try {
    return movementDateFormatters(
      locale,
      () =>
        new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "short",
          year: "numeric",
          timeZone: "UTC",
        }),
    ).format(date);
  } catch {
    return occurredOn;
  }
}

/** Movement wires → render rows. Unknown account/category ids fall back to
 * the raw id (never blank); a null category stays null so aggregates can
 * exclude it. A transfer resolves `transfer_account_id` through the same
 * account map, keeps `direction: "transfer"` — never income — and is marked
 * `editable: false`. An unknown destination (archived/removed account) is
 * flagged through `transferAccountUnknown` with a null name, so the route
 * copy can show a marker instead of the raw id. Rows keep API order —
 * callers slice (never re-sort). */
export function toMovementRows(
  movements: MovementWire[] | null | undefined,
  accounts: NamedOption[],
  categories: NamedOption[],
  locale = "es-CO",
): MovementRowView[] {
  if (!movements) return [];
  const accountById = new Map(accounts.map((a) => [a.id, a.name]));
  const categoryById = new Map(categories.map((c) => [c.id, c.name]));
  return movements.map((m) => {
    const isTransfer = m.direction === "transfer";
    const destinationId = isTransfer ? (m.transfer_account_id ?? null) : null;
    const destinationName =
      destinationId == null ? null : (accountById.get(destinationId) ?? null);
    return {
      id: m.id,
      direction: m.direction,
      amount: toNumber(m.amount),
      occurredOn: m.occurred_on,
      displayDate: formatMovementDate(m.occurred_on, locale),
      description: m.description,
      accountName: accountById.get(m.account_id) ?? m.account_id,
      transferAccountName: destinationName,
      transferAccountUnknown: destinationId != null && destinationName == null,
      editable: m.direction === "expense" || m.direction === "income",
      categoryName: m.category_id == null ? null : (categoryById.get(m.category_id) ?? m.category_id),
    };
  });
}

export interface CategoryMovementTotals {
  expense: number;
  income: number;
}

/** Regla de una sola moneda, definida una vez para los cuatro agregados:
 * participa solo el movimiento cuya cuenta está en el mapa y cuya moneda
 * coincide con la del usuario. Una cuenta ausente del mapa (p. ej. archivada:
 * `/accounts` la oculta pero `/movements` todavía devuelve sus filas) se
 * excluye; nunca se asume la moneda del usuario ni se convierte. Las
 * transferencias obedecen la misma regla (sus dos patas comparten moneda por
 * construcción, D2.1): el guard no cambia. */
function isUserCurrencyMovement(
  movement: MovementWire,
  currencyByAccountId: Map<string, string>,
  userCurrency: string,
): boolean {
  return currencyByAccountId.get(movement.account_id) === userCurrency;
}

/** Per-category expense/income over movements, never netted. Rows without a
 * category are excluded (no "sin categoría" bucket); only rows whose account is
 * in the map and shares the user currency are counted (see
 * `isUserCurrencyMovement`): foreign-currency accounts and accounts missing
 * from the map are excluded, never converted or assumed. */
export function toCategoryMovementTotals(
  movements: MovementWire[] | null | undefined,
  currencyByAccountId: Map<string, string>,
  userCurrency: string,
  categoryId: string,
): CategoryMovementTotals {
  let expense = 0;
  let income = 0;
  for (const m of movements ?? []) {
    // D2.6 #1: only expense/income rows have a series; a transfer is neither.
    if (m.direction === "transfer") continue;
    if ((m.category_id ?? null) !== categoryId) continue;
    if (!isUserCurrencyMovement(m, currencyByAccountId, userCurrency)) continue;
    const amount = toNumber(m.amount);
    if (m.direction === "expense") expense += amount;
    else if (m.direction === "income") income += amount;
    // No default arm: an unknown direction never becomes income.
  }
  return { expense, income };
}

/** Total balance: Σ `accounts.balance` over same-currency accounts only.
 * Foreign-currency accounts are excluded, never converted. */
export function toTotalBalance(
  accounts: AccountCardView[] | null | undefined,
  currency: string,
): number {
  let total = 0;
  for (const account of accounts ?? []) {
    if (account.currency !== currency) continue;
    total += account.balance;
  }
  return total;
}

/** Available balance: Σ `accounts.balance` over same-currency non-savings
 * accounts only. Same single-currency rule as `toTotalBalance`: foreign-currency
 * accounts are excluded, never converted. */
export function toAvailableBalance(
  accounts: AccountCardView[] | null | undefined,
  currency: string,
): number {
  let total = 0;
  for (const account of accounts ?? []) {
    if (account.currency !== currency) continue;
    if (account.isSavings) continue;
    total += account.balance;
  }
  return total;
}

/** Re-exported from the single timezone module (`lib/time/bogota.ts`). */
export { todayInBogota };

// -- W3: categoría en el tiempo (buckets puros, sin JSX, sin fetch) --

export type TrendPeriod = "day" | "week" | "month" | "year";

/** Pill order of the Día/Semana/Mes/Año selector. */
export const TREND_PERIODS: readonly TrendPeriod[] = ["day", "week", "month", "year"];

/** Fixed number of consecutive buckets rendered per period (owner-tunable). */
export const TREND_BUCKETS: Record<TrendPeriod, number> = {
  day: 14,
  week: 8,
  month: 12,
  year: 5,
};

export interface TrendBucket {
  /** Stable key: `2026-10-03` | `2026-W40` | `2026-10` | `2026`. */
  bucket: string;
  /** Short es-CO axis label: `3 oct` | `sem 28 sep` | `oct 26` | `2026`. */
  label: string;
  expense: number;
  income: number;
}

const SHORT_MONTH_ES = new Intl.DateTimeFormat("es-CO", {
  month: "short",
  timeZone: "UTC",
});

/** `oct.` → `oct` (ICU adds a trailing dot to es-CO short months). */
function monthShort(year: number, monthIndex: number): string {
  return SHORT_MONTH_ES.format(new Date(Date.UTC(year, monthIndex, 1))).replace(/\.$/, "");
}

function dayMonthLabel(ymd: string): string {
  const parts = parseYmd(ymd);
  if (!parts) return ymd;
  return `${parts.day} ${monthShort(parts.year, parts.month - 1)}`;
}

/** First Bogotá calendar day of the unit containing `now` (Monday-first week). */
function trendUnitStart(period: TrendPeriod, now: Date): string {
  const today = todayInBogota(now);
  switch (period) {
    case "day":
      return today;
    case "week":
      return startOfWeekYmd(today);
    case "month":
      return startOfMonthYmd(today);
    case "year": {
      const parts = parseYmd(today);
      return parts ? formatYmd(parts.year, 1, 1) : today;
    }
  }
}

function shiftUnits(period: TrendPeriod, unitStart: string, steps: number): string {
  switch (period) {
    case "day":
      return addDaysYmd(unitStart, -steps);
    case "week":
      return addDaysYmd(unitStart, -steps * 7);
    case "month":
      return addMonthsYmd(unitStart, -steps);
    case "year": {
      const parts = parseYmd(unitStart);
      return parts ? formatYmd(parts.year - steps, 1, 1) : unitStart;
    }
  }
}

/** ISO week key `YYYY-Www` for the Monday `unitStart` (week of its Thursday). */
function isoWeekKey(unitStart: string): string {
  const thursday = addDaysYmd(unitStart, 3);
  const thursdayParts = parseYmd(thursday);
  const isoYear = thursdayParts?.year ?? Number(unitStart.slice(0, 4));
  const jan4 = formatYmd(isoYear, 1, 4);
  const jan4Dow = dowYmd(jan4) ?? 0;
  const firstMonday = addDaysYmd(jan4, -((jan4Dow + 6) % 7));
  const dayNumber = (ymd: string): number => {
    const parts = parseYmd(ymd);
    return parts
      ? Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000)
      : 0;
  };
  const week = 1 + Math.round((dayNumber(thursday) - dayNumber(firstMonday)) / 7);
  return `${isoYear}-W${pad2(week)}`;
}

function trendWindow(
  period: TrendPeriod,
  unitStart: string,
): { key: string; label: string; from: string; to: string } {
  switch (period) {
    case "day":
      return {
        key: unitStart,
        label: dayMonthLabel(unitStart),
        from: unitStart,
        to: unitStart,
      };
    case "week":
      return {
        key: isoWeekKey(unitStart),
        label: `sem ${dayMonthLabel(unitStart)}`,
        from: unitStart,
        to: addDaysYmd(unitStart, 6),
      };
    case "month": {
      const parts = parseYmd(unitStart);
      const year = parts?.year ?? Number(unitStart.slice(0, 4));
      const month = parts?.month ?? 1;
      return {
        key: `${year}-${pad2(month)}`,
        label: `${monthShort(year, month - 1)} ${String(year).slice(-2)}`,
        from: formatYmd(year, month, 1),
        to: endOfMonthYmd(unitStart),
      };
    }
    case "year": {
      const parts = parseYmd(unitStart);
      const year = parts?.year ?? Number(unitStart.slice(0, 4));
      return { key: `${year}`, label: `${year}`, from: `${year}-01-01`, to: `${year}-12-31` };
    }
  }
}

/** N consecutive trend windows for `period`, oldest → newest; the last one is
 * the unit in progress at `now` in America/Bogota. Boundaries are Bogotá
 * `YYYY-MM-DD` strings, so plain string comparison against `occurred_on` is
 * exact (never `new Date(wire)`: that parses as UTC midnight and shifts the
 * day). */
export function trendBuckets(
  period: TrendPeriod,
  now: Date = new Date(),
  buckets?: number,
): { key: string; label: string; from: string; to: string }[] {
  const count = buckets ?? TREND_BUCKETS[period];
  const current = trendUnitStart(period, now);
  const windows: { key: string; label: string; from: string; to: string }[] = [];
  for (let steps = count - 1; steps >= 0; steps -= 1) {
    windows.push(trendWindow(period, shiftUnits(period, current, steps)));
  }
  return windows;
}

/** Ventana que cubre exactamente los buckets que `trendBuckets(period, now,
 * buckets)` dibuja: desde el `from` del primer bucket hasta el `to` del último.
 * Pura, sin fetch, sin JSX; reutiliza `trendBuckets` (y con él los helpers de
 * fecha Bogotá), así que las cotas son strings `YYYY-MM-DD` y nunca se parsea
 * una fecha del wire (`new Date(wire)`). */
export function trendRange(
  period: TrendPeriod,
  now: Date = new Date(),
  buckets?: number,
): { from: string; to: string } {
  const windows = trendBuckets(period, now, buckets);
  const first = windows[0];
  const last = windows[windows.length - 1];
  return { from: first.from, to: last.to };
}

/** One category's movements split into the N period buckets. Applies the
 * single-currency rule of `toCategoryMovementTotals` (accounts missing from
 * the map are excluded, never converted), keeps expense and income separate
 * (never nets) and always returns every bucket, empty ones as 0/0 so the
 * trend has no gaps. */
export function toCategoryTrend(
  movements: MovementWire[] | undefined,
  opts: {
    categoryId: string;
    period: TrendPeriod;
    currencyByAccountId: Map<string, string>;
    userCurrency: string;
    now?: Date;
    buckets?: number;
  },
): TrendBucket[] {
  const windows = trendBuckets(opts.period, opts.now, opts.buckets);
  const totals = new Map<string, { expense: number; income: number }>(
    windows.map((w) => [w.key, { expense: 0, income: 0 }]),
  );
  for (const m of movements ?? []) {
    // D2.6 #2: a transfer never lands in the `ingreso` series (nor expense).
    if (m.direction === "transfer") continue;
    if ((m.category_id ?? null) !== opts.categoryId) continue;
    if (!isUserCurrencyMovement(m, opts.currencyByAccountId, opts.userCurrency)) continue;
    const window = windows.find((w) => w.from <= m.occurred_on && m.occurred_on <= w.to);
    if (!window) continue;
    const total = totals.get(window.key)!;
    const amount = toNumber(m.amount);
    if (m.direction === "expense") total.expense += amount;
    else if (m.direction === "income") total.income += amount;
    // No default arm: an unknown direction never becomes income.
  }
  return windows.map((w) => {
    const total = totals.get(w.key)!;
    return { bucket: w.key, label: w.label, expense: total.expense, income: total.income };
  });
}

/** One account's movements split into the N period buckets. Exact mold of
 * `toCategoryTrend` with the account filter: transfers are never expense nor
 * income, the single-currency rule is identical (accounts missing from the
 * map are excluded, never converted), expense and income are kept separate
 * (never netted) and every bucket is returned, empty ones as 0/0 so the trend
 * has no gaps. */
export function toAccountTrend(
  movements: MovementWire[] | undefined,
  opts: {
    accountId: string;
    period: TrendPeriod;
    currencyByAccountId: Map<string, string>;
    userCurrency: string;
    now?: Date;
    buckets?: number;
  },
): TrendBucket[] {
  const windows = trendBuckets(opts.period, opts.now, opts.buckets);
  const totals = new Map<string, { expense: number; income: number }>(
    windows.map((w) => [w.key, { expense: 0, income: 0 }]),
  );
  for (const m of movements ?? []) {
    // D2.6 #2: a transfer never lands in the `ingreso` series (nor expense).
    if (m.direction === "transfer") continue;
    if (m.account_id !== opts.accountId) continue;
    if (!isUserCurrencyMovement(m, opts.currencyByAccountId, opts.userCurrency)) continue;
    const window = windows.find((w) => w.from <= m.occurred_on && m.occurred_on <= w.to);
    if (!window) continue;
    const total = totals.get(window.key)!;
    const amount = toNumber(m.amount);
    if (m.direction === "expense") total.expense += amount;
    else if (m.direction === "income") total.income += amount;
    // No default arm: an unknown direction never becomes income.
  }
  return windows.map((w) => {
    const total = totals.get(w.key)!;
    return { bucket: w.key, label: w.label, expense: total.expense, income: total.income };
  });
}

/** LEGACY ORACLE (S1/T5): no runtime consumer fetches the ledger to bucket it
 * anymore — `TotalTrendSection` renders `toSummaryTrend`. Kept because its
 * unit tests and the differential pin in `ExpensePieSection.test.tsx` compare
 * the old client aggregation against the server summary; do not wire it into
 * a new view.
 *
 * Category-agnostic totals trend: every same-currency movement split into
 * the N period buckets, expense and income kept separate (never netted).
 * Movements whose account is missing from the map are excluded (never assumed
 * to be the user currency). Unlike `toCategoryTrend` there is no category
 * filter, so rows with a null `category_id` participate and no per-category
 * grouping is produced. */
export function toTotalTrend(
  movements: MovementWire[] | undefined,
  opts: {
    period: TrendPeriod;
    currencyByAccountId: Map<string, string>;
    userCurrency: string;
    now?: Date;
    buckets?: number;
  },
): TrendBucket[] {
  const windows = trendBuckets(opts.period, opts.now, opts.buckets);
  const totals = new Map<string, { expense: number; income: number }>(
    windows.map((w) => [w.key, { expense: 0, income: 0 }]),
  );
  for (const m of movements ?? []) {
    // D2.6 #3: a transfer-only period stays at 0/0, never inflates income.
    if (m.direction === "transfer") continue;
    if (!isUserCurrencyMovement(m, opts.currencyByAccountId, opts.userCurrency)) continue;
    const window = windows.find((w) => w.from <= m.occurred_on && m.occurred_on <= w.to);
    if (!window) continue;
    const total = totals.get(window.key)!;
    const amount = toNumber(m.amount);
    if (m.direction === "expense") total.expense += amount;
    else if (m.direction === "income") total.income += amount;
    // No default arm: an unknown direction never becomes income.
  }
  return windows.map((w) => {
    const total = totals.get(w.key)!;
    return { bucket: w.key, label: w.label, expense: total.expense, income: total.income };
  });
}

// -- W3: pastel de gasto por categoría del periodo actual (puro, sin fetch) --

export interface ExpenseCategorySlice {
  categoryId: string;
  name: string;
  value: number;
}

/** Rango del periodo actual por opción del pastel: día = hoy; semana = la
 * semana ISO en curso, lunes a domingo, la misma ventana que el bucket actual
 * del trend (decisión del owner: una sola «Semana» en la página); mes/año = la
 * unidad natural actual completa. Se arma con los helpers de fecha local del
 * archivo para que las fechas `occurred_on` nunca se corran por UTC. */
export function currentPeriodRange(
  period: TrendPeriod,
  now: Date = new Date(),
): { from: string; to: string } {
  const today = todayInBogota(now);
  switch (period) {
    case "day":
      return { from: today, to: today };
    case "week": {
      const from = startOfWeekYmd(today);
      return { from, to: addDaysYmd(from, 6) };
    }
    case "month":
      return { from: startOfMonthYmd(today), to: endOfMonthYmd(today) };
    case "year": {
      const year = parseYmd(today)?.year ?? Number(today.slice(0, 4));
      return { from: `${year}-01-01`, to: `${year}-12-31` };
    }
  }
}

/** LEGACY ORACLE (S1/T5): no runtime consumer aggregates the ledger by
 * category anymore — `ExpensePieSection` and both cycle KPIs read
 * `toSummaryExpenseSlices`. Kept as the independent oracle the differential
 * pin compares against the server summary; do not wire it into a new view.
 *
 * Gastos de `range` agrupados por categoría persistida, de mayor a menor.
 * Solo participan `direction === "expense"` con `category_id` no nulo que
 * exista en la lista `categories` respaldada por la API (los ids solo locales
 * quedan fuera); se excluyen ingresos y filas sin categoría. Aplica la regla
 * de una sola moneda de `toCategoryMovementTotals` (cuenta ausente del mapa →
 * excluida, nunca se asume su moneda ni se convierte), el rango es inclusivo
 * en ambos bordes y los totales en cero se descartan. */
export function toExpenseByCategory(
  movements: MovementWire[] | null | undefined,
  opts: {
    range: { from: string; to: string };
    categories: CategoryWire[] | null | undefined;
    currencyByAccountId: Map<string, string>;
    userCurrency: string;
  },
): ExpenseCategorySlice[] {
  const nameById = new Map((opts.categories ?? []).map((c) => [c.id, c.name]));
  const totals = new Map<string, number>();
  for (const m of movements ?? []) {
    // D2.6 #4: a transfer is never a slice; the expense gate below is kept
    // intentionally, so the exclusion is explicit rather than incidental.
    if (m.direction === "transfer") continue;
    if (m.direction !== "expense") continue;
    const categoryId = m.category_id ?? null;
    if (categoryId === null || !nameById.has(categoryId)) continue;
    if (!isUserCurrencyMovement(m, opts.currencyByAccountId, opts.userCurrency)) {
      continue;
    }
    if (m.occurred_on < opts.range.from || m.occurred_on > opts.range.to) continue;
    totals.set(categoryId, (totals.get(categoryId) ?? 0) + toNumber(m.amount));
  }
  return [...totals.entries()]
    .filter(([, value]) => value !== 0)
    .map(([categoryId, value]) => ({ categoryId, name: nameById.get(categoryId)!, value }))
    .sort((a, b) => b.value - a.value);
}

// -- S1 (T5): server summary → render models (pure, no fetch, no JSX) --
//
// `GET /movements/summary` already applies the single-currency rule and keeps
// transfers out of the expense/income sums. These helpers only coerce the wire
// money and join the API-backed category names; they never re-filter currency
// (that would double-filter) and never re-aggregate by hand.

/** `totals.expense` of a summary as a render number (0 when absent). */
export function toSummaryExpenseTotal(
  summary: MovementSummaryWire | null | undefined,
): number {
  return toNumber(summary?.totals.expense);
}

/** The summary's per-category expenses joined to the API-backed category list,
 * largest first. Same render contract as `toExpenseByCategory`: only persisted
 * categories participate (local-only ids never render), zero totals are
 * dropped and income is ignored. The currency/range gates live in the server
 * now, so this helper must not repeat them. */
export function toSummaryExpenseSlices(
  summary: MovementSummaryWire | null | undefined,
  categories: CategoryWire[] | null | undefined,
): ExpenseCategorySlice[] {
  return toSummaryCategorySlices(summary, categories, "expense");
}

/** Same contract as `toSummaryExpenseSlices` reading the summary's per-category
 * **income**: persistent categories only, zero totals dropped and largest
 * first. The toggle never re-fetches: `by_category` carries both directions,
 * so switching modes only re-selects the field. */
export function toSummaryIncomeSlices(
  summary: MovementSummaryWire | null | undefined,
  categories: CategoryWire[] | null | undefined,
): ExpenseCategorySlice[] {
  return toSummaryCategorySlices(summary, categories, "income");
}

function toSummaryCategorySlices(
  summary: MovementSummaryWire | null | undefined,
  categories: CategoryWire[] | null | undefined,
  direction: "expense" | "income",
): ExpenseCategorySlice[] {
  const nameById = new Map((categories ?? []).map((c) => [c.id, c.name]));
  return (summary?.by_category ?? [])
    .filter((row) => nameById.has(row.category_id))
    .map((row) => ({
      categoryId: row.category_id,
      name: nameById.get(row.category_id)!,
      value: toNumber(row[direction]),
    }))
    .filter((slice) => slice.value !== 0)
    .sort((a, b) => b.value - a.value);
}

/** Summary buckets → the same fixed trend shape `toTotalTrend` renders: every
 * window of `trendBuckets(period, now, buckets)` in order, with the server
 * values looked up by `key` and windows the server omitted defaulting to 0/0.
 * Keys are identical by contract (`YYYY-MM-DD` / `YYYY-Www` / `YYYY-MM` /
 * `YYYY`), so the chart keeps its labels and its gap-free shape. */
export function toSummaryTrend(
  summary: MovementSummaryWire | null | undefined,
  period: TrendPeriod,
  now: Date = new Date(),
  buckets?: number,
): TrendBucket[] {
  const byKey = new Map((summary?.buckets ?? []).map((bucket) => [bucket.key, bucket]));
  return trendBuckets(period, now, buckets).map((window) => {
    const row = byKey.get(window.key);
    return {
      bucket: window.key,
      label: window.label,
      expense: toNumber(row?.expense),
      income: toNumber(row?.income),
    };
  });
}
