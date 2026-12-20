/**
 * Pure helpers for body data UI (S1/T13).
 *
 * All numbers still come from the backend single calculation service; these
 * helpers only parse form input, format signed values and transform the body
 * response into chart/series/label shapes.
 */

import type {
  BodySummary,
  WeightTrend,
} from "@/lib/api/exercise";
import {
  capitalize,
  formatShortDate,
  isYmd,
  toFiniteNumber,
} from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";

export interface ParsedOptionalNumber {
  value: number | null;
  invalid: boolean;
}

/** Trimmed blank -> null; otherwise a positive decimal with at most 2 places
 * inside `[min, max]`. Mirrors the backend `NUMERIC(...,2)` input bounds. */
export function parseOptionalDecimalInRange(
  raw: string,
  min: number,
  max: number,
): ParsedOptionalNumber {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    return { value: null, invalid: true };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < min || value > max) {
    return { value: null, invalid: true };
  }
  return { value, invalid: false };
}

/** Trimmed blank -> null; otherwise an integer inside `[min, max]`. */
export function parseOptionalIntegerInRange(
  raw: string,
  min: number,
  max: number,
): ParsedOptionalNumber {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { value: null, invalid: true };
  }
  return { value, invalid: false };
}

/** Valid `YYYY-MM-DD` birth date in the backend accepted range: not before
 * 1900-01-01 and not in the future relative to Bogotá today. */
export function isValidBirthDate(raw: string, todayBogota: string): boolean {
  const trimmed = raw.trim();
  return (
    isYmd(trimmed) &&
    trimmed >= "1900-01-01" &&
    (!isYmd(todayBogota) || trimmed <= todayBogota)
  );
}

/** Spanish label for a backend `missing_fields` token. */
export function bodyMissingFieldLabel(field: string): string {
  switch (field.trim()) {
    case "height_cm":
      return t("exercise.body.missingFields.heightCm");
    case "birth_date":
      return t("exercise.body.missingFields.birthDate");
    case "weight_kg":
      return t("exercise.body.missingFields.weightKg");
    case "sex_for_formula":
      return t("exercise.body.missingFields.sexForFormula");
    case "activity_level":
      return t("exercise.body.missingFields.activityLevel");
    default:
      return field.trim() || t("exercise.body.missingFields.unknown");
  }
}

/** Backend `bmr_label` fallback derived from `bmr_source` (`estimación` vs
 * `manual`). Never invents a label when no BMR exists. */
export function bodyBmrLabel(
  source: string | null | undefined,
  label: string | null | undefined,
): string | null {
  const clean = label?.trim();
  if (clean) return clean;
  if (source === "manual") return t("exercise.body.labelManual");
  if (source === "estimation") return t("exercise.body.labelEstimation");
  return null;
}

/** Always `"estimación"` for a calculated TDEE, with the backend label winning
 * when present. */
export function bodyTdeeLabel(label: string | null | undefined): string | null {
  const clean = label?.trim();
  return clean || t("exercise.body.labelEstimation");
}

export function bodyMeasurementSourceLabel(source: string | null | undefined): string {
  const value = (source ?? "").trim().toLowerCase();
  if (value === "manual") return t("exercise.body.sources.manual");
  if (value === "agent") return t("exercise.body.sources.agent");
  if (value === "import") return t("exercise.body.sources.import");
  return (source ?? "").trim() || "—";
}

export function bmiCategoryDisplay(category: string | null | undefined): string {
  return capitalize((category ?? "").trim());
}

let signedKgFormatter: Intl.NumberFormat | null = null;

/** Signed kilogram delta (`+1,5 kg`, `-0,8 kg`, `0 kg`) in es-CO. */
export function formatSignedKg(value: number | null | undefined): string {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return "—";
  if (Math.abs(numeric) < 0.005) return "0 kg";
  signedKgFormatter ??= new Intl.NumberFormat("es-CO", {
    maximumFractionDigits: 2,
  });
  const sign = numeric > 0 ? "+" : "-";
  return `${sign}${signedKgFormatter.format(Math.abs(numeric))} kg`;
}

export interface BodyWeightChartPoint {
  date: string;
  label: string;
  weight: number;
  movingAverage: number | null;
}

export interface BodyWeightSeries {
  points: BodyWeightChartPoint[];
  targetWeight: number | null;
}

type BodySeriesInput = Pick<BodySummary, "measurements" | "target_weight"> & {
  trend?: Pick<WeightTrend, "moving_average_7d" | "target_weight"> | null;
};

function normalizeDay(value: string | null | undefined): string {
  return String(value ?? "").trim().slice(0, 10);
}

/** Ascending weight points for the chart with the backend 7-day moving average
 * attached by date (null when the backend returned none for that date). */
export function buildBodyWeightSeries(body: BodySeriesInput): BodyWeightSeries {
  const averages = new Map<string, number>();
  const rawAverages = Array.isArray(body.trend?.moving_average_7d)
    ? body.trend?.moving_average_7d ?? []
    : [];
  for (const point of rawAverages) {
    const date = normalizeDay(point?.date);
    const weight = toFiniteNumber(point?.weight);
    if (date && weight !== null) averages.set(date, weight);
  }
  const rawMeasurements = Array.isArray(body.measurements)
    ? body.measurements
    : [];
  const points = rawMeasurements
    .map((measurement) => {
      const date = normalizeDay(measurement?.date);
      const weight = toFiniteNumber(measurement?.weight);
      if (!date || weight === null) return null;
      return { date, weight };
    })
    .filter((point): point is { date: string; weight: number } => point !== null)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((point) => ({
      date: point.date,
      label: formatShortDate(point.date),
      weight: point.weight,
      movingAverage: averages.get(point.date) ?? null,
    }));
  return {
    points,
    targetWeight: toFiniteNumber(
      body.target_weight ?? body.trend?.target_weight ?? null,
    ),
  };
}
