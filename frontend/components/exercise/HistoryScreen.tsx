"use client";

import { useMemo, useState } from "react";
import { useSWRConfig } from "swr";
import { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  deleteExerciseSession,
  getExerciseSession,
  isExerciseKey,
  useExerciseHistoryByExercise,
  useExerciseHistoryByMuscle,
  useExerciseSessions,
  useExerciseWorkouts,
  type ExerciseSessionWire,
  type ExerciseSetLogWire,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import {
  capitalize,
  formatBogotaDateTime,
  formatDurationLabel,
  formatLongDate,
  normalizePhase,
  toFiniteNumber,
} from "@/lib/exercise/exercise";
import { MUSCLE_TOKENS, muscleLabel } from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import { CalendarIcon, CheckIcon, DumbbellIcon, HelpCircleIcon } from "./ExerciseIcons";
import ExerciseSubNav from "./ExerciseSubNav";
import SessionDetailModal from "./SessionDetailModal";
import SessionEditModal from "./SessionEditModal";

const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

const PHASE_LABEL_KEYS = {
  warmup: "exercise.phaseWarmup",
  main: "exercise.phaseMain",
  cooldown: "exercise.phaseCooldown",
} as const;

function CloseSmallIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" className={className}>
      <path
        d="M5 5l10 10M15 5L5 15"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function HistorySkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.history.loading")}
      aria-busy="true"
      className="space-y-4"
    >
      <div className="h-28 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      <div className="h-56 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      <div className="h-56 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
    </div>
  );
}

function formatStamp(instant: string | null | undefined): string {
  const parsed = formatBogotaDateTime(instant);
  if (!parsed) return t("exercise.history.notRecorded");
  return `${capitalize(formatLongDate(parsed.day))} · ${parsed.time} (${t(
    "exercise.timezoneLabel",
  )})`;
}

function formatWeight(weight: number | string | null | undefined): string | null {
  if (weight === null || weight === undefined) return null;
  const numeric = toFiniteNumber(weight);
  if (numeric === null) return null;
  return Number.isInteger(numeric)
    ? String(numeric)
    : numeric.toLocaleString("es-CO", { maximumFractionDigits: 2 });
}

interface SetGroup {
  key: string;
  exerciseName: string;
  phase: string;
  primaryMuscles: string[];
  secondaryMuscles: string[];
  logs: ExerciseSetLogWire[];
}

function groupSetLogs(logs: ExerciseSetLogWire[]): SetGroup[] {
  const map = new Map<string, SetGroup>();
  for (const log of logs) {
    const exerciseName = (log.exercise_name ?? "").trim() || t("exercise.history.setExercise");
    const phase = normalizePhase(log.phase);
    const primary = (log.primary_muscles ?? []).map((entry) => String(entry).trim()).filter(Boolean);
    const secondary = (log.secondary_muscles ?? [])
      .map((entry) => String(entry).trim())
      .filter(Boolean);
    const key = `${exerciseName}||${phase}||${primary.join(",")}||${secondary.join(",")}`;
    const existing = map.get(key);
    if (existing) {
      existing.logs.push(log);
    } else {
      map.set(key, {
        key,
        exerciseName,
        phase,
        primaryMuscles: primary,
        secondaryMuscles: secondary,
        logs: [log],
      });
    }
  }
  return Array.from(map.values());
}

function SessionCard({
  session,
  workout,
  onEdit,
  onView,
  viewPending,
  deleteConfirmOpen,
  deletePending,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  session: ExerciseSessionWire;
  workout: ExerciseWorkoutWire | undefined;
  onEdit: (session: ExerciseSessionWire) => void;
  onView: (session: ExerciseSessionWire) => void;
  viewPending: boolean;
  deleteConfirmOpen: boolean;
  deletePending: boolean;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const started = formatBogotaDateTime(session.started_at);
  const day = started?.day ?? (session.workout_date ?? "").slice(0, 10);
  const longDate = formatLongDate(day);
  const titleId = `history-session-${session.id}-title`;
  const groups = useMemo(
    () => groupSetLogs(Array.isArray(session.set_logs) ? session.set_logs : []),
    [session.set_logs],
  );
  const duration = formatDurationLabel(session.duration_seconds);
  const quickComplete = Boolean(session.quick_complete);
  const completedBy = workout?.completed_by ?? null;
  const workoutTitle = session.workout_title?.trim() ?? "";
  const workoutFocus = session.workout_focus?.trim() ?? "";

  return (
    <article aria-labelledby={titleId} className={`${deck.panel} flex flex-col gap-4`}>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.history.sessionTitle", { date: longDate })}
          </p>
          <h2
            id={titleId}
            className="mt-1 break-words font-display text-xl font-semibold leading-7 tracking-[-0.01em] text-instrument"
          >
            {workoutTitle || t("exercise.history.workoutTitleFallback")}
          </h2>
          {workoutFocus ? (
            <p className="mt-0.5 text-xs leading-4 text-muted">
              {t("exercise.history.focus", { focus: workoutFocus })}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {quickComplete ? (
              <span
                title={t("exercise.history.quickCompleteHint")}
                className="inline-flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-warn-soft"
              >
                <HelpCircleIcon className="h-3.5 w-3.5" />
                {t("exercise.history.quickComplete")}
              </span>
            ) : null}
            {completedBy === "agent_on_user_request" ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-signal/35 bg-signal/10 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
                <CheckIcon className="h-3.5 w-3.5" />
                {t("exercise.history.completedByAgent")}
              </span>
            ) : completedBy === "ui" ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-hair bg-panel px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-muted">
                {t("exercise.history.completedByUi")}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onView(session)}
            disabled={viewPending}
            aria-busy={viewPending}
            aria-label={t("exercise.history.viewDetailLabel", { date: longDate })}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {viewPending ? t("common.loading") : t("exercise.history.viewDetail")}
          </button>
          <button
            type="button"
            onClick={() => onEdit(session)}
            aria-label={t("exercise.history.editLabel", { date: longDate })}
            className={`${deck.signalAction} min-h-11`}
          >
            {t("exercise.history.edit")}
          </button>
          <button
            type="button"
            onClick={onRequestDelete}
            aria-label={t("exercise.history.deleteLabel", { date: longDate })}
            disabled={deletePending}
            className={`${deck.dangerAction} min-h-11`}
          >
            {t("exercise.history.delete")}
          </button>
        </div>
      </header>

      {deleteConfirmOpen ? (
        <div
          role="group"
          aria-label={t("exercise.history.deleteConfirmTitle")}
          className="rounded-lg border border-alert/40 bg-alert/10 p-3.5"
        >
          <p className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-alert-soft">
            {t("exercise.history.deleteConfirmTitle")}
          </p>
          <p className="mt-1 text-sm leading-5 text-instrument-dim">
            {t("exercise.history.deleteConfirm")}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onConfirmDelete}
              disabled={deletePending}
              aria-busy={deletePending}
              className={deck.dangerAction}
            >
              {deletePending
                ? t("exercise.history.deleting")
                : t("exercise.history.deleteConfirmAction")}
            </button>
            <button
              type="button"
              onClick={onCancelDelete}
              disabled={deletePending}
              className={`${deck.ghostButton} min-h-11 justify-center`}
            >
              {t("exercise.history.deleteCancel")}
            </button>
          </div>
        </div>
      ) : null}

      <dl className="grid grid-cols-1 gap-2 rounded-lg border border-hair bg-panel/50 p-3 text-xs leading-4 sm:grid-cols-3">
        <div>
          <dt className={LABEL_CLASS}>{t("exercise.history.started")}</dt>
          <dd className="mt-0.5 break-words text-instrument-dim">
            {formatStamp(session.started_at)}
          </dd>
        </div>
        <div>
          <dt className={LABEL_CLASS}>{t("exercise.history.ended")}</dt>
          <dd className="mt-0.5 break-words text-instrument-dim">
            {formatStamp(session.ended_at)}
          </dd>
        </div>
        <div>
          <dt className={LABEL_CLASS}>{t("exercise.history.duration")}</dt>
          <dd className="mt-0.5 break-words font-mono text-instrument-dim">
            {duration && duration !== "0 s" ? duration : t("exercise.history.notRecorded")}
          </dd>
        </div>
      </dl>

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-lg border border-hair bg-card px-3 py-2">
          <dt className={LABEL_CLASS}>{t("exercise.history.rpe")}</dt>
          <dd className="mt-0.5 font-mono text-sm font-semibold text-instrument">
            {session.rpe != null ? `${session.rpe}/10` : t("exercise.history.notRecorded")}
          </dd>
        </div>
        <div className="rounded-lg border border-hair bg-card px-3 py-2">
          <dt className={LABEL_CLASS}>{t("exercise.history.energy")}</dt>
          <dd className="mt-0.5 font-mono text-sm font-semibold text-instrument">
            {session.energy != null
              ? `${session.energy}/5`
              : t("exercise.history.notRecorded")}
          </dd>
        </div>
        <div className="col-span-2 rounded-lg border border-hair bg-card px-3 py-2">
          <dt className={LABEL_CLASS}>{t("exercise.history.discomfort")}</dt>
          <dd className="mt-0.5 break-words text-sm text-instrument-dim">
            {session.discomfort?.trim() || t("exercise.history.notRecorded")}
          </dd>
        </div>
        <div className="col-span-2 rounded-lg border border-hair bg-card px-3 py-2 sm:col-span-4">
          <dt className={LABEL_CLASS}>{t("exercise.history.notes")}</dt>
          <dd className="mt-0.5 break-words text-sm text-instrument-dim">
            {session.notes?.trim() || t("exercise.history.notRecorded")}
          </dd>
        </div>
      </dl>

      <section aria-labelledby={`${titleId}-sets`}>
        <h3
          id={`${titleId}-sets`}
          className="font-display text-base font-semibold text-instrument"
        >
          {t("exercise.history.setsTitle")}
        </h3>
        {groups.length === 0 ? (
          <p className="mt-2 text-xs leading-4 text-muted">
            {t("exercise.history.setsEmpty")}
          </p>
        ) : (
          <div className="mt-2 flex flex-col gap-3">
            {groups.map((group) => (
              <div
                key={group.key}
                className="rounded-lg border border-hair bg-card p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="break-words text-sm font-semibold text-instrument">
                    {group.exerciseName}
                  </h4>
                  <span className={CHIP}>
                    {t(PHASE_LABEL_KEYS[group.phase as keyof typeof PHASE_LABEL_KEYS] ?? "exercise.phaseMain")}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-1 gap-1.5 text-[11px] leading-4 sm:grid-cols-2">
                  <div>
                    <p className={LABEL_CLASS}>{t("exercise.history.primaryMuscles")}</p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {group.primaryMuscles.length > 0 ? (
                        group.primaryMuscles.map((muscle) => (
                          <span key={muscle} className={CHIP}>
                            {muscleLabel(muscle)}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted">{t("exercise.history.noMuscles")}</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <p className={LABEL_CLASS}>{t("exercise.history.secondaryMuscles")}</p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {group.secondaryMuscles.length > 0 ? (
                        group.secondaryMuscles.map((muscle) => (
                          <span key={muscle} className={CHIP}>
                            {muscleLabel(muscle)}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted">{t("exercise.history.noMuscles")}</span>
                      )}
                    </div>
                  </div>
                </div>
                <ul className="mt-2.5 flex flex-col gap-1.5">
                  {group.logs.map((log, index) => {
                    const weight = formatWeight(log.weight);
                    return (
                      <li
                        key={log.id ?? `${group.key}-${log.set_number}-${index}`}
                        className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md border border-hair bg-panel/60 px-2.5 py-2 text-xs leading-4 text-instrument-dim"
                      >
                        <span className="font-mono text-[11px] font-semibold text-instrument">
                          {t("exercise.history.setRow", { n: log.set_number })}
                        </span>
                        {log.reps != null ? (
                          <span>{t("exercise.history.setReps", { reps: log.reps })}</span>
                        ) : null}
                        {log.duration_seconds != null ? (
                          <span>
                            {t("exercise.history.setDuration", {
                              seconds: log.duration_seconds,
                            })}
                          </span>
                        ) : null}
                        {weight ? (
                          <span>{t("exercise.history.setWeight", { weight })}</span>
                        ) : null}
                        {log.notes?.trim() ? (
                          <span className="w-full break-words text-[11px] text-muted">
                            {t("exercise.history.setNotes", { notes: log.notes.trim() })}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>
    </article>
  );
}

export default function HistoryScreen() {
  const { mutate } = useSWRConfig();
  const [exerciseFilter, setExerciseFilter] = useState("");
  const [muscleFilter, setMuscleFilter] = useState("");
  const [editingSession, setEditingSession] = useState<ExerciseSessionWire | null>(null);
  const [detailSession, setDetailSession] = useState<ExerciseSessionWire | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const {
    data: sessionsData,
    error: sessionsError,
    isLoading: sessionsLoading,
    mutate: refetchSessions,
  } = useExerciseSessions();
  const { data: workoutsData } = useExerciseWorkouts({});
  const exerciseHistory = useExerciseHistoryByExercise(exerciseFilter || null);
  const muscleHistory = useExerciseHistoryByMuscle(muscleFilter || null);

  const allSessions = useMemo(() => {
    const list = Array.isArray(sessionsData) ? sessionsData : [];
    return list.filter((session) => !deletedIds.has(session.id));
  }, [sessionsData, deletedIds]);

  const workoutsById = useMemo(() => {
    const map = new Map<string, ExerciseWorkoutWire>();
    for (const workout of Array.isArray(workoutsData) ? workoutsData : []) {
      map.set(workout.id, workout);
    }
    return map;
  }, [workoutsData]);

  const exerciseOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessions) {
      for (const log of session.set_logs ?? []) {
        const id = log.exercise_id?.trim();
        if (id && !map.has(id)) {
          map.set(id, (log.exercise_name ?? "").trim() || id);
        }
      }
    }
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
  }, [allSessions]);

  const filtering = Boolean(exerciseFilter || muscleFilter);
  const exerciseFilterLoading =
    Boolean(exerciseFilter) &&
    exerciseHistory.data === undefined &&
    !exerciseHistory.error;
  const muscleFilterLoading =
    Boolean(muscleFilter) &&
    muscleHistory.data === undefined &&
    !muscleHistory.error;
  const filterLoading = exerciseFilterLoading || muscleFilterLoading;
  const filterError =
    (Boolean(exerciseFilter) && Boolean(exerciseHistory.error) && exerciseHistory.data === undefined) ||
    (Boolean(muscleFilter) && Boolean(muscleHistory.error) && muscleHistory.data === undefined);
  const filterReady =
    (!exerciseFilter || exerciseHistory.data !== undefined) &&
    (!muscleFilter || muscleHistory.data !== undefined);

  const filterIds = useMemo(() => {
    if (!filtering || !filterReady) return null;
    let ids: Set<string> | null = null;
    if (exerciseFilter) {
      const idsForExercise = new Set(
        (exerciseHistory.data?.sessions ?? []).map((entry) => entry.session_id),
      );
      ids = idsForExercise;
    }
    if (muscleFilter) {
      const idsForMuscle = new Set(
        (muscleHistory.data?.sessions ?? []).map((entry) => entry.session_id),
      );
      ids = ids ? new Set(Array.from(ids).filter((id) => idsForMuscle.has(id))) : idsForMuscle;
    }
    return ids;
  }, [
    filtering,
    filterReady,
    exerciseFilter,
    muscleFilter,
    exerciseHistory.data,
    muscleHistory.data,
  ]);

  const visibleSessions = useMemo(() => {
    if (!filtering) return allSessions;
    if (!filterIds) return [];
    return allSessions.filter((session) => filterIds.has(session.id));
  }, [allSessions, filtering, filterIds]);

  const showBaseLoading = sessionsLoading && sessionsData === undefined;
  const showBaseError = Boolean(sessionsError) && sessionsData === undefined && !showBaseLoading;
  const showFilterLoading = filtering && filterLoading;
  const showFilterError = filtering && filterError;
  const showEmpty = !showBaseLoading && !showBaseError && allSessions.length === 0;
  const showNoResults =
    !showBaseLoading &&
    !showBaseError &&
    !showEmpty &&
    filtering &&
    filterReady &&
    !filterLoading &&
    !filterError &&
    visibleSessions.length === 0;

  function clearFeedback(): void {
    setErrorMessage(null);
    setSuccessMessage(null);
  }

  function clearFilters(): void {
    setExerciseFilter("");
    setMuscleFilter("");
  }

  async function openEdit(session: ExerciseSessionWire): Promise<void> {
    clearFeedback();
    try {
      const fresh = await getExerciseSession(session.id);
      setEditingSession(fresh);
    } catch {
      setEditingSession(session);
    }
  }

  async function openDetail(session: ExerciseSessionWire): Promise<void> {
    if (detailLoadingId) return;
    clearFeedback();
    setDetailLoadingId(session.id);
    try {
      const fresh = await getExerciseSession(session.id);
      setDetailSession(fresh);
    } catch (err) {
      setErrorMessage(
        serverMessage(err, t("exercise.history.detailLoadFailed")),
      );
    } finally {
      setDetailLoadingId(null);
    }
  }

  async function handleSaved(updated: ExerciseSessionWire): Promise<void> {
    clearFeedback();
    setSuccessMessage(t("exercise.history.editSaved"));
    await mutate(isExerciseKey);
    void updated;
  }

  async function handleDelete(sessionId: string): Promise<void> {
    if (pending) return;
    clearFeedback();
    setPending(`delete:${sessionId}`);
    try {
      await deleteExerciseSession(sessionId);
      setDeletedIds((current) => new Set(current).add(sessionId));
      setDeleteTargetId(null);
      setSuccessMessage(t("exercise.history.deletedSuccess"));
      await mutate(isExerciseKey);
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.history.deleteFailed")));
    } finally {
      setPending(null);
    }
  }

  const activeFilters: Array<{ key: string; label: string; remove: () => void }> = [];
  if (exerciseFilter) {
    const option = exerciseOptions.find((entry) => entry.id === exerciseFilter);
    activeFilters.push({
      key: "exercise",
      label: t("exercise.history.activeFilterLabel", {
        label: t("exercise.history.filterExercise"),
        value: option?.name ?? exerciseFilter,
      }),
      remove: () => setExerciseFilter(""),
    });
  }
  if (muscleFilter) {
    activeFilters.push({
      key: "muscle",
      label: t("exercise.history.activeFilterLabel", {
        label: t("exercise.history.filterMuscle"),
        value: muscleLabel(muscleFilter),
      }),
      remove: () => setMuscleFilter(""),
    });
  }

  const countLabel =
    visibleSessions.length === 1
      ? t("exercise.history.resultsCountOne")
      : t("exercise.history.resultsCount", { n: visibleSessions.length });

  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.history.eyebrow")}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.history.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("exercise.history.subtitle")}
          </p>
        </div>
        {!showBaseLoading && !showBaseError ? (
          <span className={`${deck.countPill} w-fit shrink-0`}>{countLabel}</span>
        ) : null}
      </header>

      {errorMessage ? (
        <p role="alert" className={`${deck.alertBanner} mb-4`}>
          {errorMessage}
        </p>
      ) : null}
      {successMessage ? (
        <p role="status" className={`${deck.successBanner} mb-4`}>
          {successMessage}
        </p>
      ) : null}

      <section aria-label={t("exercise.history.filtersTitle")} className={`${deck.panel} mb-5`}>
        <div className={deck.sectionHeaderWrap}>
          <div className="min-w-0">
            <h2 className={deck.sectionTitle}>{t("exercise.history.filtersTitle")}</h2>
            <p className={deck.sectionSubtitle}>{t("exercise.history.filtersHint")}</p>
          </div>
          {filtering ? (
            <button
              type="button"
              onClick={clearFilters}
              className={`${deck.ghostButton} min-h-11 justify-center`}
            >
              {t("exercise.history.clearFilters")}
            </button>
          ) : null}
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="history-filter-exercise" className={LABEL_CLASS}>
              {t("exercise.history.filterExercise")}
            </label>
            <select
              id="history-filter-exercise"
              value={exerciseFilter}
              onChange={(event) => setExerciseFilter(event.target.value)}
              className={FIELD_CLASS}
            >
              <option value="">{t("exercise.history.allExercises")}</option>
              {exerciseOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="history-filter-muscle" className={LABEL_CLASS}>
              {t("exercise.history.filterMuscle")}
            </label>
            <select
              id="history-filter-muscle"
              value={muscleFilter}
              onChange={(event) => setMuscleFilter(event.target.value)}
              className={FIELD_CLASS}
            >
              <option value="">{t("exercise.history.allMuscles")}</option>
              {MUSCLE_TOKENS.map((token) => (
                <option key={token} value={token}>
                  {muscleLabel(token)}
                </option>
              ))}
            </select>
          </div>
        </div>
        {activeFilters.length > 0 ? (
          <div
            role="group"
            aria-label={t("exercise.history.activeFilters")}
            className="mt-3 flex flex-wrap items-center gap-2"
          >
            {activeFilters.map((filter) => (
              <span
                key={filter.key}
                className="inline-flex min-h-11 items-center gap-1 rounded-full border border-hair bg-card pl-3 pr-1 text-xs text-instrument-dim"
              >
                <span>{filter.label}</span>
                <button
                  type="button"
                  onClick={filter.remove}
                  aria-label={t("exercise.history.removeFilter", { filter: filter.label })}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-full text-muted transition-colors hover:bg-hair hover:text-instrument focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
                >
                  <CloseSmallIcon className="h-3.5 w-3.5" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </section>

      {showBaseLoading ? (
        <HistorySkeleton />
      ) : showBaseError ? (
        <div className="space-y-2">
          <SectionError
            message={t("exercise.history.loadFailed")}
            onRetry={() => void refetchSessions()}
          />
          <p className="text-xs text-muted">{t("exercise.history.loadFailedHint")}</p>
        </div>
      ) : showEmpty ? (
        <DeckEmptyState
          icon={<CalendarIcon className="h-5 w-5" />}
          title={t("exercise.history.emptyTitle")}
          hint={t("exercise.history.emptyHint")}
        />
      ) : showFilterLoading ? (
        <p role="status" className="text-sm text-muted">
          {t("exercise.history.filterLoading")}
        </p>
      ) : showFilterError ? (
        <div className="space-y-2">
          <SectionError
            message={t("exercise.history.filterFailed")}
            onRetry={() => {
              if (exerciseFilter) void exerciseHistory.mutate();
              if (muscleFilter) void muscleHistory.mutate();
            }}
          />
          <p className="text-xs text-muted">{t("exercise.history.loadFailedHint")}</p>
        </div>
      ) : showNoResults ? (
        <div>
          <DeckEmptyState
            icon={<DumbbellIcon className="h-5 w-5" />}
            title={t("exercise.history.noResultsTitle")}
            hint={t("exercise.history.noResultsHint")}
          />
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              onClick={clearFilters}
              className={`${deck.ghostButton} min-h-11 justify-center`}
            >
              {t("exercise.history.clearFilters")}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {visibleSessions.map((session) => (
            <SessionCard
              key={session.id}
              session={session}
              workout={session.workout_id ? workoutsById.get(session.workout_id) : undefined}
              onEdit={(selected) => void openEdit(selected)}
              onView={(selected) => void openDetail(selected)}
              viewPending={detailLoadingId === session.id}
              deleteConfirmOpen={deleteTargetId === session.id}
              deletePending={pending === `delete:${session.id}`}
              onRequestDelete={() => {
                clearFeedback();
                setDeleteTargetId(session.id);
              }}
              onCancelDelete={() => setDeleteTargetId(null)}
              onConfirmDelete={() => void handleDelete(session.id)}
            />
          ))}
        </div>
      )}

      {detailSession ? (
        <SessionDetailModal
          session={detailSession}
          onClose={() => setDetailSession(null)}
        />
      ) : null}

      {editingSession ? (
        <SessionEditModal
          session={editingSession}
          onClose={() => setEditingSession(null)}
          onSaved={handleSaved}
        />
      ) : null}
    </div>
  );
}
