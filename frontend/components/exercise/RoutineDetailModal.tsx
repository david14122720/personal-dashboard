"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  deleteExerciseWorkout,
  duplicateExerciseWorkout,
  patchExerciseWorkoutStatus,
  saveExerciseWorkoutAsTemplate,
  type ExerciseWorkoutItemWire,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import {
  PHASE_ORDER,
  addDaysYmd,
  exerciseDisplayName,
  formatLongDate,
  isYmd,
  sortWorkoutItems,
  toFiniteNumber,
  toStringList,
} from "@/lib/exercise/exercise";
import {
  equipmentLabel,
  workoutStatusLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import SourceBadge from "./ExerciseBadges";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;
const CHIP =
  "inline-flex items-center rounded-md border border-hair bg-panel px-2.5 py-1 text-xs leading-4 text-instrument-dim";

const PHASE_LABEL_KEYS = {
  warmup: "exercise.phaseWarmup",
  main: "exercise.phaseMain",
  cooldown: "exercise.phaseCooldown",
} as const;

const STATUS_TOKENS = ["planned", "in_progress", "done", "skipped"] as const;

function formatWeight(value: number | string | null | undefined): string | null {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return null;
  return Number.isInteger(numeric)
    ? String(numeric)
    : numeric.toLocaleString("es-CO", { maximumFractionDigits: 2 });
}

function itemMeta(item: ExerciseWorkoutItemWire): string[] {
  const parts: string[] = [];
  if (item.sets != null) {
    parts.push(t("exercise.routineManage.setsShort", { sets: item.sets }));
  }
  if (item.reps != null) {
    parts.push(t("exercise.routineManage.repsShort", { reps: item.reps }));
  }
  if (item.duration_seconds != null) {
    parts.push(t("exercise.routineManage.durationShort", { seconds: item.duration_seconds }));
  }
  if (item.rest_seconds != null && item.rest_seconds > 0) {
    parts.push(t("exercise.routineManage.restShort", { seconds: item.rest_seconds }));
  }
  const weight = formatWeight(item.target_weight);
  if (weight) parts.push(t("exercise.routineManage.weightShort", { weight: `${weight} kg` }));
  return parts;
}

export default function RoutineDetailModal({
  workout,
  onClose,
  onEdit,
  onChanged,
  onDeleted,
  onNotify,
}: {
  workout: ExerciseWorkoutWire;
  onClose: () => void;
  onEdit: (workout: ExerciseWorkoutWire) => void;
  onChanged: (updated: ExerciseWorkoutWire | null) => void | Promise<void>;
  onDeleted: (workout: ExerciseWorkoutWire) => void | Promise<void>;
  onNotify: (message: string) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [pending, setPending] = useState<
    "status" | "duplicate" | "delete" | "template" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [duplicateDate, setDuplicateDate] = useState(() =>
    workout.date ? addDaysYmd(workout.date.slice(0, 10), 1) : "",
  );

  const day = (workout.date ?? "").slice(0, 10);
  const items = sortWorkoutItems(workout.items);
  const equipment = toStringList(workout.equipment);
  const planned = toFiniteNumber(workout.planned_minutes);
  const estimated = toFiniteNumber(workout.estimated_minutes);
  const coachNotes = workout.coach_notes?.trim() ?? "";
  const userNotes = workout.user_notes?.trim() ?? "";
  const currentStatus = (workout.status ?? "planned").trim().toLowerCase();

  async function handleStatus(nextStatus: string): Promise<void> {
    if (pending) return;
    if (nextStatus === currentStatus) return;
    setError(null);
    setSuccess(null);
    setPending("status");
    try {
      const updated = await patchExerciseWorkoutStatus(workout.id, nextStatus);
      await onChanged(updated);
      setSuccess(t("exercise.routineManage.statusSaved"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.statusSaveFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleDuplicate(): Promise<void> {
    if (pending) return;
    setError(null);
    setSuccess(null);
    const dayValue = duplicateDate.trim();
    if (!isYmd(dayValue)) {
      setError(t("exercise.routineManage.duplicateDateInvalid"));
      return;
    }
    setPending("duplicate");
    try {
      await duplicateExerciseWorkout(workout.id, dayValue);
      await onChanged(null);
      onNotify(t("exercise.routineManage.duplicateSuccess"));
      onClose();
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.duplicateFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleSaveTemplate(): Promise<void> {
    if (pending) return;
    setError(null);
    setSuccess(null);
    setPending("template");
    try {
      await saveExerciseWorkoutAsTemplate(workout.id);
      await onChanged(null);
      setSuccess(t("exercise.routineManage.saveTemplateSuccess"));
      onNotify(t("exercise.routineManage.saveTemplateSuccess"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.saveTemplateFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleDelete(): Promise<void> {
    if (pending) return;
    setError(null);
    setSuccess(null);
    setPending("delete");
    try {
      await deleteExerciseWorkout(workout.id);
      await onDeleted(workout);
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.deleteFailed")));
    } finally {
      setPending(null);
    }
  }

  return (
    <ExerciseModal
      title={workout.title}
      subtitle={
        workout.date
          ? `${t("exercise.routineManage.detailTitle")} · ${formatLongDate(day)}`
          : t("exercise.routineManage.detailTitle")
      }
      onClose={onClose}
      panelClassName="max-w-3xl"
    >
      <div className="flex flex-col gap-4">
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}
        {success ? (
          <p role="status" className={deck.successBanner}>
            {success}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <SourceBadge source={workout.source} />
          <span className={CHIP}>{workoutStatusLabel(currentStatus)}</span>
          {workout.focus?.trim() ? (
            <span className={CHIP}>{workout.focus.trim()}</span>
          ) : null}
          {planned !== null ? (
            <span className={CHIP}>
              {t("exercise.week.plannedMinutes", { n: Math.round(planned) })}
            </span>
          ) : null}
          {estimated !== null ? (
            <span className={CHIP}>
              {t("exercise.week.estimatedMinutes", { n: Math.round(estimated) })}
            </span>
          ) : null}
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

        <div className="flex flex-col gap-1.5 rounded-lg border border-hair bg-card p-3">
          <label htmlFor={`${uid}-status`} className={LABEL_CLASS}>
            {t("exercise.routineManage.statusLabel")}
          </label>
          <select
            id={`${uid}-status`}
            value={currentStatus}
            disabled={pending !== null}
            onChange={(event) => void handleStatus(event.target.value)}
            className={FIELD_CLASS}
          >
            {STATUS_TOKENS.map((token) => (
              <option key={token} value={token}>
                {workoutStatusLabel(token)}
              </option>
            ))}
          </select>
          <p className="text-[11px] leading-4 text-muted">
            {t("exercise.routineManage.statusHint")}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <section className="rounded-lg border border-hair bg-panel/50 p-3">
            <h3 className={LABEL_CLASS}>{t("exercise.routineManage.coachNotes")}</h3>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-5 text-instrument-dim">
              {coachNotes || t("exercise.routineManage.noCoachNotes")}
            </p>
          </section>
          <section className="rounded-lg border border-hair bg-panel/50 p-3">
            <h3 className={LABEL_CLASS}>{t("exercise.routineManage.userNotes")}</h3>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-5 text-instrument-dim">
              {userNotes || t("exercise.routineManage.noUserNotes")}
            </p>
          </section>
        </div>

        <section aria-labelledby={`${uid}-items`}>
          <h3
            id={`${uid}-items`}
            className="font-display text-base font-semibold text-instrument"
          >
            {t("exercise.routineManage.itemsTitle")}
          </h3>
          {items.length === 0 ? (
            <p className="mt-2 text-xs leading-4 text-muted">
              {t("exercise.routineManage.itemsEmpty")}
            </p>
          ) : (
            <div className="mt-2 flex flex-col gap-3">
              {PHASE_ORDER.map((phase) => {
                const phaseItems = items.filter(
                  (item) => (item.phase ?? "main").toLowerCase() === phase,
                );
                if (phaseItems.length === 0) return null;
                return (
                  <div key={phase} className="rounded-lg border border-hair bg-card p-3">
                    <h4 className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-signal-soft">
                      {t(PHASE_LABEL_KEYS[phase])}
                    </h4>
                    <ul className="mt-2 flex flex-col gap-2">
                      {phaseItems.map((item, index) => {
                        const { display, english } = exerciseDisplayName(
                          item,
                          t("exercise.exerciseFallback", { n: index + 1 }),
                        );
                        const meta = itemMeta(item);
                        return (
                          <li
                            key={item.id}
                            className="rounded-md border border-hair bg-panel/60 p-2.5"
                          >
                            <p className="break-words text-sm font-semibold text-instrument">
                              {display}
                            </p>
                            {english ? (
                              <p className="mt-0.5 break-words font-mono text-[11px] leading-4 text-muted">
                                {english}
                              </p>
                            ) : null}
                            {meta.length > 0 ? (
                              <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs leading-4 text-instrument-dim">
                                {meta.map((part) => (
                                  <span key={part}>{part}</span>
                                ))}
                              </p>
                            ) : null}
                            {item.notes?.trim() ? (
                              <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-4 text-muted">
                                {item.notes.trim()}
                              </p>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <div className="flex flex-wrap gap-2 border-t border-hair pt-4">
          <button
            type="button"
            onClick={() => onEdit(workout)}
            disabled={pending !== null}
            className={`${deck.signalAction} min-h-11`}
          >
            {t("exercise.routineManage.edit")}
          </button>
          <button
            type="button"
            onClick={() => void handleSaveTemplate()}
            disabled={pending !== null}
            aria-busy={pending === "template"}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {pending === "template"
              ? t("exercise.routineManage.saveTemplatePending")
              : t("exercise.routineManage.saveTemplate")}
          </button>
          <button
            type="button"
            onClick={() => setDeleteConfirmOpen(true)}
            disabled={pending !== null}
            className={`${deck.dangerAction} min-h-11`}
          >
            {t("exercise.routineManage.deleteAction")}
          </button>
        </div>

        {deleteConfirmOpen ? (
          <div
            role="group"
            aria-label={t("exercise.routineManage.deleteConfirmTitle")}
            className="rounded-lg border border-alert/40 bg-alert/10 p-3.5"
          >
            <p className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-alert-soft">
              {t("exercise.routineManage.deleteConfirmTitle")}
            </p>
            <p className="mt-1 text-sm leading-5 text-instrument-dim">
              {t("exercise.routineManage.deleteConfirm")}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleDelete()}
                disabled={pending !== null}
                aria-busy={pending === "delete"}
                className={deck.dangerAction}
              >
                {pending === "delete"
                  ? t("exercise.routineManage.deleting")
                  : t("exercise.routineManage.deleteConfirmAction")}
              </button>
              <button
                type="button"
                onClick={() => setDeleteConfirmOpen(false)}
                disabled={pending !== null}
                className={`${deck.ghostButton} min-h-11 justify-center`}
              >
                {t("exercise.routineManage.deleteCancel")}
              </button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-col gap-2 rounded-lg border border-hair bg-panel/50 p-3">
          <h3 className="font-display text-base font-semibold text-instrument">
            {t("exercise.routineManage.duplicateTitle")}
          </h3>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <label htmlFor={`${uid}-duplicate-date`} className={LABEL_CLASS}>
                {t("exercise.routineManage.duplicateDateLabel")}
              </label>
              <input
                id={`${uid}-duplicate-date`}
                type="date"
                value={duplicateDate}
                onChange={(event) => setDuplicateDate(event.target.value)}
                className={FIELD_CLASS}
              />
            </div>
            <button
              type="button"
              onClick={() => void handleDuplicate()}
              disabled={pending !== null}
              aria-busy={pending === "duplicate"}
              className={`${deck.ghostButton} min-h-11 justify-center`}
            >
              {pending === "duplicate"
                ? t("exercise.routineManage.duplicatePending")
                : t("exercise.routineManage.duplicateAction")}
            </button>
          </div>
        </div>

        <div className="flex justify-end border-t border-hair pt-4">
          <button
            type="button"
            onClick={onClose}
            disabled={pending !== null}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.common.close")}
          </button>
        </div>
      </div>
    </ExerciseModal>
  );
}
