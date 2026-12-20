/**
 * Pure presentation helpers for the Exercise module.
 *
 * Calendar days are `YYYY-MM-DD` strings in America/Bogota: they are read at
 * UTC noon so formatting in UTC can never shift a day. Instants (`created_at`,
 * session timestamps) are formatted with `timeZone: BOGOTA_TZ`.
 */

import type {
  ExercisePhase,
  ExerciseWorkoutItemWire,
  ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import { BOGOTA_TZ } from "@/lib/time/bogota";

let todayFormatter: Intl.DateTimeFormat | null = null;

/** Today in America/Bogota as `YYYY-MM-DD` (`en-CA` yields the ISO shape). */
export function todayInBogota(now: Date = new Date()): string {
  todayFormatter ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: BOGOTA_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return todayFormatter.format(now);
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function calendarDate(day: string): Date | null {
  const match = YMD_RE.exec(day.trim());
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isYmd(day: string): boolean {
  return calendarDate(day) !== null;
}

export function addDaysYmd(day: string, delta: number): string {
  const date = calendarDate(day);
  if (!date) return day;
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** Day of week (0 = Sunday, matching `EXTRACT(DOW)`). */
export function dowOfYmd(day: string): number {
  const date = calendarDate(day);
  return date ? date.getUTCDay() : 0;
}

/** Monday-first week containing `day`, as inclusive `YYYY-MM-DD` bounds. */
export function weekRangeOf(day: string): { start: string; end: string } {
  const offset = (dowOfYmd(day) + 6) % 7;
  const start = addDaysYmd(day, -offset);
  return { start, end: addDaysYmd(start, 6) };
}

let longDateFormatter: Intl.DateTimeFormat | null = null;
let shortDateFormatter: Intl.DateTimeFormat | null = null;
let longWeekdayFormatter: Intl.DateTimeFormat | null = null;
let monthShortFormatter: Intl.DateTimeFormat | null = null;

function cleanComma(text: string): string {
  return text.replace(/,\s*/g, " ").replace(/\.(?=\s|$)/g, "").trim();
}

/** `YYYY-MM-DD` → `sábado 19 de diciembre` (es-CO, fixed calendar day). */
export function formatLongDate(day: string): string {
  const date = calendarDate(day);
  if (!date) return day;
  longDateFormatter ??= new Intl.DateTimeFormat("es-CO", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
  return cleanComma(longDateFormatter.format(date));
}

/** `YYYY-MM-DD` → `sáb 19 dic` (compact weekday/date for ranges). */
export function formatShortDate(day: string): string {
  const date = calendarDate(day);
  if (!date) return day;
  shortDateFormatter ??= new Intl.DateTimeFormat("es-CO", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  return cleanComma(shortDateFormatter.format(date));
}

/** `YYYY-MM-DD` → `sábado` (lowercase, es-CO). */
export function formatLongWeekday(day: string): string {
  const date = calendarDate(day);
  if (!date) return "";
  longWeekdayFormatter ??= new Intl.DateTimeFormat("es-CO", {
    weekday: "long",
    timeZone: "UTC",
  });
  return longWeekdayFormatter.format(date);
}

/** `YYYY-MM-DD` → `dic` (short month, no trailing dot). */
export function formatMonthShort(day: string): string {
  const date = calendarDate(day);
  if (!date) return "";
  monthShortFormatter ??= new Intl.DateTimeFormat("es-CO", {
    month: "short",
    timeZone: "UTC",
  });
  return cleanComma(monthShortFormatter.format(date));
}

export function formatDayNumber(day: string): string {
  const date = calendarDate(day);
  return date ? String(date.getUTCDate()) : "";
}

export function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

let bogotaDateTimeFormatter: Intl.DateTimeFormat | null = null;

/** RFC 3339 instant → Bogotá calendar day (`YYYY-MM-DD`) and wall clock
 * (`HH:MM`, 24h). Returns null on an unparseable value. */
export function formatBogotaDateTime(instant: string | null | undefined): {
  day: string;
  time: string;
} | null {
  if (!instant) return null;
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return null;
  bogotaDateTimeFormatter ??= new Intl.DateTimeFormat("en-CA", {
    timeZone: BOGOTA_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = bogotaDateTimeFormatter.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = pick("hour");
  const minute = pick("minute");
  if (!year || !month || !day || !hour || !minute) return null;
  return { day: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

/** Planned minutes → timer string (`20:00`; `1:15:00` past the hour). */
export function formatClockMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "00:00";
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours > 0) return `${hours}:${String(mins).padStart(2, "0")}:00`;
  return `${String(mins).padStart(2, "0")}:00`;
}

/** Seconds → `MM:SS` (or `H:MM:SS` past the hour) for countdowns/clocks. */
export function formatClockSeconds(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "00:00";
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** Seconds → compact Spanish duration (`45 s`, `4 min`, `4 min 30 s`). */
export function formatDurationLabel(
  seconds: number | string | null | undefined,
): string | null {
  const total = toFiniteNumber(seconds);
  if (total === null) return null;
  const rounded = Math.max(0, Math.round(total));
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} h`);
  if (mins > 0) parts.push(`${mins} min`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs} s`);
  return parts.join(" ");
}

export function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function toStringList(value: string[] | string | null | undefined): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
}

export const PHASE_ORDER: readonly ExercisePhase[] = ["warmup", "main", "cooldown"];

export function normalizePhase(phase: string | null | undefined): ExercisePhase {
  const value = (phase ?? "").trim().toLowerCase();
  if (value === "warmup" || value === "calentamiento") return "warmup";
  if (value === "cooldown" || value === "enfriamiento") return "cooldown";
  return "main";
}

export function phaseIndex(phase: string | null | undefined): number {
  return PHASE_ORDER.indexOf(normalizePhase(phase));
}

export function sortWorkoutItems(
  items: ExerciseWorkoutItemWire[] | null | undefined,
): ExerciseWorkoutItemWire[] {
  if (!items) return [];
  return [...items].sort((a, b) => {
    const phaseDiff = phaseIndex(a.phase) - phaseIndex(b.phase);
    if (phaseDiff !== 0) return phaseDiff;
    return (a.position ?? 0) - (b.position ?? 0);
  });
}

/** Normalized warmup/main/cooldown minutes, or null when the backend did not
 * provide any split. Accepts numeric strings from JSON/Decimal columns. */
export function phaseMinutesOf(
  workout: ExerciseWorkoutWire | null | undefined,
): Partial<Record<ExercisePhase, number>> | null {
  const raw = workout?.phase_minutes;
  if (!raw || typeof raw !== "object") return null;
  const out: Partial<Record<ExercisePhase, number>> = {};
  let any = false;
  for (const phase of PHASE_ORDER) {
    const value = toFiniteNumber(raw[phase]);
    if (value !== null && value >= 0) {
      out[phase] = value;
      any = true;
    }
  }
  return any ? out : null;
}

function itemKeys(item: ExerciseWorkoutItemWire): {
  display: string;
  english: string | null;
} {
  const es = item.name_es?.trim() ?? "";
  const custom = item.custom_name?.trim() ?? "";
  const en = item.exercise_name?.trim() ?? "";
  const display = es || custom || en;
  const normalize = (text: string): string => text.toLocaleLowerCase("es");
  const english =
    en && display && normalize(en) !== normalize(display) ? en : null;
  return { display, english };
}

export function exerciseDisplayName(
  item: ExerciseWorkoutItemWire,
  fallback: string,
): { display: string; english: string | null } {
  const names = itemKeys(item);
  return {
    display: names.display || fallback,
    english: names.display ? names.english : names.english,
  };
}

export function exerciseEquipment(item: ExerciseWorkoutItemWire): string | null {
  const equipment = toStringList(item.equipment);
  return equipment.length > 0 ? equipment.join(", ") : null;
}
