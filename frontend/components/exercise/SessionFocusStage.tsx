"use client";

import { useId } from "react";
import { deck } from "@/components/ui/deckStyles";
import {
  useExerciseCatalogDetail,
  type ExercisePhase,
  type ExerciseWorkoutItemWire,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import {
  exerciseDisplayName,
  exerciseEquipment,
  formatClockMinutes,
  normalizePhase,
  PHASE_ORDER,
} from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleIcon,
  PlayIcon,
} from "./ExerciseIcons";
import ExerciseMedia from "./ExerciseMedia";
import ExerciseThumbnail from "./ExerciseThumbnail";
import WorkRestTimer from "./WorkRestTimer";

const MONO_LABEL = "font-mono text-[11px] font-bold uppercase tracking-[0.08em]";
const CHIP =
  "inline-flex items-center gap-1.5 rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";
const ICON_BUTTON =
  "inline-flex h-11 w-11 items-center justify-center rounded-lg border border-hair bg-panel text-instrument-dim transition-colors hover:border-hair-strong hover:bg-card hover:text-instrument focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-40";
const FLOW_ACTION =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-flow/45 bg-flow/10 px-3.5 text-xs font-semibold text-flow-soft transition-colors hover:bg-flow/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-50";

const PHASE_LABEL_KEY = {
  warmup: "exercise.phaseWarmup",
  main: "exercise.phaseMain",
  cooldown: "exercise.phaseCooldown",
} as const;

const PHASE_SHORT_KEY = {
  warmup: "exercise.phaseShortWarmup",
  main: "exercise.phaseShortMain",
  cooldown: "exercise.phaseShortCooldown",
} as const;

export function setLogKey(itemId: string, setNumber: number): string {
  return `${itemId}:${setNumber}`;
}

export function setSchemeLabel(item: ExerciseWorkoutItemWire): string {
  const sets = item.sets ?? 1;
  if (item.duration_seconds != null) {
    return sets === 1
      ? t("exercise.setsDurationOne", { sets, seconds: item.duration_seconds })
      : t("exercise.setsDuration", { sets, seconds: item.duration_seconds });
  }
  if (item.reps != null) {
    return sets === 1
      ? t("exercise.setsRepsOne", { sets, reps: item.reps })
      : t("exercise.setsReps", { sets, reps: item.reps });
  }
  return t("exercise.boardSetsOnly", { sets });
}

function nonEmptyLines(lines: string[] | null | undefined): string[] {
  return (lines ?? []).map((line) => String(line ?? "").trim()).filter(Boolean);
}

function TimerRing({
  minutes,
  sublabel,
}: {
  minutes: number;
  sublabel: string;
}) {
  const gradientId = useId().replace(/:/g, "");
  const value = formatClockMinutes(minutes);
  return (
    <div className="relative mx-auto aspect-square w-full max-w-[240px]">
      <svg
        viewBox="0 0 240 240"
        role="img"
        aria-label={t("exercise.timerAria", { minutes })}
        className="block h-full w-full"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" style={{ stopColor: "var(--color-signal-deep)" }} />
            <stop offset="100%" style={{ stopColor: "var(--color-signal)" }} />
          </linearGradient>
        </defs>
        <circle cx="120" cy="120" r="100" fill="none" stroke="var(--color-hair)" strokeWidth="12" />
        <circle
          className="animate-glow-pulse motion-reduce:animate-none"
          cx="120"
          cy="120"
          r="100"
          fill="none"
          stroke={`url(#${gradientId})`}
          strokeWidth="12"
          strokeLinecap="round"
          strokeDasharray="628.32"
          strokeDashoffset="0"
          transform="rotate(-90 120 120)"
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center px-5 text-center">
        <p className={`${MONO_LABEL} text-[10px] leading-3 text-signal-soft`}>
          {t("exercise.timerLabel")}
        </p>
        <p className="tnum mt-1 font-mono text-[40px] font-bold leading-[48px] tracking-[-0.02em] text-instrument">
          {value}
        </p>
        <p className="mt-0.5 text-[11px] leading-[14px] text-muted">{sublabel}</p>
      </div>
    </div>
  );
}

export interface SessionFocusStageProps {
  workout: ExerciseWorkoutWire;
  items: ExerciseWorkoutItemWire[];
  phaseMinutes: Partial<Record<ExercisePhase, number>> | null;
  currentIndex: number;
  loggedSets: ReadonlySet<string>;
  sessionActive: boolean;
  isFinished: boolean;
  isSkipped: boolean;
  pending: string | null;
  skipConfirmOpen: boolean;
  onSelectIndex: (index: number) => void;
  onStart: () => void;
  onFinish: () => void;
  onSkip: () => void;
  onOpenSkipConfirm: () => void;
  onCancelSkipConfirm: () => void;
  onOpenFeedback: () => void;
  onLogSet: (item: ExerciseWorkoutItemWire, setNumber: number, done: boolean) => void;
}

export default function SessionFocusStage({
  workout,
  items,
  phaseMinutes,
  currentIndex,
  loggedSets,
  sessionActive,
  isFinished,
  isSkipped,
  pending,
  skipConfirmOpen,
  onSelectIndex,
  onStart,
  onFinish,
  onSkip,
  onOpenSkipConfirm,
  onCancelSkipConfirm,
  onOpenFeedback,
  onLogSet,
}: SessionFocusStageProps) {
  const safeIndex = Math.min(Math.max(currentIndex, 0), Math.max(items.length - 1, 0));
  const currentItem = items[safeIndex] ?? null;
  const nextItem = items[safeIndex + 1] ?? null;
  const planned = Number(workout.estimated_minutes ?? workout.planned_minutes ?? 0) || 0;
  const catalogDetail = useExerciseCatalogDetail(currentItem?.exercise_id ?? null);
  const currentDisplayName = currentItem
    ? exerciseDisplayName(
        currentItem,
        t("exercise.exerciseFallback", { n: safeIndex + 1 }),
      ).display
    : "";
  const image = (catalogDetail.data?.images?.[0] ?? "").trim();
  const media = catalogDetail.data?.media;
  const esInstructions = nonEmptyLines(catalogDetail.data?.instructions_es);
  const instructions =
    esInstructions.length > 0
      ? esInstructions
      : nonEmptyLines(catalogDetail.data?.instructions);

  const stageTitleKey = isFinished
    ? "exercise.stageDone"
    : sessionActive
      ? "exercise.stageActive"
      : "exercise.stagePreview";
  const statusLabel = isFinished
    ? t("exercise.statusDone")
    : isSkipped
      ? t("exercise.statusSkipped")
      : sessionActive
        ? t("exercise.statusActive")
        : t("exercise.statusReady");
  const timerSublabel = isFinished
    ? t("exercise.timerSubDone")
    : sessionActive
      ? t("exercise.timerSubActive")
      : t("exercise.timerSubReady");
  const actionsDisabled = pending !== null || isFinished || isSkipped;
  const startDisabled = actionsDisabled || sessionActive;

  return (
    <section
      aria-labelledby="exercise-stage-title"
      className="rounded-xl border border-hair bg-gradient-to-b from-sky-500/5 to-card p-5 shadow-sm sm:p-6"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 id="exercise-stage-title" className={`${MONO_LABEL} text-signal-soft`}>
          {t(stageTitleKey)}
        </h2>
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] leading-[14px] text-flow-soft">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 animate-glow-pulse rounded-full bg-flow-soft motion-reduce:animate-none"
          />
          {statusLabel}
        </span>
      </div>

      <div className="grid items-center gap-6 lg:grid-cols-[250px_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col items-center gap-3">
          <TimerRing minutes={planned} sublabel={timerSublabel} />
          {phaseMinutes ? (
            <div
              role="group"
              aria-label={t("exercise.phaseLegendLabel")}
              className="flex flex-wrap justify-center gap-1.5"
            >
              {PHASE_ORDER.map((phase) => {
                const minutes = phaseMinutes[phase];
                if (minutes === undefined) return null;
                return (
                  <span
                    key={phase}
                    className="inline-flex items-center gap-1.5 rounded-full border border-hair bg-panel px-2 py-0.5 font-mono text-[10px] leading-3 text-muted"
                  >
                    <strong className="font-semibold text-instrument-dim">{minutes}′</strong>
                    {t(PHASE_SHORT_KEY[phase])}
                  </span>
                );
              })}
            </div>
          ) : null}
          <div className="w-full max-w-[280px]">
            <WorkRestTimer
              key={`${currentItem?.id ?? "none"}-${currentItem?.duration_seconds ?? ""}-${
                currentItem?.rest_seconds ?? ""
              }`}
              durationSeconds={currentItem?.duration_seconds}
              restSeconds={currentItem?.rest_seconds}
              disabled={isFinished || isSkipped}
            />
          </div>
        </div>

        <div className="min-w-0">
          <div className="rounded-xl border border-hair bg-panel/75 p-4">
            {currentItem ? (
              <>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <p className={`${MONO_LABEL} text-[10px] leading-3 text-signal-soft`}>
                    {t("exercise.currentExercise", {
                      position: String(safeIndex + 1).padStart(2, "0"),
                      total: String(items.length).padStart(2, "0"),
                    })}
                  </p>
                  <span className={deck.countPill}>
                    {t(PHASE_LABEL_KEY[normalizePhase(currentItem.phase)])}
                  </span>
                </div>
                <div className="flex min-w-0 flex-col gap-4">
                  <div className="mx-auto w-full max-w-sm">
                    {media !== undefined ? (
                      <ExerciseMedia
                        media={media}
                        name={currentDisplayName}
                        size="lg"
                      />
                    ) : (
                      <ExerciseThumbnail
                        src={image}
                        alt={t("exercise.session.imageAlt", { name: currentDisplayName })}
                        className="mx-auto flex h-20 w-20 items-center justify-center overflow-hidden rounded-lg border border-hair bg-card"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="break-words font-display text-xl font-semibold tracking-[-0.01em] text-instrument">
                      {currentDisplayName}
                    </h3>
                    {exerciseDisplayName(currentItem, "").english ? (
                      <p className="mt-0.5 break-words font-mono text-[11px] leading-[14px] text-muted">
                        {exerciseDisplayName(currentItem, "").english}
                      </p>
                    ) : null}
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {exerciseEquipment(currentItem) ? (
                        <span className={CHIP}>{exerciseEquipment(currentItem)}</span>
                      ) : null}
                      <span className={CHIP}>{setSchemeLabel(currentItem)}</span>
                      {currentItem.rest_seconds != null && currentItem.rest_seconds > 0 ? (
                        <span className={CHIP}>
                          {t("exercise.restChip", { seconds: currentItem.rest_seconds })}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                {currentItem.exercise_id ? (
                  <div className="mt-3 rounded-lg border border-hair bg-card p-3">
                    <p className={`${MONO_LABEL} text-[10px] leading-3 text-signal-soft`}>
                      {t("exercise.session.instructionsTitle")}
                    </p>
                    {catalogDetail.isLoading && !catalogDetail.data ? (
                      <p className="mt-1.5 text-xs leading-4 text-muted">
                        {t("exercise.session.detailsLoading")}
                      </p>
                    ) : catalogDetail.error && !catalogDetail.data ? (
                      <p className="mt-1.5 text-xs leading-4 text-muted">
                        {t("exercise.session.detailsFailed")}
                      </p>
                    ) : instructions.length > 0 ? (
                      <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-5 text-xs leading-5 text-instrument-dim">
                        {instructions.map((line, index) => (
                          <li key={`${index}-${line.slice(0, 24)}`} className="break-words">
                            {line}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="mt-1.5 text-xs leading-4 text-muted">
                        {t("exercise.session.instructionsEmpty")}
                      </p>
                    )}
                  </div>
                ) : null}

                <div className="mt-4">
                  <p className={`${MONO_LABEL} text-[10px] leading-3 text-muted`}>
                    {t("exercise.seriesHeading")}
                  </p>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {Array.from({ length: Math.max(1, currentItem.sets ?? 1) }, (_, index) => {
                      const setNumber = index + 1;
                      const done = loggedSets.has(setLogKey(currentItem.id, setNumber));
                      const statusText = done ? t("exercise.setDone") : t("exercise.setPending");
                      const displayName = exerciseDisplayName(
                        currentItem,
                        t("exercise.exerciseFallback", { n: safeIndex + 1 }),
                      ).display;
                      const rowSub =
                        currentItem.notes?.trim() ||
                        (currentItem.rest_seconds != null && currentItem.rest_seconds > 0
                          ? t("exercise.setRowSubRest", { seconds: currentItem.rest_seconds })
                          : t("exercise.setRowSubNoRest"));
                      return (
                        <li
                          key={setNumber}
                          className="flex items-center gap-2.5 rounded-lg border border-hair bg-card px-2.5 py-2"
                        >
                          <button
                            type="button"
                            onClick={() => onLogSet(currentItem, setNumber, done)}
                            disabled={actionsDisabled}
                            aria-pressed={done}
                            aria-label={t("exercise.setToggleAria", {
                              exercise: displayName,
                              n: setNumber,
                              status: statusText,
                            })}
                            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed ${
                              done
                                ? "border-flow/60 bg-flow/15 text-flow-soft"
                                : "border-hair-strong text-muted hover:border-signal hover:text-signal"
                            } ${actionsDisabled ? "opacity-50" : ""}`}
                          >
                            {done ? (
                              <CheckIcon className="h-4 w-4" />
                            ) : (
                              <CircleIcon className="h-3 w-3" />
                            )}
                          </button>
                          <div className="min-w-0">
                            <p className="break-words text-[13px] font-semibold leading-[18px] text-instrument">
                              {currentItem.duration_seconds != null
                                ? t("exercise.setNameDuration", {
                                    n: setNumber,
                                    seconds: currentItem.duration_seconds,
                                  })
                                : t("exercise.setNameReps", {
                                    n: setNumber,
                                    reps: currentItem.reps ?? 0,
                                  })}
                            </p>
                            <p className="break-words text-[11px] leading-[14px] text-muted">
                              {rowSub}
                            </p>
                          </div>
                          <span className="ml-auto shrink-0 whitespace-nowrap font-mono text-[10px] leading-3 text-muted">
                            {statusText}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted">{t("exercise.routineEmpty")}</p>
            )}

            {currentItem ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-dashed border-hair px-2.5 py-2 text-xs leading-4 text-muted">
                {nextItem ? (
                  <span className="min-w-0 break-words">
                    {t("exercise.nextUp", {
                      name: exerciseDisplayName(
                        nextItem,
                        t("exercise.exerciseFallback", { n: safeIndex + 2 }),
                      ).display,
                      meta: setSchemeLabel(nextItem),
                    })}
                  </span>
                ) : (
                  <span>{t("exercise.noNext")}</span>
                )}
                <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 text-signal" />
              </div>
            ) : null}

            {items.length > 1 ? (
              <nav
                aria-label={t("exercise.exerciseNav")}
                className="mt-3 flex items-center justify-between gap-2"
              >
                <button
                  type="button"
                  onClick={() => onSelectIndex(safeIndex - 1)}
                  disabled={safeIndex <= 0}
                  aria-label={t("exercise.previousExercise")}
                  title={t("exercise.previousExercise")}
                  className={ICON_BUTTON}
                >
                  <ChevronLeftIcon className="h-4 w-4" />
                </button>
                <span className="tnum font-mono text-[10px] text-muted">
                  {safeIndex + 1} / {items.length}
                </span>
                <button
                  type="button"
                  onClick={() => onSelectIndex(safeIndex + 1)}
                  disabled={safeIndex >= items.length - 1}
                  aria-label={t("exercise.nextExercise")}
                  title={t("exercise.nextExercise")}
                  className={ICON_BUTTON}
                >
                  <ChevronRightIcon className="h-4 w-4" />
                </button>
              </nav>
            ) : null}
          </div>
        </div>
      </div>

      <div className="mt-5 flex flex-col gap-2.5 border-t border-hair pt-4 sm:flex-row sm:flex-wrap sm:items-center">
        <button
          type="button"
          onClick={onStart}
          disabled={startDisabled}
          aria-busy={pending === "start"}
          className={`${deck.heroCta} min-h-12 w-full justify-center sm:w-auto`}
        >
          <PlayIcon className="h-4 w-4" />
          {pending === "start" ? t("exercise.startPending") : t("exercise.start")}
        </button>
        <button
          type="button"
          onClick={onFinish}
          disabled={actionsDisabled}
          aria-busy={pending === "finish"}
          className={`${FLOW_ACTION} w-full sm:w-auto`}
        >
          <CheckIcon className="h-4 w-4" />
          {pending === "finish" ? t("exercise.finishPending") : t("exercise.finish")}
        </button>
        <button
          type="button"
          onClick={onOpenFeedback}
          disabled={actionsDisabled}
          className={`${deck.ghostButton} min-h-11 w-full justify-center text-muted sm:w-auto`}
        >
          {t("exercise.session.feedbackOpen")}
        </button>
        {!skipConfirmOpen ? (
          <button
            type="button"
            onClick={onOpenSkipConfirm}
            disabled={actionsDisabled}
            className={`${deck.ghostButton} min-h-11 w-full justify-center text-muted sm:w-auto`}
          >
            {t("exercise.skip")}
          </button>
        ) : null}
      </div>

      {skipConfirmOpen ? (
        <div
          role="group"
          aria-label={t("exercise.skipConfirmLabel")}
          className="mt-4 rounded-lg border border-warn/40 bg-warn/10 p-3.5"
        >
          <p className="text-sm leading-5 text-instrument-dim">{t("exercise.skipConfirm")}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onSkip}
              disabled={pending !== null}
              aria-busy={pending === "skip"}
              className={deck.dangerAction}
            >
              {pending === "skip" ? t("exercise.skipPending") : t("exercise.skipConfirmAction")}
            </button>
            <button
              type="button"
              onClick={onCancelSkipConfirm}
              disabled={pending !== null}
              className={`${deck.ghostButton} justify-center`}
            >
              {t("exercise.cancel")}
            </button>
          </div>
        </div>
      ) : null}

      <p className="mt-3 flex items-start gap-1.5 text-xs leading-4 text-muted">
        <CheckIcon className="mt-px h-3.5 w-3.5 shrink-0 text-flow-soft" />
        {t("exercise.actionHint")}
      </p>
    </section>
  );
}
