"use client";

import { useEffect, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { formatClockSeconds } from "@/lib/exercise/exercise";
import { usePrefersReducedMotion } from "@/lib/dashboard/useReducedMotion";
import { t } from "@/lib/i18n";

type TimerMode = "work" | "rest";

/**
 * Work/rest timer for the session stage. Work counts down for timed exercises
 * and counts up for rep-based sets; rest counts down from the item's
 * `rest_seconds`. It never marks a set or finishes the session when it hits
 * zero: it only stops the clock. The interval is cleared on pause, reset,
 * mode/item changes and unmount.
 */
export default function WorkRestTimer({
  durationSeconds,
  restSeconds,
  disabled = false,
}: {
  durationSeconds?: number | null;
  restSeconds?: number | null;
  disabled?: boolean;
}) {
  const reduced = usePrefersReducedMotion();
  const workTarget =
    durationSeconds != null && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? Math.round(durationSeconds)
      : null;
  const restTarget =
    restSeconds != null && Number.isFinite(restSeconds) && restSeconds > 0
      ? Math.round(restSeconds)
      : null;
  const [mode, setMode] = useState<TimerMode>("work");
  const [seconds, setSeconds] = useState(workTarget ?? 0);
  const [running, setRunning] = useState(false);

  const activeTarget = mode === "work" ? workTarget : restTarget;
  const countdownDone = activeTarget !== null && seconds <= 0;
  const effectiveRunning = running && !disabled && !countdownDone;

  useEffect(() => {
    if (!effectiveRunning) return;
    const timer = window.setInterval(() => {
      setSeconds((previous) => {
        if (mode === "work" && workTarget === null) {
          return previous + 1;
        }
        return Math.max(0, previous - 1);
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [effectiveRunning, mode, workTarget]);

  function toggleRunning(): void {
    if (disabled) return;
    if (effectiveRunning) {
      setRunning(false);
      return;
    }
    if (mode === "rest" && restTarget === null) return;
    if (activeTarget !== null && seconds <= 0) {
      setSeconds(activeTarget);
    }
    setRunning(true);
  }

  function resetTimer(): void {
    setRunning(false);
    setSeconds(activeTarget ?? 0);
  }

  function chooseMode(next: TimerMode): void {
    if (next === mode) return;
    const nextTarget = next === "work" ? workTarget : restTarget;
    setRunning(false);
    setMode(next);
    setSeconds(nextTarget ?? 0);
  }

  const display = formatClockSeconds(seconds);
  const modeLabel = mode === "work" ? t("exercise.session.timerWork") : t("exercise.session.timerRest");
  const statusLabel = effectiveRunning
    ? t("exercise.session.timerRunning")
    : countdownDone
      ? t("exercise.session.timerDone")
      : t("exercise.session.timerReady");
  const targetLabel =
    mode === "work"
      ? workTarget === null
        ? t("exercise.session.timerWorkOpen")
        : t("exercise.session.timerWorkTarget", { time: formatClockSeconds(workTarget) })
      : restTarget === null
        ? t("exercise.session.timerNoRest")
        : t("exercise.session.timerRestTarget", { time: formatClockSeconds(restTarget) });

  return (
    <div
      role="group"
      aria-label={t("exercise.session.timerTitle")}
      className="rounded-lg border border-hair bg-panel/70 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
          {t("exercise.session.timerTitle")}
        </p>
        <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-muted">
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${
              effectiveRunning ? "bg-signal" : "bg-muted"
            } ${effectiveRunning && !reduced ? "animate-glow-pulse" : ""}`}
          />
          {statusLabel}
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={t("exercise.session.timerModeLabel")}
          className={deck.segmentedTrack}
        >
          <button
            type="button"
            aria-pressed={mode === "work"}
            onClick={() => chooseMode("work")}
            disabled={disabled}
            className={`min-h-11 ${
              mode === "work" ? deck.segmentedActive : deck.segmentedInactive
            } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal`}
          >
            {t("exercise.session.timerWork")}
          </button>
          <button
            type="button"
            aria-pressed={mode === "rest"}
            onClick={() => chooseMode("rest")}
            disabled={disabled || restTarget === null}
            className={`min-h-11 disabled:cursor-not-allowed disabled:opacity-50 ${
              mode === "rest" ? deck.segmentedActive : deck.segmentedInactive
            } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal`}
          >
            {t("exercise.session.timerRest")}
          </button>
        </div>
        <p
          role="timer"
          aria-label={t("exercise.session.timerAria", {
            mode: modeLabel,
            time: display,
          })}
          className="tnum font-mono text-2xl font-bold leading-8 text-instrument"
        >
          {display}
        </p>
      </div>

      <p className="mt-1 text-[11px] leading-4 text-muted">{targetLabel}</p>

      <div className="mt-2.5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={toggleRunning}
          disabled={disabled || (mode === "rest" && restTarget === null)}
          className={`${deck.signalAction} min-h-11 flex-1 sm:flex-none`}
        >
          {effectiveRunning
            ? t("exercise.session.timerPause")
            : t("exercise.session.timerStart")}
        </button>
        <button
          type="button"
          onClick={resetTimer}
          disabled={disabled}
          className={`${deck.ghostButton} min-h-11 justify-center`}
        >
          {t("exercise.session.timerReset")}
        </button>
      </div>
      <p className="mt-2 text-[11px] leading-4 text-muted">
        {t("exercise.session.timerHint")}
      </p>
    </div>
  );
}
