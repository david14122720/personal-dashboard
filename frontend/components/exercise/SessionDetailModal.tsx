"use client";

import { deck } from "@/components/ui/deckStyles";
import type { ExerciseSessionWire, ExerciseSetLogWire } from "@/lib/api/exercise";
import {
  capitalize,
  formatBogotaDateTime,
  formatDurationLabel,
  formatLongDate,
  normalizePhase,
} from "@/lib/exercise/exercise";
import { muscleLabel } from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";

function formatStamp(instant: string | null | undefined): string {
  const parsed = formatBogotaDateTime(instant);
  if (!parsed) return t("exercise.history.notRecorded");
  return `${capitalize(formatLongDate(parsed.day))} · ${parsed.time} (${t(
    "exercise.timezoneLabel",
  )})`;
}

function formatWeight(weight: number | string | null | undefined): string | null {
  if (weight === null || weight === undefined) return null;
  const numeric = Number(weight);
  if (!Number.isFinite(numeric)) return null;
  return Number.isInteger(numeric)
    ? String(numeric)
    : numeric.toLocaleString("es-CO", { maximumFractionDigits: 2 });
}

function logGroupKey(log: ExerciseSetLogWire): string {
  return `${log.exercise_name ?? ""}||${normalizePhase(log.phase)}||${(log.primary_muscles ?? []).join(",")}||${(log.secondary_muscles ?? []).join(",")}`;
}

function groupLogs(logs: ExerciseSetLogWire[]): Array<{
  key: string;
  name: string;
  phase: string;
  primary: string[];
  secondary: string[];
  logs: ExerciseSetLogWire[];
}> {
  const map = new Map<
    string,
    {
      key: string;
      name: string;
      phase: string;
      primary: string[];
      secondary: string[];
      logs: ExerciseSetLogWire[];
    }
  >();
  for (const log of logs) {
    const key = logGroupKey(log);
    const existing = map.get(key);
    if (existing) {
      existing.logs.push(log);
    } else {
      map.set(key, {
        key,
        name: (log.exercise_name ?? "").trim() || t("exercise.history.setExercise"),
        phase: normalizePhase(log.phase),
        primary: (log.primary_muscles ?? []).map((muscle) => String(muscle).trim()).filter(Boolean),
        secondary: (log.secondary_muscles ?? [])
          .map((muscle) => String(muscle).trim())
          .filter(Boolean),
        logs: [log],
      });
    }
  }
  return Array.from(map.values());
}

export default function SessionDetailModal({
  session,
  onClose,
}: {
  session: ExerciseSessionWire;
  onClose: () => void;
}) {
  const started = formatBogotaDateTime(session.started_at);
  const day = started?.day ?? (session.workout_date ?? "").slice(0, 10);
  const title = session.workout_title?.trim() || t("exercise.history.workoutTitleFallback");
  const duration = formatDurationLabel(session.duration_seconds);
  const logs = Array.isArray(session.set_logs) ? session.set_logs : [];
  const groups = groupLogs(logs);
  const phaseKey =
    (phase: string): "exercise.phaseWarmup" | "exercise.phaseMain" | "exercise.phaseCooldown" =>
      phase === "warmup"
        ? "exercise.phaseWarmup"
        : phase === "cooldown"
          ? "exercise.phaseCooldown"
          : "exercise.phaseMain";

  return (
    <ExerciseModal
      title={t("exercise.history.detailTitle")}
      subtitle={formatLongDate(day)}
      onClose={onClose}
      panelClassName="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <h3 className="break-words font-display text-lg font-semibold text-instrument">
            {title}
          </h3>
          {session.workout_focus?.trim() ? (
            <p className="mt-0.5 text-xs leading-4 text-muted">
              {t("exercise.history.focus", { focus: session.workout_focus.trim() })}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {session.quick_complete ? (
              <span
                title={t("exercise.history.quickCompleteHint")}
                className="inline-flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-2.5 py-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-warn-soft"
              >
                {t("exercise.history.quickComplete")}
              </span>
            ) : null}
            <span className={CHIP}>{t("exercise.history.detailSubtitle")}</span>
          </div>
        </div>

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

        <section aria-labelledby="history-detail-sets-title">
          <h3
            id="history-detail-sets-title"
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
                <div key={group.key} className="rounded-lg border border-hair bg-card p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="break-words text-sm font-semibold text-instrument">
                      {group.name}
                    </h4>
                    <span className={CHIP}>{t(phaseKey(group.phase))}</span>
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-1.5 text-[11px] leading-4 sm:grid-cols-2">
                    <div>
                      <p className={LABEL_CLASS}>{t("exercise.history.primaryMuscles")}</p>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {group.primary.length > 0 ? (
                          group.primary.map((muscle) => (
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
                        {group.secondary.length > 0 ? (
                          group.secondary.map((muscle) => (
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

        <div className="flex justify-end border-t border-hair pt-4">
          <button
            type="button"
            onClick={onClose}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.history.detailClose")}
          </button>
        </div>
      </div>
    </ExerciseModal>
  );
}
