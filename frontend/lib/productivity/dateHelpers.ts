/**
 * Calendar-day helpers shared by the report and progress containers.
 *
 * A `YYYY-MM-DD` day stays a string: it compares lexically and its weekday
 * comes from a UTC-noon parse, so no local timezone can shift it. Pure — no
 * fetch, no React, no clock reads. Extracted verbatim from the identical
 * private copies in `ReportsScreens.tsx` and `ProgressScreens.tsx`.
 */

/**
 * Weekday of a `YYYY-MM-DD` calendar day (0 = Sunday, the Postgres
 * `EXTRACT(DOW)` convention the backend `days_of_week` masks use).
 */
export function dowOf(day: string): number {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

/**
 * Whether `day` falls inside the inclusive `[from, to]` window.
 *
 * Accepts the nullable timestamps the wire hands over (`completed_at` and
 * friends) and compares only their date half, so an RFC 3339 value is not
 * excluded by its time portion. Missing input is never inside the window.
 */
export function inRange(day: string | null | undefined, from: string, to: string): boolean {
  if (!day) return false;
  const date = day.slice(0, 10);
  return date >= from && date <= to;
}
