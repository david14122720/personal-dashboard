"use client";

import dynamic from "next/dynamic";
import { useMemo, useState } from "react";
import DeckCard, { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import KpiTile from "@/components/ui/KpiTile";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  useExerciseBody,
  useExerciseBodyActions,
  useExerciseHistoryByExercise,
  useExerciseSessions,
  useExerciseStats,
  type BodyMeasurementPoint,
  type ExerciseHistoryEntryWire,
  type ExerciseProgressionWire,
  type ExerciseSetLogWire,
  type ExerciseSetSnapshotWire,
  type ExerciseStatsRange,
  type ExerciseStatsWire,
} from "@/lib/api/exercise";
import {
  bmiCategoryDisplay,
  bodyBmrLabel,
  bodyMeasurementSourceLabel,
  bodyMissingFieldLabel,
  bodyTdeeLabel,
  buildBodyWeightSeries,
  formatSignedKg,
} from "@/lib/exercise/body";
import {
  formatBogotaDateTime,
  formatLongDate,
  formatShortDate,
  toFiniteNumber,
} from "@/lib/exercise/exercise";
import { forceLabel, muscleLabel } from "@/lib/exercise/options";
import { usePrefersReducedMotion } from "@/lib/dashboard/useReducedMotion";
import { t, type EsKey } from "@/lib/i18n";
import type { ExerciseBarDatum, ExerciseLineDatum } from "./ExerciseCharts";
import {
  BulbIcon,
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  CoachStarIcon,
  DumbbellIcon,
  FocusIcon,
} from "./ExerciseIcons";
import ExerciseSubNav from "./ExerciseSubNav";
import WeightLogModal from "./WeightLogModal";

const RANGE_OPTIONS: Array<{ value: ExerciseStatsRange; labelKey: EsKey }> = [
  { value: "7d", labelKey: "exercise.progress.range7" },
  { value: "14d", labelKey: "exercise.progress.range14" },
  { value: "30d", labelKey: "exercise.progress.range30" },
  { value: "90d", labelKey: "exercise.progress.range90" },
];

type MuscleWindow = "7d" | "30d" | "range";
type ProgressMetric = "weight" | "reps" | "duration_seconds";

function ChartFallback({ height }: { height: number }) {
  return (
    <div
      aria-hidden="true"
      style={{ height }}
      className="w-full animate-pulse rounded-lg border border-hair bg-card motion-reduce:animate-none"
    />
  );
}

const ExerciseBarChart = dynamic(
  () => import("./ExerciseCharts").then((mod) => mod.ExerciseBarChart),
  {
    ssr: false,
    loading: () => <ChartFallback height={240} />,
  },
);

const ExerciseLineChart = dynamic(
  () => import("./ExerciseCharts").then((mod) => mod.ExerciseLineChart),
  {
    ssr: false,
    loading: () => <ChartFallback height={240} />,
  },
);

const BodyWeightChart = dynamic(() => import("./BodyWeightChart"), {
  ssr: false,
  loading: () => <ChartFallback height={260} />,
});

function ProgressSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.progress.loading")}
      aria-busy="true"
      className="space-y-4"
    >
      <div className="h-10 w-64 animate-pulse rounded-lg bg-hair motion-reduce:animate-none" />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3, 4, 5].map((key) => (
          <div
            key={key}
            className="h-24 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none"
          />
        ))}
      </div>
      <div className="h-72 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
    </div>
  );
}

function PillSelector<T extends string>({
  label,
  name,
  value,
  options,
  onChange,
}: {
  label: string;
  name: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">{label}</legend>
      <div className={`${deck.segmentedTrack} flex-wrap`}>
        {options.map((option) => (
          <label
            key={option.value}
            className={`relative ${
              value === option.value ? deck.segmentedActive : deck.segmentedInactive
            } inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center focus-within:ring-2 focus-within:ring-signal`}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              aria-label={option.label}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function formatNumber(value: number, maximumFractionDigits = 1): string {
  return new Intl.NumberFormat("es-CO", { maximumFractionDigits }).format(value);
}

function metricLabel(metric: ProgressMetric): string {
  if (metric === "weight") return t("exercise.progress.progressionMetricWeight");
  if (metric === "reps") return t("exercise.progress.progressionMetricReps");
  return t("exercise.progress.progressionMetricDuration");
}

function metricUnit(metric: ProgressMetric): string {
  if (metric === "weight") return t("exercise.progress.progressionUnitWeight");
  if (metric === "reps") return t("exercise.progress.progressionUnitReps");
  return t("exercise.progress.progressionUnitDuration");
}

function formatMetric(value: number, metric: ProgressMetric): string {
  return `${formatNumber(value)} ${metricUnit(metric)}`;
}

function progressionKey(entry: ExerciseProgressionWire): string {
  return entry.exercise_id ? `id:${entry.exercise_id}` : `name:${entry.exercise_name}`;
}

function progressionMetric(entry: ExerciseProgressionWire): ProgressMetric {
  const raw = (entry.trend_metric ?? "").trim();
  if (raw === "weight" || raw === "reps" || raw === "duration_seconds") return raw;
  const snapshot = entry.best_set ?? entry.latest_session?.best_set;
  if (snapshot?.weight != null) return "weight";
  if (snapshot?.reps != null) return "reps";
  if (snapshot?.duration_seconds != null) return "duration_seconds";
  return "reps";
}

function snapshotMetric(
  snapshot: ExerciseSetSnapshotWire | null | undefined,
  metric: ProgressMetric,
): number | null {
  if (!snapshot) return null;
  const raw =
    metric === "weight"
      ? snapshot.weight
      : metric === "reps"
        ? snapshot.reps
        : snapshot.duration_seconds;
  return toFiniteNumber(raw);
}

function compareSets(a: ExerciseSetLogWire, b: ExerciseSetLogWire): number {
  const weightA = toFiniteNumber(a.weight) ?? -1;
  const weightB = toFiniteNumber(b.weight) ?? -1;
  if (weightA !== weightB) return weightA - weightB;
  const repsA = toFiniteNumber(a.reps) ?? 0;
  const repsB = toFiniteNumber(b.reps) ?? 0;
  if (repsA !== repsB) return repsA - repsB;
  return (toFiniteNumber(a.duration_seconds) ?? 0) - (toFiniteNumber(b.duration_seconds) ?? 0);
}

function bestSnapshotFromLogs(logs: ExerciseSetLogWire[]): ExerciseSetSnapshotWire | null {
  if (logs.length === 0) return null;
  let best = logs[0];
  for (const log of logs.slice(1)) {
    if (compareSets(log, best) > 0) best = log;
  }
  return {
    reps: best.reps ?? null,
    duration_seconds: best.duration_seconds ?? null,
    weight: best.weight ?? null,
  };
}

function historyEntryMetric(
  entry: ExerciseHistoryEntryWire,
  metric: ProgressMetric,
): number | null {
  const snapshot = entry.best_set ?? bestSnapshotFromLogs(entry.sets ?? []);
  return snapshotMetric(snapshot, metric);
}

function effortTrendLabel(
  trend: string | null | undefined,
  up: EsKey,
  down: EsKey,
  flat: EsKey,
): string {
  const value = (trend ?? "").trim();
  if (value === "up") return t(up);
  if (value === "down") return t(down);
  if (value === "flat") return t(flat);
  return t("exercise.progress.effortTrendInsufficient");
}

function progressionTrendLabel(trend: string | null | undefined): string {
  const value = (trend ?? "").trim();
  if (value === "up") return t("exercise.progress.progressionTrendUp");
  if (value === "down") return t("exercise.progress.progressionTrendDown");
  if (value === "flat") return t("exercise.progress.progressionTrendFlat");
  return t("exercise.progress.progressionTrendInsufficient");
}

function windowAdherenceLabel(
  window: { planned?: number | string | null; completed?: number | string | null; percent?: number | string | null } | null | undefined,
): { value: string; caption: string } {
  const planned = toFiniteNumber(window?.planned) ?? 0;
  const completed = toFiniteNumber(window?.completed) ?? 0;
  const percent = toFiniteNumber(window?.percent);
  if (planned <= 0 || percent === null) {
    return { value: "—", caption: t("exercise.progress.kpiAdherenceEmpty") };
  }
  return {
    value: `${Math.round(percent)}%`,
    caption: t("exercise.progress.kpiAdherenceCaption", {
      completed: Math.round(completed),
      planned: Math.round(planned),
    }),
  };
}

function oddMetric(value: number | null, suffix: string): string {
  return value === null ? "—" : `${formatNumber(value)}${suffix}`;
}

function discrepancyTone(trend: string | null | undefined): string {
  const value = (trend ?? "").trim();
  if (value === "up") return "text-flow-soft";
  if (value === "down") return "text-warn-soft";
  return "text-muted";
}

export default function ProgressScreen() {
  const reduced = usePrefersReducedMotion();
  const [range, setRange] = useState<ExerciseStatsRange>("30d");
  const [muscleWindow, setMuscleWindow] = useState<MuscleWindow>("range");
  const [selectedKey, setSelectedKey] = useState("");

  const {
    data,
    error,
    isLoading,
    mutate: refetch,
  } = useExerciseStats(range);
  const bodyRead = useExerciseBody(range);
  const { removeMeasurement } = useExerciseBodyActions();
  const [weightModal, setWeightModal] = useState<
    { mode: "create" } | { mode: "edit"; measurement: BodyMeasurementPoint } | null
  >(null);
  const [deleteDate, setDeleteDate] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [bodySuccess, setBodySuccess] = useState<string | null>(null);
  const [bodyActionError, setBodyActionError] = useState<string | null>(null);

  const rangeFrom = data?.range?.from?.slice(0, 10) ?? "";
  const rangeTo = data?.range?.to?.slice(0, 10) ?? "";
  const sessionBounds =
    rangeFrom && rangeTo ? { from: rangeFrom, to: rangeTo } : null;
  const sessionsRead = useExerciseSessions(sessionBounds);

  const progression = useMemo(
    () => (Array.isArray(data?.progression) ? data.progression : []),
    [data],
  );
  const selectedProgression =
    progression.find((entry) => progressionKey(entry) === selectedKey) ??
    progression[0] ??
    null;
  const progressionHistory = useExerciseHistoryByExercise(
    selectedProgression?.exercise_id ?? null,
  );

  const showLoading = isLoading && data === undefined;
  const showError = Boolean(error) && data === undefined && !showLoading;

  if (showLoading) {
    return (
      <div className="mx-auto w-full max-w-[1600px]">
        <ExerciseSubNav />
        <ProgressSkeleton />
      </div>
    );
  }

  if (showError || !data) {
    return (
      <div className="mx-auto w-full max-w-[1600px]">
        <ExerciseSubNav />
        <div className="space-y-2">
          <SectionError
            message={t("exercise.progress.loadFailed")}
            onRetry={() => void refetch()}
          />
          <p className="text-xs text-muted">{t("exercise.progress.loadFailedHint")}</p>
        </div>
      </div>
    );
  }

  const stats = data as ExerciseStatsWire;
  const rangeDays =
    toFiniteNumber(stats.range?.days) ?? Number(range.replace("d", "")) ?? 30;

  const adherence = stats.adherence ?? {};
  const days7 = windowAdherenceLabel(adherence.days_7);
  const days30 = windowAdherenceLabel(adherence.days_30);
  const currentStreak = toFiniteNumber(adherence.current_streak_days);
  const bestStreak = toFiniteNumber(adherence.best_streak_days);
  const sessionsThisWeek = toFiniteNumber(stats.volume?.sessions_this_week);
  const minutesThisWeek = toFiniteNumber(stats.volume?.minutes_this_week);
  const distinct14 = toFiniteNumber(stats.variety?.distinct_exercises_14d);
  const distinct30 = toFiniteNumber(stats.variety?.distinct_exercises_30d);

  const weeklyBuckets = Array.isArray(stats.volume?.weekly)
    ? stats.volume?.weekly ?? []
    : [];
  const weeklyData: ExerciseBarDatum[] = weeklyBuckets.map((bucket, index) => {
    const start = (bucket.week_start ?? "").slice(0, 10);
    const minutes = toFiniteNumber(bucket.minutes);
    return {
      key: start || `week-${index}`,
      label: start ? formatShortDate(start) : String(index + 1),
      value: minutes ?? 0,
    };
  });
  const minutesWord = t("exercise.progress.unitMinutes");
  const seriesWord = t("exercise.progress.muscleSetsUnit");
  const rpeWord = t("exercise.progress.effortSeriesRpe");
  const energyWord = t("exercise.progress.effortSeriesEnergy");
  const weeklySummary = weeklyData
    .map(
      (entry) =>
        `${entry.label}: ${t("exercise.minutesShort", { n: formatNumber(entry.value) })}`,
    )
    .join("; ");
  const minutesAria = t("exercise.progress.minutesChartAria", {
    summary: weeklySummary,
  });

  const muscleKey =
    muscleWindow === "7d"
      ? "muscle_volume_7d"
      : muscleWindow === "30d"
        ? "muscle_volume_30d"
        : "muscle_volume_range";
  const muscleVolumeMap = stats.volume?.[muscleKey] ?? {};
  const muscleData: ExerciseBarDatum[] = Object.entries(muscleVolumeMap)
    .map(([muscle, volume]) => ({
      key: muscle,
      label: muscleLabel(muscle),
      value: toFiniteNumber(volume?.sets) ?? 0,
    }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 8);
  const muscleSummary = muscleData
    .map((entry) => `${entry.label}: ${formatNumber(entry.value)} ${seriesWord}`)
    .join("; ");
  const muscleAria = t("exercise.progress.muscleVolumeAria", {
    summary: muscleSummary,
  });

  const selectedMetric = selectedProgression
    ? progressionMetric(selectedProgression)
    : "reps";
  const historySessions = Array.isArray(progressionHistory.data?.sessions)
    ? progressionHistory.data?.sessions ?? []
    : [];
  const sortedHistory = [...historySessions].sort((a, b) => {
    const dateDiff = String(a.date ?? "").localeCompare(String(b.date ?? ""));
    if (dateDiff !== 0) return dateDiff;
    return String(a.started_at ?? "").localeCompare(String(b.started_at ?? ""));
  });
  const historyPoints = sortedHistory
    .map((entry, index) => {
      const value = historyEntryMetric(entry, selectedMetric);
      if (value === null) return null;
      const label = entry.date ? formatShortDate(entry.date) : String(index + 1);
      return { label, value };
    })
    .filter((entry): entry is { label: string; value: number } => entry !== null);
  const fallbackPoints: Array<{ label: string; value: number }> = [];
  if (selectedProgression) {
    for (const session of [
      selectedProgression.previous_session,
      selectedProgression.latest_session,
    ]) {
      const value = snapshotMetric(session?.best_set, selectedMetric);
      if (value === null) continue;
      fallbackPoints.push({
        label: session?.date ? formatShortDate(session.date) : "",
        value,
      });
    }
  }
  const progressionPoints =
    historyPoints.length > 0 ? historyPoints : fallbackPoints;
  const progressionRows: ExerciseLineDatum[] = progressionPoints.map(
    (point, index) => ({
      label: point.label || String(index + 1),
      value: point.value,
    }),
  );
  const progressionSummary = progressionPoints
    .map((point) => `${point.label || "—"}: ${formatMetric(point.value, selectedMetric)}`)
    .join("; ");
  const progressionAria = selectedProgression
    ? t("exercise.progress.progressionChartAria", {
        name: selectedProgression.exercise_name,
        summary: progressionSummary,
      })
    : t("exercise.progress.progressionTitle");
  const latestValue = selectedProgression
    ? snapshotMetric(selectedProgression.latest_session?.best_set, selectedMetric) ??
      snapshotMetric(selectedProgression.best_set, selectedMetric)
    : null;
  const previousValue = selectedProgression
    ? snapshotMetric(selectedProgression.previous_session?.best_set, selectedMetric)
    : null;
  const progressionDelta =
    latestValue !== null && previousValue !== null ? latestValue - previousValue : null;

  const sessionsRange = Array.isArray(sessionsRead.data) ? sessionsRead.data : [];
  const effortCandidates = [...sessionsRange]
    .sort((a, b) =>
      String(a.started_at ?? "").localeCompare(String(b.started_at ?? "")),
    )
    .map((session, index): ExerciseLineDatum | null => {
      const rpe = toFiniteNumber(session.rpe);
      const energy = toFiniteNumber(session.energy);
      if (rpe === null && energy === null) return null;
      const stamp = formatBogotaDateTime(session.started_at);
      const label = stamp ? formatShortDate(stamp.day) : String(index + 1);
      return { label, rpe, energy };
    });
  const effortRows = effortCandidates.filter(
    (row): row is ExerciseLineDatum => row !== null,
  );
  const effortSummary = effortRows
    .map(
      (row) =>
        `${row.label}: ${rpeWord} ${
          row.rpe === null ? "—" : formatNumber(Number(row.rpe))
        }, ${energyWord} ${
          row.energy === null ? "—" : formatNumber(Number(row.energy))
        }`,
    )
    .join("; ");
  const effortAria = t("exercise.progress.effortChartAria", {
    summary: effortSummary,
  });

  const effort = stats.effort ?? {};
  const effortDuration = effort.duration ?? {};
  const compared = toFiniteNumber(effortDuration.sessions_compared) ?? 0;
  const actualMinutes = toFiniteNumber(effortDuration.actual_minutes_total);
  const plannedMinutes = toFiniteNumber(effortDuration.planned_minutes_total);
  const durationPercent = toFiniteNumber(effortDuration.actual_vs_planned_percent);
  const quickComplete = toFiniteNumber(effortDuration.quick_complete_sessions_range) ?? 0;
  const discomforts = Array.isArray(effort.discomforts) ? effort.discomforts : [];

  const balanceMuscleMap = stats.balance?.by_muscle_group ?? {};
  const balanceMuscleData: ExerciseBarDatum[] = Object.entries(balanceMuscleMap)
    .map(([muscle, entry]) => ({
      key: muscle,
      label: muscle === "unknown" ? t("exercise.progress.balanceUnknown") : muscleLabel(muscle),
      value: toFiniteNumber(entry?.sets) ?? 0,
      percent: toFiniteNumber(entry?.percent) ?? 0,
    }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);
  const balanceMuscleSummary = balanceMuscleData
    .map((entry) => {
      const original = balanceMuscleMap[entry.key];
      const percent = toFiniteNumber(original?.percent) ?? 0;
      return `${entry.label}: ${formatNumber(entry.value)} ${seriesWord} (${formatNumber(percent)}%)`;
    })
    .join("; ");
  const balanceMuscleAria = t("exercise.progress.balanceMuscleAria", {
    summary: balanceMuscleSummary,
  });

  const balanceForceMap = stats.balance?.by_force ?? {};
  const forceTokens: Record<string, `--color-${string}`> = {
    push: "--color-signal",
    pull: "--color-flow",
    static: "--color-warn",
    unknown: "--color-muted",
  };
  const balanceForceData: ExerciseBarDatum[] = ["push", "pull", "static", "unknown"]
    .map((force) => {
      const entry = balanceForceMap[force];
      const label =
        force === "unknown" ? t("exercise.progress.balanceUnknown") : forceLabel(force);
      return {
        key: force,
        label,
        value: toFiniteNumber(entry?.sets) ?? 0,
        colorToken: forceTokens[force] ?? "--color-signal",
      };
    })
    .filter((entry) => entry.value > 0);
  const balanceForceSummary = balanceForceData
    .map((entry) => {
      const percent = toFiniteNumber(balanceForceMap[entry.key]?.percent) ?? 0;
      return `${entry.label}: ${formatNumber(entry.value)} ${seriesWord} (${formatNumber(percent)}%)`;
    })
    .join("; ");
  const balanceForceAria = t("exercise.progress.balanceForceAria", {
    summary: balanceForceSummary,
  });

  const hints = (Array.isArray(stats.hints) ? stats.hints : []).filter(
    (hint) => hint.trim() !== "",
  );
  const topRepeated = Array.isArray(stats.variety?.top_repeated)
    ? stats.variety?.top_repeated ?? []
    : [];
  const stale = Array.isArray(stats.variety?.stale) ? stats.variety?.stale ?? [] : [];

  const bodyData = bodyRead.data;
  const bodyLoading = bodyRead.isLoading && bodyData === undefined;
  const bodyLoadError =
    Boolean(bodyRead.error) && bodyData === undefined && !bodyLoading;
  const bodyMeasurements: BodyMeasurementPoint[] =
    bodyData && Array.isArray(bodyData.measurements) ? bodyData.measurements : [];
  const bodySeries = buildBodyWeightSeries({
    measurements: bodyMeasurements,
    target_weight: bodyData?.target_weight ?? null,
    trend: bodyData?.trend ?? null,
  });
  const bodyMissing = Array.isArray(bodyData?.missing_fields)
    ? bodyData.missing_fields.filter((field) => field.trim() !== "")
    : [];
  const bodyMissingLabels = Array.from(new Set(bodyMissing.map(bodyMissingFieldLabel)));
  const bodyHints = Array.isArray(bodyData?.hints)
    ? bodyData.hints.filter((hint) => hint.trim() !== "")
    : [];
  const bodyWeight = toFiniteNumber(bodyData?.current_weight);
  const change30 = toFiniteNumber(bodyData?.trend?.change_30d);
  const bodyBmi = toFiniteNumber(bodyData?.bmi);
  const bodyBmiCategory = bmiCategoryDisplay(bodyData?.bmi_category);
  const bodyBmiNote = bodyData?.bmi_note?.trim() ?? "";
  const bodyBmr = toFiniteNumber(bodyData?.bmr_kcal);
  const bmrOriginLabel =
    bodyBmr !== null ? bodyBmrLabel(bodyData?.bmr_source, bodyData?.bmr_label) : null;
  const bodyTdee = toFiniteNumber(bodyData?.tdee_kcal);
  const tdeeOriginLabel =
    bodyTdee !== null ? bodyTdeeLabel(bodyData?.tdee_label) : null;
  const bodyChartSummary = bodySeries.points
    .map((point) =>
      point.movingAverage !== null
        ? t("exercise.body.chartPointAverage", {
            date: point.label,
            weight: formatNumber(point.weight, 2),
            average: formatNumber(point.movingAverage, 2),
          })
        : t("exercise.body.chartPoint", {
            date: point.label,
            weight: formatNumber(point.weight, 2),
          }),
    )
    .join("; ");
  const bodyChartAria = t("exercise.body.chartAria", {
    summary: bodyChartSummary,
    target:
      bodySeries.targetWeight !== null
        ? t("exercise.body.chartTargetAria", {
            target: formatNumber(bodySeries.targetWeight, 2),
          })
        : "",
  });

  async function handleDeleteMeasurement(date: string): Promise<void> {
    if (deletePending) return;
    setBodyActionError(null);
    setBodySuccess(null);
    setDeletePending(true);
    try {
      await removeMeasurement(date);
      setDeleteDate(null);
      setBodySuccess(t("exercise.body.measurementDeleted"));
    } catch (err) {
      setBodyActionError(serverMessage(err, t("exercise.body.deleteFailed")));
    } finally {
      setDeletePending(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.progress.eyebrow")}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.progress.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("exercise.progress.subtitle")}
          </p>
        </div>
        <PillSelector
          label={t("exercise.progress.rangeLabel")}
          name="exercise-progress-range"
          value={range}
          options={RANGE_OPTIONS.map((option) => ({
            value: option.value,
            label: t(option.labelKey),
          }))}
          onChange={setRange}
        />
      </header>

      <section
        aria-label={t("exercise.progress.kpisLabel")}
        className="mb-5 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4"
      >
        <KpiTile
          label={t("exercise.progress.kpiCurrentStreak")}
          icon={<CoachStarIcon className="h-4 w-4" />}
          signal
          glow="corner"
          value={currentStreak !== null ? String(Math.round(currentStreak)) : "—"}
          unit={t("exercise.progress.unitDays")}
          valueClass={deck.kpiValueSignal}
        />
        <KpiTile
          label={t("exercise.progress.kpiBestStreak")}
          icon={<CheckIcon className="h-4 w-4" />}
          value={bestStreak !== null ? String(Math.round(bestStreak)) : "—"}
          unit={t("exercise.progress.unitDays")}
          valueClass={deck.kpiValue}
        />
        <KpiTile
          label={t("exercise.progress.kpiSessionsWeek")}
          icon={<DumbbellIcon className="h-4 w-4" />}
          value={sessionsThisWeek !== null ? String(Math.round(sessionsThisWeek)) : "—"}
          unit={t("exercise.progress.unitSessions")}
          valueClass={deck.kpiValue}
        />
        <KpiTile
          label={t("exercise.progress.kpiMinutesWeek")}
          icon={<ClockIcon className="h-4 w-4" />}
          value={minutesThisWeek !== null ? formatNumber(minutesThisWeek) : "—"}
          unit={t("exercise.progress.unitMinutes")}
          valueClass={deck.kpiValue}
        />
        <KpiTile
          label={t("exercise.progress.kpiAdherence7")}
          icon={<CalendarIcon className="h-4 w-4" />}
          glow="hairline"
          value={days7.value}
          valueClass={deck.kpiValueFlow}
        >
          <p className={deck.kpiFooter}>{days7.caption}</p>
        </KpiTile>
        <KpiTile
          label={t("exercise.progress.kpiAdherence30")}
          icon={<CalendarIcon className="h-4 w-4" />}
          value={days30.value}
          valueClass={deck.kpiValueFlow}
        >
          <p className={deck.kpiFooter}>{days30.caption}</p>
        </KpiTile>
        <KpiTile
          label={t("exercise.progress.kpiDistinctExercises")}
          icon={<FocusIcon className="h-4 w-4" />}
          value={distinct14 !== null ? String(Math.round(distinct14)) : "—"}
          unit={t("exercise.progress.unitDistinct")}
          valueClass={deck.kpiValue}
        >
          <p className={deck.kpiFooter}>
            {distinct30 !== null
              ? t("exercise.progress.kpiDistinctHint", { n: Math.round(distinct30) })
              : "—"}
          </p>
        </KpiTile>
      </section>

      <section aria-label={t("exercise.body.sectionLabel")} className="mb-5">
        <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
              {t("exercise.body.eyebrow")}
            </p>
            <h2 className="mt-1 font-display text-2xl font-semibold tracking-[-0.01em] text-instrument">
              {t("exercise.body.title")}
            </h2>
            <p className="mt-0.5 text-sm leading-5 text-muted">
              {t("exercise.body.subtitle")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setBodyActionError(null);
              setBodySuccess(null);
              setWeightModal({ mode: "create" });
            }}
            className={`${deck.signalAction} min-h-11 shrink-0`}
          >
            {t("exercise.body.registerWeight")}
          </button>
        </div>
        <p className="mb-3 text-xs leading-4 text-muted">
          {t("exercise.body.note")}
        </p>

        {bodySuccess ? (
          <p role="status" className={`${deck.successBanner} mb-3`}>
            {bodySuccess}
          </p>
        ) : null}
        {bodyActionError ? (
          <p role="alert" className={`${deck.alertBanner} mb-3`}>
            {bodyActionError}
          </p>
        ) : null}

        {bodyLoading ? (
          <div
            role="status"
            aria-label={t("exercise.body.loading")}
            aria-busy="true"
            className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4"
          >
            {[0, 1, 2, 3].map((key) => (
              <div
                key={key}
                className="h-24 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : bodyLoadError ? (
          <div className="space-y-2">
            <SectionError
              message={t("exercise.body.loadFailed")}
              onRetry={() => void bodyRead.mutate()}
            />
            <p className="text-xs text-muted">{t("exercise.body.loadFailedHint")}</p>
          </div>
        ) : bodyData ? (
          <div className="flex flex-col gap-4">
            {bodyMissingLabels.length > 0 ? (
              <div
                role="status"
                className="rounded-xl border border-warn/40 bg-warn/[0.08] p-4"
              >
                <p className="font-display text-sm font-semibold text-instrument">
                  {t("exercise.body.missingTitle")}
                </p>
                <p className="mt-1 text-xs leading-4 text-muted">
                  {t("exercise.body.missingDescription")}
                </p>
                <ul
                  aria-label={t("exercise.body.missingListLabel")}
                  className="mt-2 flex flex-wrap gap-1.5"
                >
                  {bodyMissingLabels.map((label) => (
                    <li
                      key={label}
                      className="rounded-md border border-warn/30 bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim"
                    >
                      {label}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <section
              aria-label={t("exercise.body.kpisLabel")}
              className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4"
            >
              <KpiTile
                label={t("exercise.body.kpiWeight")}
                icon={<DumbbellIcon className="h-4 w-4" />}
                signal
                glow="corner"
                value={bodyWeight !== null ? formatNumber(bodyWeight, 2) : "—"}
                unit={bodyWeight !== null ? "kg" : undefined}
                valueClass={bodyWeight !== null ? deck.kpiValueSignal : deck.kpiValue}
              >
                <p className={deck.kpiFooter}>
                  {t("exercise.body.change30", { value: formatSignedKg(change30) })}
                </p>
              </KpiTile>
              <KpiTile
                label={t("exercise.body.kpiBmi")}
                icon={<FocusIcon className="h-4 w-4" />}
                value={bodyBmi !== null ? formatNumber(bodyBmi, 1) : "—"}
                valueClass={deck.kpiValue}
              >
                {bodyBmiCategory ? (
                  <div className="mt-2">
                    <span className="inline-flex items-center rounded-full border border-hair bg-panel px-2.5 py-1 font-mono text-[11px] font-semibold text-instrument-dim">
                      {bodyBmiCategory}
                    </span>
                  </div>
                ) : null}
                {bodyBmiNote ? (
                  <p className="mt-2 break-words text-[11px] leading-4 text-muted">
                    {bodyBmiNote}
                  </p>
                ) : null}
              </KpiTile>
              <KpiTile
                label={t("exercise.body.kpiBmr")}
                icon={<CoachStarIcon className="h-4 w-4" />}
                value={bodyBmr !== null ? formatNumber(bodyBmr, 0) : "—"}
                unit={bodyBmr !== null ? t("exercise.body.kpiKcalUnit") : undefined}
                valueClass={deck.kpiValue}
              >
                {bmrOriginLabel ? (
                  <p className={deck.kpiFooter}>{bmrOriginLabel}</p>
                ) : null}
              </KpiTile>
              <KpiTile
                label={t("exercise.body.kpiTdee")}
                icon={<ClockIcon className="h-4 w-4" />}
                value={bodyTdee !== null ? formatNumber(bodyTdee, 0) : "—"}
                unit={bodyTdee !== null ? t("exercise.body.kpiKcalUnit") : undefined}
                valueClass={deck.kpiValue}
              >
                {tdeeOriginLabel ? (
                  <p className={deck.kpiFooter}>{tdeeOriginLabel}</p>
                ) : null}
              </KpiTile>
            </section>

            <DeckCard
              title={t("exercise.body.chartTitle")}
              hint={t("exercise.body.chartHint")}
            >
              <BodyWeightChart
                points={bodySeries.points}
                targetWeight={bodySeries.targetWeight}
                ariaLabel={bodyChartAria}
                animate={!reduced}
              />
            </DeckCard>

            <DeckCard
              title={t("exercise.body.historyTitle")}
              hint={t("exercise.body.historyHint")}
            >
              {bodyMeasurements.length === 0 ? (
                <DeckEmptyState
                  icon={<DumbbellIcon className="h-5 w-5" />}
                  title={t("exercise.body.historyEmptyTitle")}
                  hint={t("exercise.body.historyEmptyHint")}
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                    <caption className="sr-only">
                      {t("exercise.body.historyCaption")}
                    </caption>
                    <thead>
                      <tr className="border-b border-hair text-[11px] font-bold uppercase tracking-wider text-faint">
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colDate")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colWeight")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colBodyFat")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colWaist")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colNotes")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colSource")}
                        </th>
                        <th scope="col" className="px-2 py-2">
                          {t("exercise.body.colActions")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {bodyMeasurements.map((measurement) => {
                        const rowDate = formatLongDate(measurement.date);
                        const rowWeight = toFiniteNumber(measurement.weight);
                        const rowFat = toFiniteNumber(measurement.body_fat);
                        const rowWaist = toFiniteNumber(measurement.waist);
                        const rowNotes = measurement.notes?.trim() ?? "";
                        return (
                          <tr
                            key={measurement.date}
                            className="border-b border-hair/70 align-top"
                          >
                            <th
                              scope="row"
                              className="whitespace-nowrap px-2 py-3 font-mono text-[11px] font-semibold text-instrument-dim"
                            >
                              {rowDate}
                            </th>
                            <td className="px-2 py-3 font-mono text-instrument-dim">
                              {rowWeight !== null
                                ? `${formatNumber(rowWeight, 2)} kg`
                                : "—"}
                            </td>
                            <td className="px-2 py-3 font-mono text-instrument-dim">
                              {rowFat !== null
                                ? `${formatNumber(rowFat, 2)} %`
                                : "—"}
                            </td>
                            <td className="px-2 py-3 font-mono text-instrument-dim">
                              {rowWaist !== null
                                ? `${formatNumber(rowWaist, 2)} cm`
                                : "—"}
                            </td>
                            <td className="max-w-[240px] break-words px-2 py-3 text-instrument-dim">
                              {rowNotes || "—"}
                            </td>
                            <td className="px-2 py-3 text-instrument-dim">
                              {bodyMeasurementSourceLabel(measurement.source)}
                            </td>
                            <td className="px-2 py-3">
                              {deleteDate === measurement.date ? (
                                <div
                                  role="group"
                                  aria-label={t("exercise.body.deleteConfirmLabel", {
                                    date: rowDate,
                                  })}
                                  className="flex min-w-[200px] flex-col gap-2"
                                >
                                  <p className="text-[11px] leading-4 text-muted">
                                    {t("exercise.body.deleteConfirmQuestion", {
                                      date: rowDate,
                                    })}
                                  </p>
                                  <div className="flex flex-wrap gap-2">
                                    <button
                                      type="button"
                                      disabled={deletePending}
                                      aria-busy={deletePending}
                                      onClick={() =>
                                        void handleDeleteMeasurement(measurement.date)
                                      }
                                      className={`${deck.dangerAction} min-h-11`}
                                    >
                                      {deletePending
                                        ? t("exercise.body.deleting")
                                        : t("exercise.body.deleteConfirmAction")}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletePending}
                                      onClick={() => setDeleteDate(null)}
                                      className={`${deck.ghostButton} min-h-11`}
                                    >
                                      {t("exercise.body.cancel")}
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex flex-wrap gap-2">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setBodyActionError(null);
                                      setBodySuccess(null);
                                      setWeightModal({
                                        mode: "edit",
                                        measurement,
                                      });
                                    }}
                                    aria-label={t("exercise.body.editLabel", {
                                      date: rowDate,
                                    })}
                                    className={`${deck.signalAction} min-h-11 px-3`}
                                  >
                                    {t("exercise.body.edit")}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setDeleteDate(measurement.date);
                                      setBodyActionError(null);
                                      setBodySuccess(null);
                                    }}
                                    aria-label={t("exercise.body.deleteLabel", {
                                      date: rowDate,
                                    })}
                                    className={`${deck.dangerAction} min-h-11`}
                                  >
                                    {t("exercise.body.delete")}
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </DeckCard>

            {bodyHints.length > 0 ? (
              <DeckCard
                title={t("exercise.body.hintsTitle")}
                hint={t("exercise.body.hintsHint")}
              >
                <ul
                  aria-label={t("exercise.body.hintsListLabel")}
                  className="flex flex-col gap-2"
                >
                  {bodyHints.map((hint, index) => (
                    <li
                      key={`${index}-${hint.slice(0, 24)}`}
                      className="flex items-start gap-2 rounded-lg border border-hair bg-panel/60 px-3 py-2.5 text-xs leading-4 text-instrument-dim"
                    >
                      <BulbIcon className="mt-px h-4 w-4 shrink-0 text-signal" />
                      <span className="break-words">{hint}</span>
                    </li>
                  ))}
                </ul>
              </DeckCard>
            ) : null}
          </div>
        ) : null}
      </section>

      {weightModal ? (
        <WeightLogModal
          mode={weightModal.mode}
          measurement={
            weightModal.mode === "edit" ? weightModal.measurement : null
          }
          onClose={() => setWeightModal(null)}
          onSaved={(message) => setBodySuccess(message)}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <DeckCard
          title={t("exercise.progress.minutesWeekTitle")}
          hint={t("exercise.progress.minutesWeekHint")}
        >
          {weeklyData.length === 0 ? (
            <DeckEmptyState
              icon={<ClockIcon className="h-5 w-5" />}
              title={t("exercise.progress.minutesChartEmpty")}
              hint={t("exercise.progress.minutesChartEmptyHint")}
            />
          ) : (
            <div className="flex flex-col gap-3">
              <ExerciseBarChart
                data={weeklyData}
                ariaLabel={minutesAria}
                emptyTitle={t("exercise.progress.minutesChartEmpty")}
                emptyHint={t("exercise.progress.minutesChartEmptyHint")}
                seriesLabel={t("exercise.progress.minutesSeries")}
                animate={!reduced}
                valueSuffix={minutesWord}
              />
              {weeklyData.every((entry) => entry.value === 0) ? (
                <p className="text-xs text-muted">
                  {t("exercise.progress.minutesChartEmptyHint")}
                </p>
              ) : null}
            </div>
          )}
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.muscleVolumeTitle")}
          hint={t("exercise.progress.muscleVolumeHint")}
          headerClassName={deck.sectionHeaderWrap}
          action={
            <PillSelector
              label={t("exercise.progress.muscleWindowLabel")}
              name="exercise-muscle-window"
              value={muscleWindow}
              options={[
                { value: "7d", label: t("exercise.progress.muscleWindow7") },
                { value: "30d", label: t("exercise.progress.muscleWindow30") },
                {
                  value: "range",
                  label: t("exercise.progress.muscleWindowRange", { n: rangeDays }),
                },
              ]}
              onChange={setMuscleWindow}
            />
          }
        >
          <ExerciseBarChart
            data={muscleData}
            ariaLabel={muscleAria}
            emptyTitle={t("exercise.progress.muscleVolumeEmpty")}
            emptyHint={t("exercise.progress.muscleVolumeEmptyHint")}
            seriesLabel={t("exercise.progress.muscleSeries")}
            animate={!reduced}
            valueSuffix={seriesWord}
          />
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.progressionTitle")}
          hint={t("exercise.progress.progressionHint")}
        >
          {progression.length === 0 || !selectedProgression ? (
            <DeckEmptyState
              icon={<DumbbellIcon className="h-5 w-5" />}
              title={t("exercise.progress.progressionEmpty")}
              hint={t("exercise.progress.progressionEmptyHint")}
            />
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="exercise-progress-exercise" className={deck.fieldLabel}>
                  {t("exercise.progress.progressionSelectLabel")}
                </label>
                <select
                  id="exercise-progress-exercise"
                  value={selectedKey || progressionKey(selectedProgression)}
                  onChange={(event) => setSelectedKey(event.target.value)}
                  className={`${deck.fieldInput} text-sm`}
                >
                  {progression.map((entry) => (
                    <option key={progressionKey(entry)} value={progressionKey(entry)}>
                      {entry.exercise_name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className={`${deck.countPill}`}>
                  {metricLabel(selectedMetric)}
                </span>
                <span className="text-xs leading-4 text-muted">
                  {Math.round(toFiniteNumber(selectedProgression.total_sessions) ?? 0) === 1
                    ? t("exercise.progress.progressionSessionsOne")
                    : t("exercise.progress.progressionSessions", {
                        n: Math.round(
                          toFiniteNumber(selectedProgression.total_sessions) ?? 0,
                        ),
                      })}
                </span>
                <span
                  className={`inline-flex items-center rounded-full border border-hair bg-panel px-2.5 py-1 font-mono text-[11px] font-semibold ${discrepancyTone(
                    selectedProgression.trend,
                  )}`}
                >
                  {progressionTrendLabel(selectedProgression.trend)}
                </span>
              </div>

              {selectedProgression.exercise_id &&
              progressionHistory.isLoading &&
              !progressionHistory.data ? (
                <p role="status" className="text-xs text-muted">
                  {t("exercise.progress.progressionHistoryLoading")}
                </p>
              ) : null}
              {selectedProgression.exercise_id && progressionHistory.error ? (
                <p role="alert" className="text-xs text-alert-soft">
                  {t("exercise.progress.progressionHistoryFailed")}
                </p>
              ) : null}

              <ExerciseLineChart
                data={progressionRows}
                series={[
                  {
                    key: "value",
                    label: metricLabel(selectedMetric),
                    token: "--color-signal",
                  },
                ]}
                ariaLabel={progressionAria}
                emptyTitle={t("exercise.progress.progressionChartEmpty")}
                animate={!reduced}
                formatValue={(value) => formatMetric(value, selectedMetric)}
              />

              <div>
                <h3 className="font-display text-sm font-semibold text-instrument">
                  {t("exercise.progress.progressionComparisonTitle")}
                </h3>
                <dl className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-hair bg-panel/60 p-3">
                    <dt className={deck.fieldLabel}>
                      {t("exercise.progress.progressionLatest")}
                    </dt>
                    <dd className="mt-1 font-mono text-sm font-semibold text-instrument">
                      {latestValue !== null
                        ? t("exercise.progress.progressionComparisonLatest", {
                            value: formatMetric(latestValue, selectedMetric),
                          })
                        : "—"}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-hair bg-panel/60 p-3">
                    <dt className={deck.fieldLabel}>
                      {t("exercise.progress.progressionPrevious")}
                    </dt>
                    <dd className="mt-1 font-mono text-sm font-semibold text-instrument">
                      {previousValue !== null
                        ? t("exercise.progress.progressionComparisonPrevious", {
                            value: formatMetric(previousValue, selectedMetric),
                          })
                        : t("exercise.progress.progressionComparisonNone")}
                    </dd>
                  </div>
                </dl>
                {progressionDelta !== null ? (
                  <p className="mt-2 text-xs text-muted">
                    <span
                      className={`font-mono font-semibold ${discrepancyTone(
                        progressionDelta > 0
                          ? "up"
                          : progressionDelta < 0
                            ? "down"
                            : "flat",
                      )}`}
                    >
                      {progressionDelta > 0 ? "+" : ""}
                      {formatMetric(progressionDelta, selectedMetric)}
                    </span>
                    {" · "}
                    {t("exercise.progress.progressionBestSet")}:{" "}
                    {selectedProgression.best_set
                      ? formatMetric(
                          snapshotMetric(selectedProgression.best_set, selectedMetric) ?? 0,
                          selectedMetric,
                        )
                      : "—"}
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.effortTitle")}
          hint={t("exercise.progress.effortHint")}
        >
          <div className="flex flex-col gap-4">
            {sessionsRead.error ? (
              <p role="alert" className="text-xs text-alert-soft">
                {t("exercise.progress.effortSessionsFailed")}
              </p>
            ) : null}
            <ExerciseLineChart
              data={effortRows}
              series={[
                {
                  key: "rpe",
                  label: t("exercise.progress.effortSeriesRpe"),
                  token: "--color-signal",
                },
                {
                  key: "energy",
                  label: t("exercise.progress.effortSeriesEnergy"),
                  token: "--color-flow",
                  dashed: true,
                },
              ]}
              ariaLabel={effortAria}
              emptyTitle={t("exercise.progress.effortChartEmpty")}
              emptyHint={t("exercise.progress.effortChartEmptyHint")}
              animate={!reduced}
              yDomain={[0, 10]}
              formatValue={(value) => formatNumber(value, 0)}
            />

            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-lg border border-hair bg-panel/60 p-3">
                <dt className={deck.fieldLabel}>
                  {t("exercise.progress.effortAvgRpe")}
                </dt>
                <dd className="mt-1 flex flex-wrap items-baseline gap-2 text-xs text-instrument-dim">
                  <span>
                    {t("exercise.progress.effortWindow7")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_rpe_7d), "")}
                    </strong>
                  </span>
                  <span>
                    {t("exercise.progress.effortWindow30")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_rpe_30d), "")}
                    </strong>
                  </span>
                  <span>
                    {t("exercise.progress.effortWindowRange")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_rpe_range), "")}
                    </strong>
                  </span>
                </dd>
                <p
                  className={`mt-1 text-[11px] font-semibold ${discrepancyTone(
                    effort.rpe_trend,
                  )}`}
                >
                  {effortTrendLabel(
                    effort.rpe_trend,
                    "exercise.progress.effortTrendUp",
                    "exercise.progress.effortTrendDown",
                    "exercise.progress.effortTrendFlat",
                  )}
                </p>
              </div>
              <div className="rounded-lg border border-hair bg-panel/60 p-3">
                <dt className={deck.fieldLabel}>
                  {t("exercise.progress.effortAvgEnergy")}
                </dt>
                <dd className="mt-1 flex flex-wrap items-baseline gap-2 text-xs text-instrument-dim">
                  <span>
                    {t("exercise.progress.effortWindow7")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_energy_7d), "")}
                    </strong>
                  </span>
                  <span>
                    {t("exercise.progress.effortWindow30")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_energy_30d), "")}
                    </strong>
                  </span>
                  <span>
                    {t("exercise.progress.effortWindowRange")}:{" "}
                    <strong className="font-mono text-instrument">
                      {oddMetric(toFiniteNumber(effort.avg_energy_range), "")}
                    </strong>
                  </span>
                </dd>
                <p
                  className={`mt-1 text-[11px] font-semibold ${discrepancyTone(
                    effort.energy_trend,
                  )}`}
                >
                  {effortTrendLabel(
                    effort.energy_trend,
                    "exercise.progress.effortTrendUp",
                    "exercise.progress.effortTrendDown",
                    "exercise.progress.effortTrendFlat",
                  )}
                </p>
              </div>
            </dl>

            <div>
              <h3 className="font-display text-sm font-semibold text-instrument">
                {t("exercise.progress.effortDiscomfortsTitle")}
              </h3>
              <p className="mt-0.5 text-[11px] text-muted">
                {discomforts.length === 0
                  ? t("exercise.progress.effortNoDiscomforts")
                  : discomforts.length === 1
                    ? t("exercise.progress.effortDiscomfortsCountOne")
                    : t("exercise.progress.effortDiscomfortsCount", {
                        n: discomforts.length,
                      })}
              </p>
              {discomforts.length > 0 ? (
                <ul className="mt-2 flex flex-col gap-1.5">
                  {discomforts.map((entry, index) => (
                    <li
                      key={`${entry.session_id ?? "discomfort"}-${index}`}
                      className="rounded-lg border border-hair bg-panel/60 px-2.5 py-2 text-xs leading-4 text-instrument-dim"
                    >
                      <span className="font-mono text-[11px] text-muted">
                        {entry.date ? formatLongDate(entry.date) : "—"}
                      </span>
                      {" · "}
                      <span className="break-words">{entry.discomfort}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>

            <div>
              <h3 className="font-display text-sm font-semibold text-instrument">
                {t("exercise.progress.effortDurationTitle")}
              </h3>
              {compared > 0 ? (
                <div className="mt-2 flex flex-col gap-1 text-xs leading-5 text-instrument-dim">
                  <p>
                    {Math.round(compared) === 1
                      ? t("exercise.progress.effortDurationComparedOne")
                      : t("exercise.progress.effortDurationCompared", {
                          n: Math.round(compared),
                        })}
                  </p>
                  <p>
                    {t("exercise.progress.effortDurationActual")}:{" "}
                    <strong className="font-mono text-instrument">
                      {actualMinutes !== null
                      ? `${formatNumber(actualMinutes)} ${minutesWord}`
                      : "—"}
                    </strong>
                    {" · "}
                    {t("exercise.progress.effortDurationPlanned")}:{" "}
                    <strong className="font-mono text-instrument">
                      {plannedMinutes !== null
                        ? `${formatNumber(plannedMinutes)} ${minutesWord}`
                        : "—"}
                    </strong>
                  </p>
                  {durationPercent !== null ? (
                    <p className="text-muted">
                      {t("exercise.progress.effortDurationPercent", {
                        pct: formatNumber(durationPercent),
                      })}
                    </p>
                  ) : null}
                  {quickComplete > 0 ? (
                    <p className="text-muted">
                      {Math.round(quickComplete) === 1
                        ? t("exercise.progress.effortQuickCompleteOne")
                        : t("exercise.progress.effortQuickComplete", {
                            n: Math.round(quickComplete),
                          })}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="mt-1 text-xs text-muted">
                  {t("exercise.progress.effortDurationEmpty")}
                </p>
              )}
            </div>
          </div>
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.balanceMuscleTitle")}
          hint={t("exercise.progress.balanceMuscleHint")}
        >
          <ExerciseBarChart
            data={balanceMuscleData}
            ariaLabel={balanceMuscleAria}
            emptyTitle={t("exercise.progress.balanceMuscleEmpty")}
            seriesLabel={t("exercise.progress.muscleSeries")}
            animate={!reduced}
            valueSuffix={seriesWord}
          />
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.balanceForceTitle")}
          hint={t("exercise.progress.balanceForceHint")}
        >
          <ExerciseBarChart
            data={balanceForceData}
            ariaLabel={balanceForceAria}
            emptyTitle={t("exercise.progress.balanceForceEmpty")}
            seriesLabel={t("exercise.progress.muscleSeries")}
            animate={!reduced}
            valueSuffix={seriesWord}
          />
        </DeckCard>

        <DeckCard
          title={t("exercise.progress.hintsTitle")}
          hint={t("exercise.progress.hintsHint")}
        >
          {hints.length === 0 ? (
            <p className="text-sm text-muted">{t("exercise.progress.hintsEmpty")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {hints.map((hint, index) => (
                <li
                  key={`${index}-${hint.slice(0, 24)}`}
                  className="flex items-start gap-2 rounded-lg border border-signal/25 bg-signal/[0.07] px-3 py-2.5 text-xs leading-4 text-instrument-dim"
                >
                  <CoachStarIcon className="mt-px h-4 w-4 shrink-0 text-signal" />
                  <span className="break-words">{hint}</span>
                </li>
              ))}
            </ul>
          )}
        </DeckCard>

        <DeckCard title={t("exercise.progress.varietyTitle")}>
          {topRepeated.length === 0 && stale.length === 0 ? (
            <p className="text-sm text-muted">{t("exercise.progress.varietyNone")}</p>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {topRepeated.length > 0 ? (
                <div>
                  <h3 className="font-display text-sm font-semibold text-instrument">
                    {t("exercise.progress.varietyTopRepeated")}
                  </h3>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {topRepeated.slice(0, 5).map((entry, index) => (
                      <li
                        key={`${entry.exercise_id ?? entry.exercise_name ?? "top"}-${index}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 rounded-lg border border-hair bg-panel/60 px-2.5 py-2 text-xs leading-4 text-instrument-dim"
                      >
                        <span className="break-words">
                          {entry.exercise_name?.trim() || "—"}
                        </span>
                        <span className="font-mono text-[11px] text-muted">
                          {t("exercise.progress.varietySessions", {
                            n: Math.round(toFiniteNumber(entry.sessions) ?? 0),
                          })}{" "}
                          ·{" "}
                          {t("exercise.progress.varietySets", {
                            n: Math.round(toFiniteNumber(entry.sets) ?? 0),
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {stale.length > 0 ? (
                <div>
                  <h3 className="font-display text-sm font-semibold text-instrument">
                    {t("exercise.progress.varietyStale")}
                  </h3>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {stale.slice(0, 5).map((entry, index) => (
                      <li
                        key={`${entry.exercise_id ?? entry.exercise_name ?? "stale"}-${index}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 rounded-lg border border-hair bg-panel/60 px-2.5 py-2 text-xs leading-4 text-instrument-dim"
                      >
                        <span className="break-words">
                          {entry.exercise_name?.trim() || "—"}
                        </span>
                        <span className="font-mono text-[11px] text-muted">
                          {entry.last_done
                            ? t("exercise.progress.varietyLastDone", {
                                date: formatShortDate(entry.last_done),
                              })
                            : "—"}{" "}
                          ·{" "}
                          {t("exercise.progress.varietyDaysAgo", {
                            n: Math.round(toFiniteNumber(entry.days_since) ?? 0),
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )}
        </DeckCard>
      </div>
    </div>
  );
}
