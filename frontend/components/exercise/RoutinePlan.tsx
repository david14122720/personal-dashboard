"use client";

import { useId } from "react";
import { deck } from "@/components/ui/deckStyles";
import type {
  ExercisePhase,
  ExerciseWorkoutItemWire,
  ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import {
  exerciseDisplayName,
  exerciseEquipment,
  normalizePhase,
  PHASE_ORDER,
  phaseMinutesOf,
  toFiniteNumber,
} from "@/lib/exercise/exercise";
import { t } from "@/lib/i18n";

const PHASE_LABEL_KEY = {
  warmup: "exercise.phaseWarmup",
  main: "exercise.phaseMain",
  cooldown: "exercise.phaseCooldown",
} as const;

function boardReps(item: ExerciseWorkoutItemWire): string {
  const sets = item.sets ?? 1;
  if (item.duration_seconds != null) {
    return t("exercise.boardRepsDuration", { sets, seconds: item.duration_seconds });
  }
  if (item.reps != null) {
    return t("exercise.boardRepsReps", { sets, reps: item.reps });
  }
  return t("exercise.boardSetsOnly", { sets });
}

export default function RoutinePlan({
  items,
  workout,
}: {
  items: ExerciseWorkoutItemWire[];
  workout: ExerciseWorkoutWire;
}) {
  const baseId = useId().replace(/:/g, "");
  const phaseMinutes = phaseMinutesOf(workout);
  const totalMinutes = toFiniteNumber(workout.estimated_minutes ?? workout.planned_minutes);
  const grouped = PHASE_ORDER.map((phase) => ({
    phase,
    items: items.filter((item) => normalizePhase(item.phase) === phase),
  })).filter((group) => group.items.length > 0);

  const subtitle =
    phaseMinutes &&
    PHASE_ORDER.every((phase) => phaseMinutes[phase] !== undefined)
      ? t("exercise.routineSubtitle", {
          count: items.length,
          warmup: phaseMinutes.warmup ?? 0,
          main: phaseMinutes.main ?? 0,
          cooldown: phaseMinutes.cooldown ?? 0,
        })
      : t("exercise.routineSubtitleSimple", { count: items.length });

  return (
    <section aria-labelledby={`${baseId}-routine-title`} className={`${deck.panel} p-4 sm:p-5`}>
      <div className={deck.sectionHeader}>
        <div className="min-w-0">
          <h2 id={`${baseId}-routine-title`} className="font-display text-xl font-semibold tracking-[-0.01em] text-instrument">
            {t("exercise.routineTitle")}
          </h2>
          <p className={deck.sectionSubtitle}>{subtitle}</p>
        </div>
        {totalMinutes !== null ? (
          <span className={`${deck.countPill} shrink-0`}>
            {t("exercise.phaseMinutes", { n: totalMinutes })}
          </span>
        ) : null}
      </div>

      {grouped.length === 0 ? (
        <p className="mt-4 text-xs text-muted">{t("exercise.routineEmpty")}</p>
      ) : (
        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
          {grouped.map((group) => {
            const headingId = `${baseId}-phase-${group.phase}`;
            const phaseMin = phaseMinutes?.[group.phase as ExercisePhase];
            return (
              <section
                key={group.phase}
                aria-labelledby={headingId}
                className="min-w-0 rounded-lg border border-hair bg-panel p-3"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3
                    id={headingId}
                    className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft"
                  >
                    {t(PHASE_LABEL_KEY[group.phase])}
                  </h3>
                  {phaseMin !== undefined ? (
                    <span className="whitespace-nowrap font-mono text-[10px] leading-3 text-muted">
                      {t("exercise.phaseMinutes", { n: phaseMin })}
                    </span>
                  ) : null}
                </div>
                <ul className="flex flex-col gap-1.5">
                  {group.items.map((item, index) => {
                    const display = exerciseDisplayName(item, "");
                    const equipment = exerciseEquipment(item);
                    const notes = item.notes?.trim() ?? "";
                    const rest =
                      item.rest_seconds != null && item.rest_seconds > 0
                        ? t("exercise.restChip", { seconds: item.rest_seconds })
                        : "";
                    const metaParts = [display.english, equipment, notes, rest].filter(Boolean);
                    const position = item.position ?? index + 1;
                    return (
                      <li
                        key={item.id}
                        className="flex items-start justify-between gap-2 border-t border-hair/70 py-1.5 first:border-t-0 first:pt-0 last:pb-0"
                      >
                        <div className="flex min-w-0 items-start gap-1.5">
                          <span
                            aria-hidden="true"
                            className="tnum mt-px shrink-0 font-mono text-[10px] leading-[13px] text-muted"
                          >
                            {String(position).padStart(2, "0")}
                          </span>
                          <div className="min-w-0">
                            <p className="break-words text-xs font-semibold leading-4 text-instrument">
                              {display.display ||
                                t("exercise.exerciseFallback", { n: position })}
                            </p>
                            {metaParts.length > 0 ? (
                              <p className="mt-0.5 break-words font-mono text-[10px] leading-[13px] text-muted">
                                {metaParts.join(" · ")}
                              </p>
                            ) : null}
                          </div>
                        </div>
                        <span className="shrink-0 whitespace-nowrap pt-px font-mono text-[10px] leading-[13px] text-instrument-dim">
                          {boardReps(item)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
