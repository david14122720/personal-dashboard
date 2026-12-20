"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  patchExerciseSession,
  type ExerciseSessionWire,
  type ExerciseSetLogPatch,
  type ExerciseSetLogWire,
  type PatchExerciseSessionBody,
} from "@/lib/api/exercise";
import { formatLongDate } from "@/lib/exercise/exercise";
import { muscleLabel } from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

interface SetDraft {
  key: string;
  id?: string;
  workout_item_id?: string | null;
  set_number: number;
  exercise_name: string;
  primary_muscles: string[];
  secondary_muscles: string[];
  reps: string;
  duration_seconds: string;
  weight: string;
  notes: string;
}

function toDraft(log: ExerciseSetLogWire, index: number): SetDraft {
  const weight =
    log.weight === null || log.weight === undefined ? "" : String(log.weight).trim();
  return {
    key: log.id ?? `${log.workout_item_id ?? "set"}-${log.set_number}-${index}`,
    id: log.id,
    workout_item_id: log.workout_item_id ?? null,
    set_number: log.set_number,
    exercise_name: (log.exercise_name ?? "").trim(),
    primary_muscles: Array.isArray(log.primary_muscles) ? log.primary_muscles : [],
    secondary_muscles: Array.isArray(log.secondary_muscles) ? log.secondary_muscles : [],
    reps: log.reps === null || log.reps === undefined ? "" : String(log.reps),
    duration_seconds:
      log.duration_seconds === null || log.duration_seconds === undefined
        ? ""
        : String(log.duration_seconds),
    weight,
    notes: (log.notes ?? "").trim(),
  };
}

function parseOptionalInteger(
  raw: string,
): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { value: null, invalid: true };
  return { value, invalid: false };
}

function parseOptionalWeight(
  raw: string,
): { value: string | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed) || Number(trimmed) > 10000) {
    return { value: null, invalid: true };
  }
  return { value: trimmed, invalid: false };
}

export default function SessionEditModal({
  session,
  onClose,
  onSaved,
}: {
  session: ExerciseSessionWire;
  onClose: () => void;
  onSaved: (session: ExerciseSessionWire) => void | Promise<void>;
}) {
  const uid = useId().replace(/:/g, "");
  const [rpe, setRpe] = useState(
    session.rpe === null || session.rpe === undefined ? "" : String(session.rpe),
  );
  const [energy, setEnergy] = useState(
    session.energy === null || session.energy === undefined
      ? ""
      : String(session.energy),
  );
  const [discomfort, setDiscomfort] = useState(session.discomfort ?? "");
  const [notes, setNotes] = useState(session.notes ?? "");
  const [sets, setSets] = useState<SetDraft[]>(() =>
    (session.set_logs ?? []).map((log, index) => toDraft(log, index)),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function updateSet(key: string, patch: Partial<SetDraft>): void {
    setSets((current) =>
      current.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)),
    );
  }

  function validate(): string | null {
    const rpeParsed = parseOptionalInteger(rpe);
    if (
      rpeParsed.invalid ||
      (rpeParsed.value !== null && (rpeParsed.value < 1 || rpeParsed.value > 10))
    ) {
      return t("exercise.history.validation.rpe");
    }
    const energyParsed = parseOptionalInteger(energy);
    if (
      energyParsed.invalid ||
      (energyParsed.value !== null &&
        (energyParsed.value < 1 || energyParsed.value > 5))
    ) {
      return t("exercise.history.validation.energy");
    }
    if (discomfort.trim().length > 2000) {
      return t("exercise.history.validation.discomfort");
    }
    if (notes.trim().length > 4000) {
      return t("exercise.history.validation.notes");
    }
    for (const entry of sets) {
      const reps = parseOptionalInteger(entry.reps);
      if (
        reps.invalid ||
        (reps.value !== null && (reps.value < 1 || reps.value > 1000))
      ) {
        return t("exercise.history.validation.setReps");
      }
      const duration = parseOptionalInteger(entry.duration_seconds);
      if (
        duration.invalid ||
        (duration.value !== null &&
          (duration.value < 1 || duration.value > 36000))
      ) {
        return t("exercise.history.validation.setDuration");
      }
      if (reps.value === null && duration.value === null) {
        return t("exercise.history.validation.setMetric");
      }
      const weight = parseOptionalWeight(entry.weight);
      if (weight.invalid) return t("exercise.history.validation.setWeight");
      if (entry.notes.trim().length > 2000) {
        return t("exercise.history.validation.setNotes");
      }
    }
    return null;
  }

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setError(null);
    const failure = validate();
    if (failure) {
      setError(failure);
      return;
    }

    const rpeValue = parseOptionalInteger(rpe).value;
    const energyValue = parseOptionalInteger(energy).value;
    const body: PatchExerciseSessionBody = {
      rpe: rpeValue,
      energy: energyValue,
      discomfort: discomfort.trim() ? discomfort.trim() : null,
      notes: notes.trim() ? notes.trim() : null,
    };
    if (sets.length > 0) {
      body.set_logs = sets.map((entry) => {
        const patch: ExerciseSetLogPatch = {
          reps: parseOptionalInteger(entry.reps).value,
          duration_seconds: parseOptionalInteger(entry.duration_seconds).value,
          weight: parseOptionalWeight(entry.weight).value,
          notes: entry.notes.trim() ? entry.notes.trim() : null,
        };
        if (entry.id) {
          patch.id = entry.id;
        } else if (entry.workout_item_id) {
          patch.workout_item_id = entry.workout_item_id;
          patch.set_number = entry.set_number;
        }
        return patch;
      });
    }

    setPending(true);
    try {
      const updated = await patchExerciseSession(session.id, body);
      await onSaved(updated);
      onClose();
    } catch (err) {
      setError(
        serverMessage(err, t("exercise.history.editFailed")),
      );
    } finally {
      setPending(false);
    }
  }

  const dateLabel = formatLongDate(
    (session.workout_date ?? session.started_at ?? "").slice(0, 10),
  );

  return (
    <ExerciseModal
      title={t("exercise.history.editTitle")}
      subtitle={`${dateLabel}${session.workout_title ? ` · ${session.workout_title}` : ""}`}
      onClose={onClose}
      panelClassName="max-w-3xl"
    >
      <form noValidate className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}

        <p className="text-xs leading-4 text-muted">
          {t("exercise.history.editSubtitle")}
        </p>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`history-edit-rpe-${uid}`} className={LABEL_CLASS}>
              {t("exercise.history.rpeLabel")}
            </label>
            <input
              id={`history-edit-rpe-${uid}`}
              type="number"
              inputMode="numeric"
              min={1}
              max={10}
              step={1}
              value={rpe}
              onChange={(event) => setRpe(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`history-edit-energy-${uid}`} className={LABEL_CLASS}>
              {t("exercise.history.energyLabel")}
            </label>
            <input
              id={`history-edit-energy-${uid}`}
              type="number"
              inputMode="numeric"
              min={1}
              max={5}
              step={1}
              value={energy}
              onChange={(event) => setEnergy(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`history-edit-discomfort-${uid}`} className={LABEL_CLASS}>
            {t("exercise.history.discomfortLabel")}
          </label>
          <textarea
            id={`history-edit-discomfort-${uid}`}
            value={discomfort}
            onChange={(event) => setDiscomfort(event.target.value)}
            rows={2}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`history-edit-notes-${uid}`} className={LABEL_CLASS}>
            {t("exercise.history.notesLabel")}
          </label>
          <textarea
            id={`history-edit-notes-${uid}`}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={2}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <section aria-labelledby={`history-edit-sets-${uid}`} className="min-w-0">
          <h3
            id={`history-edit-sets-${uid}`}
            className="font-display text-base font-semibold text-instrument"
          >
            {t("exercise.history.setsEditTitle")}
          </h3>
          <p className="mt-0.5 text-xs leading-4 text-muted">
            {t("exercise.history.setLockedHint")}
          </p>

          {sets.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-hair bg-card/60 p-3 text-xs text-muted">
              {t("exercise.history.setsEmpty")}
            </p>
          ) : (
            <ul className="mt-3 flex flex-col gap-3">
              {sets.map((entry, index) => {
                const itemId = `${uid}-set-${index}`;
                const repsLabel = `${t("exercise.history.setRepsLabel")} · ${t(
                  "exercise.history.setNumberLabel",
                  { n: entry.set_number },
                )}`;
                const durationLabel = `${t(
                  "exercise.history.setDurationLabel",
                )} · ${t("exercise.history.setNumberLabel", { n: entry.set_number })}`;
                const weightLabel = `${t("exercise.history.setWeightLabel")} · ${t(
                  "exercise.history.setNumberLabel",
                  { n: entry.set_number },
                )}`;
                const notesLabel = `${t("exercise.history.setNotesLabel")} · ${t(
                  "exercise.history.setNumberLabel",
                  { n: entry.set_number },
                )}`;
                return (
                  <li
                    key={entry.key}
                    aria-label={`${
                      entry.exercise_name || t("exercise.history.setExercise")
                    } · ${t("exercise.history.setNumberLabel", {
                      n: entry.set_number,
                    })}`}
                    className="rounded-lg border border-hair bg-card p-3"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className="break-words text-sm font-semibold text-instrument">
                        {entry.exercise_name || t("exercise.history.setExercise")}
                      </p>
                      <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-signal-soft">
                        {t("exercise.history.setNumberLabel", { n: entry.set_number })}
                      </p>
                    </div>
                    {entry.primary_muscles.length > 0 || entry.secondary_muscles.length > 0 ? (
                      <p className="mt-0.5 break-words text-[11px] leading-4 text-muted">
                        {[
                          ...entry.primary_muscles.map(muscleLabel),
                          ...entry.secondary_muscles.map(muscleLabel),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ) : null}
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${itemId}-reps`} className={LABEL_CLASS}>
                          {repsLabel}
                        </label>
                        <input
                          id={`${itemId}-reps`}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={1000}
                          step={1}
                          value={entry.reps}
                          onChange={(event) =>
                            updateSet(entry.key, { reps: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${itemId}-duration`} className={LABEL_CLASS}>
                          {durationLabel}
                        </label>
                        <input
                          id={`${itemId}-duration`}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={36000}
                          step={1}
                          value={entry.duration_seconds}
                          onChange={(event) =>
                            updateSet(entry.key, {
                              duration_seconds: event.target.value,
                            })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${itemId}-weight`} className={LABEL_CLASS}>
                          {weightLabel}
                        </label>
                        <input
                          id={`${itemId}-weight`}
                          type="text"
                          inputMode="decimal"
                          value={entry.weight}
                          onChange={(event) =>
                            updateSet(entry.key, { weight: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`${itemId}-notes`} className={LABEL_CLASS}>
                          {notesLabel}
                        </label>
                        <input
                          id={`${itemId}-notes`}
                          type="text"
                          value={entry.notes}
                          onChange={(event) =>
                            updateSet(entry.key, { notes: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="flex flex-col gap-2 border-t border-hair pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.history.editCancel")}
          </button>
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {pending ? t("exercise.history.editSaving") : t("exercise.history.editSave")}
          </button>
        </div>
      </form>
    </ExerciseModal>
  );
}
