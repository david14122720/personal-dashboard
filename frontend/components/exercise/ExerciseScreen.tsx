"use client";

import Link from "next/link";
import { useState } from "react";
import { useSWRConfig } from "swr";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  completeWorkout,
  finishSession,
  isExerciseKey,
  logSessionSet,
  skipWorkout,
  startSession,
  unlogSessionSet,
  useExerciseContext,
  type ExerciseSetLogWire,
  type ExerciseWorkoutItemWire,
  type ExerciseWorkoutWire,
  type SessionSetLogBody,
  type WorkoutFeedbackBody,
} from "@/lib/api/exercise";
import {
  formatBogotaDateTime,
  formatLongDate,
  formatShortDate,
  phaseMinutesOf,
  sortWorkoutItems,
  toFiniteNumber,
  toStringList,
} from "@/lib/exercise/exercise";
import { useTodayBogota } from "@/lib/exercise/useTodayBogota";
import { t } from "@/lib/i18n";
import SourceBadge, { sourceKind, sourceLabel } from "./ExerciseBadges";
import {
  AlertTriangleIcon,
  CheckIcon,
  ClockIcon,
  DumbbellIcon,
  FocusIcon,
  HelpCircleIcon,
} from "./ExerciseIcons";
import {
  AdherenceCard,
  ProfileCard,
  SessionRulesCard,
} from "./ExerciseSideCards";
import ExerciseSubNav from "./ExerciseSubNav";
import RoutinePlan from "./RoutinePlan";
import SessionFeedbackModal from "./SessionFeedbackModal";
import SessionFocusStage, { setLogKey } from "./SessionFocusStage";
import UpcomingDays from "./UpcomingDays";
import WeightLogModal from "./WeightLogModal";

const MONO_LABEL = "font-mono text-[11px] font-bold uppercase tracking-[0.08em]";
const CHIP =
  "inline-flex items-center gap-1.5 rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const CHIP_SIGNAL =
  "inline-flex items-center gap-1.5 rounded-md border border-signal/30 bg-signal/10 px-2.5 py-1 text-xs leading-4 text-signal-soft";

function ExerciseFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      {children}
    </div>
  );
}

function ExerciseSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.loading")}
      aria-busy="true"
      className="mx-auto w-full max-w-[1400px] space-y-4"
    >
      <div className="h-8 w-40 animate-pulse rounded bg-hair motion-reduce:animate-none" />
      <div className="h-24 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.66fr)_minmax(320px,0.86fr)]">
        <div className="h-80 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
        <div className="h-60 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
      </div>
    </div>
  );
}

function ExerciseError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="mx-auto flex max-w-xl flex-col items-center rounded-xl border border-alert/50 bg-alert/10 p-6 text-center"
    >
      <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-full border border-alert/50 bg-alert/10 text-alert-soft">
        <AlertTriangleIcon className="h-5 w-5" />
      </span>
      <h1 className="font-display text-xl font-semibold text-instrument">
        {t("exercise.title")}
      </h1>
      <p className="mt-1 text-sm text-instrument-dim">{t("exercise.loadFailed")}</p>
      <p className="mt-1 text-xs text-muted">{t("exercise.loadFailedHint")}</p>
      <button
        type="button"
        onClick={onRetry}
        className={`${deck.signalAction} mt-4`}
      >
        {t("common.retry")}
      </button>
    </div>
  );
}

function coachNotesOrigin(workout: ExerciseWorkoutWire, today: string): string {
  const kind = sourceKind(workout.source);
  const agent =
    workout.agent_name?.trim() ||
    (kind === "manual" ? t("exercise.sourceManual") : t("exercise.coachName"));
  const timezone = t("exercise.timezoneLabel");
  const created = formatBogotaDateTime(workout.created_at);
  if (!created) {
    return t("exercise.notesOriginNoDate", { agent, timezone });
  }
  if (created.day === today) {
    return t("exercise.notesOriginToday", {
      agent,
      time: created.time,
      timezone,
    });
  }
  return t("exercise.notesOriginDate", {
    agent,
    date: formatShortDate(created.day),
    timezone,
  });
}

function EmptyTodayRoutine() {
  return (
    <section aria-labelledby="exercise-empty-title" className={deck.panel}>
      <div
        role="status"
        className="flex flex-col items-center justify-center rounded-xl border border-dashed border-hair bg-panel/40 px-4 py-8 text-center"
      >
        <div className={deck.emptyIconBall}>
          <DumbbellIcon className="h-5 w-5" />
        </div>
        <h2
          id="exercise-empty-title"
          className="font-display text-xl font-semibold tracking-[-0.01em] text-instrument"
        >
          {t("exercise.emptyTitle")}
        </h2>
        <p className={deck.emptyHint}>{t("exercise.emptyHint")}</p>
        <p className="mt-2 max-w-md text-xs leading-4 text-muted">
          {t("exercise.emptyHermesTip")}
        </p>
        <Link
          href="/dashboard/ejercicio/biblioteca/"
          className={`${deck.heroCta} mt-4`}
        >
          {t("exercise.emptyCreateManual")}
        </Link>
      </div>
    </section>
  );
}

export default function ExerciseScreen() {
  const today = useTodayBogota();
  const { data, error, isLoading, mutate: refetch } = useExerciseContext();
  const { mutate } = useSWRConfig();

  const [currentItemId, setCurrentItemId] = useState<string | null>(null);
  const [startedSession, setStartedSession] = useState<{
    id: string;
    workout_id: string;
  } | null>(null);
  const [setOverrides, setSetOverrides] = useState<Record<string, boolean>>({});
  const [resolvedUnconfirmed, setResolvedUnconfirmed] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [weightOpen, setWeightOpen] = useState(false);
  const [finishedToday, setFinishedToday] = useState(false);
  const [skippedToday, setSkippedToday] = useState(false);

  if (!today) {
    return (
      <ExerciseFrame>
        <ExerciseSkeleton />
      </ExerciseFrame>
    );
  }
  if (error && !data) {
    return (
      <ExerciseFrame>
        <ExerciseError onRetry={() => void refetch()} />
      </ExerciseFrame>
    );
  }
  if (isLoading && !data) {
    return (
      <ExerciseFrame>
        <ExerciseSkeleton />
      </ExerciseFrame>
    );
  }
  if (!data) {
    return (
      <ExerciseFrame>
        <ExerciseError onRetry={() => void refetch()} />
      </ExerciseFrame>
    );
  }

  const plannedWorkouts = Array.isArray(data.planned_workouts) ? data.planned_workouts : [];
  const todayWorkout =
    plannedWorkouts.find((workout) => (workout.date ?? "").slice(0, 10) === today) ?? null;
  const items = sortWorkoutItems(todayWorkout?.items);
  const phaseMinutes = phaseMinutesOf(todayWorkout);
  const unconfirmedPast = (Array.isArray(data.unconfirmed_past) ? data.unconfirmed_past : []).filter(
    (workout) => !resolvedUnconfirmed.has(workout.id),
  );
  const activeSession = startedSession ?? todayWorkout?.active_session ?? null;
  const isFinished = todayWorkout?.status === "done" || finishedToday;
  const isSkipped = todayWorkout?.status === "skipped" || skippedToday;
  const sessionActive = Boolean(activeSession?.id) && !isFinished && !isSkipped;

  const loggedSets = new Set<string>();
  for (const log of (todayWorkout?.active_session?.set_logs ?? []) as ExerciseSetLogWire[]) {
    if (log.workout_item_id && typeof log.set_number === "number") {
      loggedSets.add(setLogKey(log.workout_item_id, log.set_number));
    }
  }
  for (const [key, logged] of Object.entries(setOverrides)) {
    if (logged) loggedSets.add(key);
    else loggedSets.delete(key);
  }

  const currentIndexRaw = currentItemId
    ? items.findIndex((item) => item.id === currentItemId)
    : 0;
  const currentIndex = currentIndexRaw < 0 ? 0 : currentIndexRaw;

  const longToday = formatLongDate(today);
  const todayMinutes = toFiniteNumber(todayWorkout?.estimated_minutes ?? todayWorkout?.planned_minutes);
  const minutesForHeader = todayMinutes !== null ? Math.round(todayMinutes) : null;
  const subtitle = todayWorkout
    ? minutesForHeader !== null
      ? t("exercise.pageSubtitleReady", { date: longToday, minutes: minutesForHeader })
      : t("exercise.pageSubtitleToday", { date: longToday })
    : t("exercise.pageSubtitleIdle", { date: longToday });
  const sessionPill =
    todayWorkout && minutesForHeader !== null
      ? t("exercise.sessionModeReady", { minutes: minutesForHeader })
      : t("exercise.sessionMode");

  const focus = todayWorkout?.focus?.trim() ?? "";
  const todayEquipment = toStringList(todayWorkout?.equipment);
  const plannedMinutes = toFiniteNumber(todayWorkout?.planned_minutes);
  const estimatedMinutes = toFiniteNumber(todayWorkout?.estimated_minutes);
  const planMeta =
    plannedMinutes !== null && estimatedMinutes !== null
      ? t("exercise.planMeta", {
          planned: Math.round(plannedMinutes),
          estimated: Math.round(estimatedMinutes),
        })
      : plannedMinutes !== null
        ? t("exercise.planMetaPlanned", { planned: Math.round(plannedMinutes) })
        : null;
  const coachNotes = todayWorkout?.coach_notes?.trim() ?? "";

  function clearFeedback(): void {
    setErrorMessage(null);
    setSuccessMessage(null);
  }

  async function handleUnconfirmed(workout: ExerciseWorkoutWire, action: "complete" | "skip"): Promise<void> {
    if (pending) return;
    clearFeedback();
    setPending(`unconfirmed:${action}:${workout.id}`);
    try {
      if (action === "complete") {
        await completeWorkout(workout.id);
        setSuccessMessage(t("exercise.unconfirmed.doneSuccess"));
      } else {
        await skipWorkout(workout.id);
        setSuccessMessage(t("exercise.unconfirmed.skipSuccess"));
      }
      setResolvedUnconfirmed((current) => new Set(current).add(workout.id));
      await mutate(isExerciseKey);
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.actionFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleStart(): Promise<void> {
    if (!todayWorkout || pending) return;
    clearFeedback();
    setPending("start");
    try {
      const session = await startSession(todayWorkout.id);
      if (!session?.id) throw new Error("Exercise session response missing id");
      setStartedSession({
        id: session.id,
        workout_id: session.workout_id ?? todayWorkout.id,
      });
      await mutate(isExerciseKey);
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.startFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleLogSet(
    item: ExerciseWorkoutItemWire,
    setNumber: number,
    done: boolean,
  ): Promise<void> {
    if (!todayWorkout || pending) return;
    clearFeedback();
    const key = setLogKey(item.id, setNumber);
    if (done) {
      const sessionId = activeSession?.id ?? null;
      if (!sessionId) {
        setErrorMessage(t("exercise.setFailed"));
        return;
      }
      setPending(`set:${item.id}:${setNumber}`);
      try {
        await unlogSessionSet(sessionId, item.id, setNumber);
        setSetOverrides((current) => ({ ...current, [key]: false }));
        await mutate(isExerciseKey);
      } catch (err) {
        setErrorMessage(serverMessage(err, t("exercise.setFailed")));
      } finally {
        setPending(null);
      }
      return;
    }
    setPending(`set:${item.id}:${setNumber}`);
    try {
      let sessionId = activeSession?.id ?? null;
      if (!sessionId) {
        const started = await startSession(todayWorkout.id);
        if (!started?.id) throw new Error("Exercise session response missing id");
        sessionId = started.id;
        setStartedSession({
          id: started.id,
          workout_id: started.workout_id ?? todayWorkout.id,
        });
      }
      const body: SessionSetLogBody = {
        workout_item_id: item.id,
        set_number: setNumber,
      };
      if (item.reps != null) body.reps = item.reps;
      if (item.duration_seconds != null) body.duration_seconds = item.duration_seconds;
      if (item.target_weight != null) body.weight = item.target_weight;
      await logSessionSet(sessionId, body);
      setSetOverrides((current) => ({ ...current, [key]: true }));
      await mutate(isExerciseKey);
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.setFailed")));
    } finally {
      setPending(null);
    }
  }

  async function performFinish(body: WorkoutFeedbackBody): Promise<void> {
    if (!todayWorkout) throw new Error("Exercise routine not loaded");
    if (activeSession?.id) {
      await finishSession(activeSession.id, body);
    } else {
      await completeWorkout(todayWorkout.id, body);
    }
    setFinishedToday(true);
    setSkipConfirmOpen(false);
    setFeedbackOpen(false);
    setSuccessMessage(t("exercise.finishSuccess"));
    await mutate(isExerciseKey);
  }

  async function handleFinish(): Promise<void> {
    if (!todayWorkout || pending) return;
    clearFeedback();
    setPending("finish");
    try {
      await performFinish({});
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.actionFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleFeedbackSubmit(body: WorkoutFeedbackBody): Promise<void> {
    if (!todayWorkout) return;
    clearFeedback();
    setPending("finish");
    try {
      await performFinish(body);
    } finally {
      setPending(null);
    }
  }

  async function handleSkip(): Promise<void> {
    if (!todayWorkout || pending) return;
    clearFeedback();
    setPending("skip");
    try {
      await skipWorkout(todayWorkout.id);
      setSkippedToday(true);
      setSkipConfirmOpen(false);
      setSuccessMessage(t("exercise.skipSuccess"));
      await mutate(isExerciseKey);
    } catch (err) {
      setErrorMessage(serverMessage(err, t("exercise.actionFailed")));
    } finally {
      setPending(null);
    }
  }

  return (
    <ExerciseFrame>
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className={`${MONO_LABEL} text-[10px] leading-3 text-signal-soft`}>
            {t("exercise.pageEyebrow", { date: longToday })}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">{subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <button
            type="button"
            onClick={() => {
              clearFeedback();
              setWeightOpen(true);
            }}
            className={`${deck.signalAction} min-h-11`}
          >
            {t("exercise.body.registerWeight")}
          </button>
          <span className="inline-flex w-fit shrink-0 items-center gap-2 rounded-full border border-signal/30 bg-signal/10 px-3 py-1.5 font-mono text-xs leading-4 text-signal-soft">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 animate-glow-pulse rounded-full bg-signal shadow-[0_0_8px_#38bdf8] motion-reduce:animate-none"
            />
            {sessionPill}
          </span>
        </div>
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

      {unconfirmedPast.length > 0 ? (
        <section
          aria-label={t("exercise.unconfirmed.sectionLabel")}
          className="mb-4 flex flex-col gap-2"
        >
          {unconfirmedPast.map((workout) => {
            const minutes = toFiniteNumber(workout.planned_minutes ?? workout.estimated_minutes);
            const completePending = pending === `unconfirmed:complete:${workout.id}`;
            const skipPending = pending === `unconfirmed:skip:${workout.id}`;
            return (
              <div
                key={workout.id}
                className="flex flex-wrap items-center justify-between gap-3.5 rounded-xl border border-warn/40 bg-warn/[0.08] px-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-warn/35 bg-warn/10 text-warn-soft"
                  >
                    <HelpCircleIcon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-warn-soft">
                      {t("exercise.unconfirmed.label", {
                        date: formatLongDate(workout.date ?? ""),
                      })}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-baseline gap-2">
                      <h2 className="font-display text-base font-semibold leading-[22px] text-instrument">
                        {t("exercise.unconfirmed.title")}
                      </h2>
                      <p className="break-words text-xs leading-4 text-muted">
                        {t("exercise.unconfirmed.meta", {
                          title: workout.title,
                          minutes: minutes !== null ? Math.round(minutes) : 0,
                          source: sourceLabel(workout.source),
                        })}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleUnconfirmed(workout, "complete")}
                    disabled={pending !== null}
                    aria-busy={completePending}
                    aria-label={t("exercise.unconfirmed.doneLabel", { title: workout.title })}
                    className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-flow/45 bg-flow/10 px-3 text-xs font-semibold text-flow-soft transition-colors hover:bg-flow/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <CheckIcon className="h-4 w-4" />
                    {t("exercise.unconfirmed.done")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleUnconfirmed(workout, "skip")}
                    disabled={pending !== null}
                    aria-busy={skipPending}
                    aria-label={t("exercise.unconfirmed.skipLabel", { title: workout.title })}
                    className={`${deck.ghostButton} min-h-11 justify-center text-muted`}
                  >
                    {t("exercise.unconfirmed.skip")}
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      ) : null}

      {todayWorkout ? (
        <section
          aria-labelledby="exercise-today-title"
          className={`${deck.panel} mb-5 p-4 sm:p-5`}
        >
          <div
            className={
              coachNotes
                ? "grid gap-5 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:items-center"
                : "min-w-0"
            }
          >
            <div className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center gap-2.5">
                <p className="font-mono text-[11px] font-bold uppercase leading-[14px] tracking-[0.08em] text-signal-soft">
                  {t("exercise.todayLabel", { date: longToday })}
                </p>
                <SourceBadge source={todayWorkout.source} />
                {planMeta ? <span className={deck.countPill}>{planMeta}</span> : null}
              </div>
              <h2
                id="exercise-today-title"
                className="break-words font-display text-2xl font-semibold leading-8 tracking-[-0.01em] text-instrument"
              >
                {todayWorkout.title}
              </h2>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {focus ? (
                  <span className={CHIP_SIGNAL}>
                    <FocusIcon className="h-3.5 w-3.5" />
                    {focus}
                  </span>
                ) : null}
                {minutesForHeader !== null ? (
                  <span className={CHIP}>
                    <ClockIcon className="h-3.5 w-3.5 text-muted" />
                    {t("exercise.minutesShort", { n: minutesForHeader })}
                  </span>
                ) : null}
                {todayEquipment.map((item) => (
                  <span key={item} className={CHIP}>
                    {item}
                  </span>
                ))}
              </div>
            </div>

            {coachNotes ? (
              <div className="min-w-0 rounded-lg border border-hair border-l-2 border-l-signal bg-panel/65 px-3.5 py-3">
                <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
                  {t("exercise.coachNotesTitle")}
                </p>
                <p className="mt-1.5 text-[13px] leading-[18px] text-instrument-dim">
                  {coachNotes}
                </p>
                <p className="mt-1.5 font-mono text-[10px] leading-3 text-muted">
                  {coachNotesOrigin(todayWorkout, today)}
                </p>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.66fr)_minmax(320px,0.86fr)] xl:items-start">
        <div className="flex min-w-0 flex-col gap-5">
          {todayWorkout ? (
            <>
              <SessionFocusStage
                workout={todayWorkout}
                items={items}
                phaseMinutes={phaseMinutes}
                currentIndex={currentIndex}
                loggedSets={loggedSets}
                sessionActive={sessionActive}
                isFinished={isFinished}
                isSkipped={isSkipped}
                pending={pending}
                skipConfirmOpen={skipConfirmOpen}
                onSelectIndex={(index) => {
                  const target = items[index];
                  if (target) setCurrentItemId(target.id);
                }}
                onStart={() => void handleStart()}
                onFinish={() => void handleFinish()}
                onSkip={() => void handleSkip()}
                onOpenSkipConfirm={() => {
                  clearFeedback();
                  setSkipConfirmOpen(true);
                }}
                onCancelSkipConfirm={() => setSkipConfirmOpen(false)}
                onOpenFeedback={() => {
                  clearFeedback();
                  setFeedbackOpen(true);
                }}
                onLogSet={(item, setNumber, done) =>
                  void handleLogSet(item, setNumber, done)
                }
              />
              <RoutinePlan items={items} workout={todayWorkout} />
            </>
          ) : (
            <EmptyTodayRoutine />
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <AdherenceCard
            adherence={data.adherence}
            hints={data.hints}
            today={today}
          />
          <ProfileCard
            profile={data.profile}
            profileComplete={Boolean(data.profile_complete)}
          />
          <SessionRulesCard />
        </div>
      </div>

      <UpcomingDays plannedWorkouts={plannedWorkouts} today={today} />

      {todayWorkout && feedbackOpen ? (
        <SessionFeedbackModal
          onClose={() => setFeedbackOpen(false)}
          onSubmit={handleFeedbackSubmit}
        />
      ) : null}

      {weightOpen ? (
        <WeightLogModal
          onClose={() => setWeightOpen(false)}
          onSaved={(message) => setSuccessMessage(message)}
        />
      ) : null}
    </ExerciseFrame>
  );
}
