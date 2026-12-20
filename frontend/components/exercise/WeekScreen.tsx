"use client";

import Link from "next/link";
import { useState } from "react";
import { useSWRConfig } from "swr";
import { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  getExerciseWorkout,
  isExerciseKey,
  useExerciseWorkouts,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import {
  addDaysYmd,
  capitalize,
  formatDayNumber,
  formatLongDate,
  formatMonthShort,
  formatShortDate,
  toFiniteNumber,
  toStringList,
  weekRangeOf,
} from "@/lib/exercise/exercise";
import { equipmentLabel, workoutStatusLabel } from "@/lib/exercise/options";
import { useTodayBogota } from "@/lib/exercise/useTodayBogota";
import { t } from "@/lib/i18n";
import SourceBadge from "./ExerciseBadges";
import {
  CalendarIcon,
  ClockIcon,
  FocusIcon,
} from "./ExerciseIcons";
import ExerciseSubNav from "./ExerciseSubNav";
import RoutineDetailModal from "./RoutineDetailModal";
import RoutineEditModal from "./RoutineEditModal";
import TemplatesModal from "./TemplatesModal";

const CHIP =
  "inline-flex items-center gap-1.5 rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const CHIP_SIGNAL =
  "inline-flex items-center gap-1.5 rounded-md border border-signal/30 bg-signal/10 px-2.5 py-1 text-xs leading-4 text-signal-soft";
const SECTION_TITLE =
  "font-display text-xl font-semibold tracking-[-0.01em] text-instrument";

const STATUS_TONES: Record<string, string> = {
  done: "border-flow/40 bg-flow/10 text-flow-soft",
  skipped: "border-hair bg-card text-muted",
  in_progress: "border-signal/40 bg-signal/15 text-signal-soft",
  planned: "border-hair bg-panel text-instrument-dim",
};

function statusTone(status: string | null | undefined): string {
  return STATUS_TONES[(status ?? "").trim().toLowerCase()] ?? STATUS_TONES.planned;
}

function WeekSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.week.loading")}
      aria-busy="true"
      className="space-y-4"
    >
      <div className="h-5 w-40 animate-pulse rounded bg-hair motion-reduce:animate-none" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="h-44 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
        <div className="h-44 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      </div>
      <div className="h-5 w-48 animate-pulse rounded bg-hair motion-reduce:animate-none" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="h-44 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
        <div className="h-44 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      </div>
    </div>
  );
}

function WorkoutCard({
  workout,
  today,
  onManage,
  managing,
}: {
  workout: ExerciseWorkoutWire;
  today: string;
  onManage: (workout: ExerciseWorkoutWire) => void;
  managing: boolean;
}) {
  const day = (workout.date ?? "").slice(0, 10);
  const isToday = day === today;
  const headingId = `exercise-week-card-${workout.id}-title`;
  const focus = workout.focus?.trim() ?? "";
  const planned = toFiniteNumber(workout.planned_minutes);
  const estimated = toFiniteNumber(workout.estimated_minutes);
  const equipment = toStringList(workout.equipment);

  return (
    <article
      aria-labelledby={headingId}
      className={`${deck.panel} flex flex-col gap-3 ${
        isToday ? "border-signal/40 shadow-[0_0_16px_rgba(56,189,248,0.12)]" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span aria-hidden="true" className={deck.dateBlock}>
            <span className={deck.dateBlockMonth}>
              {formatMonthShort(day).toUpperCase()}
            </span>
            <span className={deck.dateBlockDay}>{formatDayNumber(day)}</span>
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-muted">
                {capitalize(formatLongDate(day))}
              </p>
              {isToday ? (
                <span className={deck.todayChip}>{t("exercise.week.todayMarker")}</span>
              ) : null}
            </div>
            <h3
              id={headingId}
              className="mt-1 break-words font-display text-lg font-semibold leading-6 tracking-[-0.01em] text-instrument"
            >
              {workout.title}
            </h3>
          </div>
        </div>
        <SourceBadge source={workout.source} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase leading-[14px] tracking-[0.08em] ${statusTone(
            workout.status,
          )}`}
        >
          {workoutStatusLabel(workout.status)}
        </span>
        {focus ? (
          <span className={CHIP_SIGNAL}>
            <FocusIcon className="h-3.5 w-3.5" />
            {focus}
          </span>
        ) : null}
        {planned !== null ? (
          <span className={CHIP}>
            <ClockIcon className="h-3.5 w-3.5 text-muted" />
            {t("exercise.week.plannedMinutes", { n: Math.round(planned) })}
          </span>
        ) : null}
        {estimated !== null ? (
          <span className={CHIP}>
            <ClockIcon className="h-3.5 w-3.5 text-muted" />
            {t("exercise.week.estimatedMinutes", { n: Math.round(estimated) })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {equipment.length > 0 ? (
          equipment.map((token) => (
            <span key={token} className={CHIP}>
              {equipmentLabel(token)}
            </span>
          ))
        ) : (
          <span className={CHIP}>{t("exercise.noEquipment")}</span>
        )}
      </div>

      <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
        {isToday ? (
          <Link
            href="/dashboard/ejercicio/"
            aria-label={t("exercise.week.openTodayRoutineLabel", {
              title: workout.title,
            })}
            className={deck.cardFooterLink}
          >
            {t("exercise.week.openTodayRoutine")}
            <span aria-hidden="true">→</span>
          </Link>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={() => onManage(workout)}
          disabled={managing}
          aria-busy={managing}
          aria-label={t("exercise.routineManage.openDetailLabel", {
            title: workout.title,
          })}
          className={`${deck.signalAction} min-h-11`}
        >
          {managing ? t("common.loading") : t("exercise.routineManage.openDetail")}
        </button>
      </div>
    </article>
  );
}

function WeekSection({
  id,
  title,
  subtitle,
  workouts,
  today,
  emptyTitle,
  emptyHint,
  emptyLink,
  onManage,
  managingId,
}: {
  id: string;
  title: string;
  subtitle: string;
  workouts: ExerciseWorkoutWire[];
  today: string;
  emptyTitle: string;
  emptyHint: string;
  emptyLink?: boolean;
  onManage: (workout: ExerciseWorkoutWire) => void;
  managingId: string | null;
}) {
  const headingId = `${id}-title`;
  return (
    <section aria-labelledby={headingId} className="mt-6">
      <div className="mb-2.5 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className={SECTION_TITLE}>
            {title}
          </h2>
          <p className={deck.sectionSubtitle}>{subtitle}</p>
        </div>
      </div>
      {workouts.length > 0 ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {workouts.map((workout) => (
            <WorkoutCard
              key={workout.id}
              workout={workout}
              today={today}
              onManage={onManage}
              managing={managingId === workout.id}
            />
          ))}
        </div>
      ) : (
        <div>
          <DeckEmptyState
            icon={<CalendarIcon className="h-5 w-5" />}
            title={emptyTitle}
            hint={emptyHint}
          />
          {emptyLink ? (
            <div className="mt-3 flex justify-center">
              <Link
                href="/dashboard/ejercicio/biblioteca/"
                className={deck.cardFooterLink}
              >
                {t("exercise.week.createInLibrary")}
                <span aria-hidden="true">→</span>
              </Link>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

export default function WeekScreen() {
  const today = useTodayBogota();
  const { mutate: revalidate } = useSWRConfig();
  const [statusFilter, setStatusFilter] = useState("");
  const [selectedWorkout, setSelectedWorkout] = useState<ExerciseWorkoutWire | null>(null);
  const [editingWorkout, setEditingWorkout] = useState<ExerciseWorkoutWire | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [managingId, setManagingId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const currentWeek = today ? weekRangeOf(today) : null;
  const previousWeek = currentWeek
    ? weekRangeOf(addDaysYmd(currentWeek.start, -7))
    : null;
  const upcomingEnd = today ? addDaysYmd(today, 7) : null;
  const bounds =
    today && previousWeek && upcomingEnd
      ? { from: previousWeek.start, to: upcomingEnd, status: statusFilter || undefined }
      : null;
  const { data, error, isLoading, mutate: refetch } = useExerciseWorkouts(bounds);

  async function handleManage(workout: ExerciseWorkoutWire): Promise<void> {
    if (managingId) return;
    setActionError(null);
    setActionMessage(null);
    setManagingId(workout.id);
    try {
      const fresh = await getExerciseWorkout(workout.id);
      setSelectedWorkout(fresh);
    } catch (err) {
      setActionError(serverMessage(err, t("exercise.routineManage.loadDetailFailed")));
    } finally {
      setManagingId(null);
    }
  }

  async function handleChanged(updated: ExerciseWorkoutWire | null): Promise<void> {
    if (updated) setSelectedWorkout(updated);
    await revalidate(isExerciseKey);
  }

  async function handleDeleted(workout: ExerciseWorkoutWire): Promise<void> {
    setSelectedWorkout(null);
    setActionMessage(t("exercise.routineManage.deleteSuccess"));
    await revalidate(isExerciseKey);
    void workout;
  }

  const workouts = Array.isArray(data) ? data : [];
  const sorted = [...workouts].sort((a, b) =>
    (a.date ?? "").localeCompare(b.date ?? ""),
  );
  const upcoming = today
    ? sorted.filter((workout) => {
        const day = (workout.date ?? "").slice(0, 10);
        return day >= today && day <= (upcomingEnd ?? today);
      })
    : [];
  const past = previousWeek
    ? sorted.filter((workout) => {
        const day = (workout.date ?? "").slice(0, 10);
        return day >= previousWeek.start && day <= previousWeek.end;
      })
    : [];
  const showLoading = !today || (isLoading && data === undefined);
  const showError = Boolean(error) && data === undefined && !showLoading;

  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.week.eyebrow")}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.week.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("exercise.week.subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              setActionMessage(null);
              setTemplatesOpen(true);
            }}
            className={deck.headerAction}
          >
            {t("exercise.routineManage.templatesOpen")}
          </button>
          <Link href="/dashboard/ejercicio/" className={deck.headerAction}>
            {t("exercise.week.openToday")}
          </Link>
          <Link
            href="/dashboard/ejercicio/biblioteca/"
            className={deck.headerActionSignal}
          >
            {t("exercise.week.openLibrary")}
          </Link>
        </div>
      </header>

      <div className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-hair bg-card p-3">
        <div className="flex w-full min-w-0 flex-col gap-1.5 sm:w-64">
          <label htmlFor="week-status-filter" className="text-[11px] font-bold uppercase tracking-wider text-faint">
            {t("exercise.routineManage.statusFilterLabel")}
          </label>
          <select
            id="week-status-filter"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
            className={`${deck.fieldInput} text-sm`}
          >
            <option value="">{t("exercise.routineManage.allStatuses")}</option>
            <option value="planned">{workoutStatusLabel("planned")}</option>
            <option value="in_progress">{workoutStatusLabel("in_progress")}</option>
            <option value="done">{workoutStatusLabel("done")}</option>
            <option value="skipped">{workoutStatusLabel("skipped")}</option>
          </select>
        </div>
      </div>

      {actionError ? (
        <p role="alert" className={`${deck.alertBanner} mb-4`}>
          {actionError}
        </p>
      ) : null}
      {actionMessage ? (
        <p role="status" className={`${deck.successBanner} mb-4`}>
          {actionMessage}
        </p>
      ) : null}

      {showLoading ? (
        <WeekSkeleton />
      ) : showError ? (
        <div className="space-y-2">
          <SectionError
            message={t("exercise.week.loadFailed")}
            onRetry={() => void refetch()}
          />
          <p className="text-xs text-muted">{t("exercise.week.loadFailedHint")}</p>
        </div>
      ) : null}

      {!showLoading && !showError && today && previousWeek && upcomingEnd ? (
        <>
          <WeekSection
            id="exercise-week-upcoming"
            title={t("exercise.week.upcomingTitle")}
            subtitle={t("exercise.week.upcomingRange", {
              start: formatShortDate(today),
              end: formatShortDate(upcomingEnd),
            })}
            workouts={upcoming}
            today={today}
            emptyTitle={t("exercise.week.emptyUpcomingTitle")}
            emptyHint={t("exercise.week.emptyUpcomingHint")}
            emptyLink
            onManage={(workout) => void handleManage(workout)}
            managingId={managingId}
          />
          <WeekSection
            id="exercise-week-past"
            title={t("exercise.week.pastTitle")}
            subtitle={t("exercise.week.pastRange", {
              start: formatShortDate(previousWeek.start),
              end: formatShortDate(previousWeek.end),
            })}
            workouts={past}
            today={today}
            emptyTitle={t("exercise.week.emptyPastTitle")}
            emptyHint={t("exercise.week.emptyPastHint")}
            onManage={(workout) => void handleManage(workout)}
            managingId={managingId}
          />
        </>
      ) : null}

      {selectedWorkout ? (
        <RoutineDetailModal
          workout={selectedWorkout}
          onClose={() => setSelectedWorkout(null)}
          onEdit={(workout) => {
            setSelectedWorkout(null);
            setEditingWorkout(workout);
          }}
          onChanged={handleChanged}
          onDeleted={handleDeleted}
          onNotify={(message) => {
            setActionError(null);
            setActionMessage(message);
          }}
        />
      ) : null}

      {editingWorkout ? (
        <RoutineEditModal
          workout={editingWorkout}
          onClose={() => setEditingWorkout(null)}
          onUpdated={async (updated) => {
            setEditingWorkout(updated);
            await revalidate(isExerciseKey);
          }}
        />
      ) : null}

      {templatesOpen ? (
        <TemplatesModal
          defaultDate={today || ""}
          onClose={() => setTemplatesOpen(false)}
          onCreated={async (workout) => {
            setTemplatesOpen(false);
            setActionError(null);
            setActionMessage(t("exercise.routineManage.templateCreatedSuccess"));
            void workout;
            await revalidate(isExerciseKey);
          }}
        />
      ) : null}
    </div>
  );
}
