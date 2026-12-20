"use client";

import { useMemo, useState } from "react";
import DeckCard, { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import KpiTile from "@/components/ui/KpiTile";
import { deck } from "@/components/ui/deckStyles";
import {
  useExerciseHistoryByExercise,
  useExerciseSessions,
  useExerciseStats,
  type ExerciseHistoryEntryWire,
  type ExerciseProgressionWire,
  type ExerciseSetLogWire,
  type ExerciseSetSnapshotWire,
  type ExerciseStatsRange,
  type ExerciseStatsWire,
} from "@/lib/api/exercise";
import {
  formatBogotaDateTime,
  formatLongDate,
  formatShortDate,
  toFiniteNumber,
} from "@/lib/exercise/exercise";
import { forceLabel, muscleLabel } from "@/lib/exercise/options";
import { usePrefersReducedMotion } from "@/lib/dashboard/useReducedMotion";
import { t, type EsKey } from "@/lib/i18n";
import {
  ExerciseBarChart,
  ExerciseLineChart,
  type ExerciseBarDatum,
  type ExerciseLineDatum,
} from "./ExerciseCharts";
import {
  CalendarIcon,
  CheckIcon,
  ClockIcon,
  CoachStarIcon,
  DumbbellIcon,
  FocusIcon,
} from "./ExerciseIcons";
import ExerciseSubNav from "./ExerciseSubNav";

const RANGE_OPTIONS: Array<{ value: ExerciseStatsRange; labelKey: EsKey }> = [
  { value: "7d", labelKey: "exercise.progress.range7" },
  { value: "14d", labelKey: "exercise.progress.range14" },
  { value: "30d", labelKey: "exercise.progress.range30" },
  { value: "90d", labelKey: "exercise.progress.range90" },
];

type MuscleWindow = "7d" | "30d" | "range";
type ProgressMetric = "weight" | "reps" | "duration_seconds";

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
