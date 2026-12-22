/**
 * The application's single business timezone.
 *
 * Every "today", date block and wall-clock timestamp the UI derives is
 * expressed in America/Bogota, never in the viewer's zone: the owner reads the
 * dashboard from Bogotá, the backend binds the same calendar day into its
 * queries (`finance::dates::today_bogota()`), and habit logs are stored per
 * Bogotá day. Colombia has had no DST since 1993, so this is a fixed UTC-05:00
 * offset, but the zone NAME is what keeps `Intl` exact at the day boundary.
 *
 * One constant, one place: a bare `"America/Bogota"` string repeated per module
 * is exactly how a formatter drifts out of sync with the rest of the app.
 */
export const BOGOTA_TZ = "America/Bogota";

/** Fixed UTC-05:00 offset (Colombia has had no DST since 1993). */
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;

let bogotaTodayFormatter: Intl.DateTimeFormat | null = null;

/** Today in America/Bogota as `YYYY-MM-DD` (`en-CA` yields the ISO shape). */
export function todayInBogota(now: Date = new Date()): string {
  bogotaTodayFormatter ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: BOGOTA_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return bogotaTodayFormatter.format(now);
}

export interface YmdParts {
  year: number;
  month: number;
  day: number;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value: number): string {
  return `${value}`.padStart(2, "0");
}

function pad4(value: number): string {
  return `${value}`.padStart(4, "0");
}

/** Days in calendar month `month` (1-12) of `year`. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Parse and validate a real calendar day `YYYY-MM-DD`; null when invalid. */
export function parseYmd(ymd: string): YmdParts | null {
  const match = YMD_RE.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  return { year, month, day };
}

export function isValidYmd(ymd: string): boolean {
  return parseYmd(ymd) !== null;
}

export function formatYmd(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Shift a calendar day `YYYY-MM-DD` by whole days using UTC date arithmetic.
 * Invalid input passes through unchanged.
 */
export function addDaysYmd(ymd: string, days: number): string {
  const parts = parseYmd(ymd);
  if (!parts) return ymd;
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return formatYmd(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  );
}

/**
 * Shift a calendar day by whole months, clamping the day to the target
 * month's length. Invalid input passes through unchanged.
 */
export function addMonthsYmd(ymd: string, months: number): string {
  const parts = parseYmd(ymd);
  if (!parts) return ymd;
  const monthIndex = parts.year * 12 + (parts.month - 1) + months;
  const year = Math.floor(monthIndex / 12);
  const month = ((monthIndex % 12) + 12) % 12 + 1;
  const day = Math.min(parts.day, daysInMonth(year, month));
  return formatYmd(year, month, day);
}

export function startOfMonthYmd(ymd: string): string {
  const parts = parseYmd(ymd);
  return parts ? formatYmd(parts.year, parts.month, 1) : ymd;
}

export function endOfMonthYmd(ymd: string): string {
  const parts = parseYmd(ymd);
  return parts ? formatYmd(parts.year, parts.month, daysInMonth(parts.year, parts.month)) : ymd;
}

/** Weekday of a calendar day (`0 = Sunday` … `6 = Saturday`); null when invalid. */
export function dowYmd(ymd: string): number | null {
  const parts = parseYmd(ymd);
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

/** Monday-first start of the week containing `ymd`; invalid input passes through. */
export function startOfWeekYmd(ymd: string): string {
  const dow = dowYmd(ymd);
  if (dow === null) return ymd;
  return addDaysYmd(ymd, -((dow + 6) % 7));
}

/** UTC instant of 00:00:00.000 on `ymd` in America/Bogota. */
export function bogotaDayStart(ymd: string): number | null {
  const parts = parseYmd(ymd);
  if (!parts) return null;
  return Date.UTC(parts.year, parts.month - 1, parts.day) + BOGOTA_OFFSET_MS;
}

/** UTC instant of the next day's 00:00:00.000 in America/Bogota (exclusive end). */
export function bogotaDayEnd(ymd: string): number | null {
  const parts = parseYmd(ymd);
  if (!parts) return null;
  return Date.UTC(parts.year, parts.month - 1, parts.day + 1) + BOGOTA_OFFSET_MS;
}

export function bogotaDayBounds(ymd: string): { start: number; end: number } | null {
  const start = bogotaDayStart(ymd);
  const end = bogotaDayEnd(ymd);
  if (start === null || end === null) return null;
  return { start, end };
}

/** Date instant anchored at 12:00 in America/Bogota for calendar-day math. */
export function bogotaDateAtNoon(ymd: string): Date | null {
  const parts = parseYmd(ymd);
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 17, 0, 0, 0));
}

/** Milliseconds until the next 00:00 in America/Bogota (always >= 0). */
export function msUntilNextBogotaMidnight(now: Date = new Date()): number {
  const nextDay = addDaysYmd(todayInBogota(now), 1);
  const midnight = bogotaDayStart(nextDay);
  return midnight === null ? 0 : Math.max(0, midnight - now.getTime());
}
