"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  useExerciseBodyActions,
  type BodyMeasurementPoint,
  type PatchMeasurementBody,
  type PutMeasurementBody,
} from "@/lib/api/exercise";
import {
  isYmd,
  todayInBogota,
} from "@/lib/exercise/exercise";
import {
  parseOptionalDecimalInRange,
} from "@/lib/exercise/body";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const HINT_CLASS = "text-[11px] leading-4 text-muted";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

export interface WeightLogModalProps {
  /** `create` upserts by date with PUT; `edit` patches weight/optional fields. */
  mode?: "create" | "edit";
  /** Existing measurement for `edit` mode (date identifies the PATCH path). */
  measurement?: BodyMeasurementPoint | null;
  onClose: () => void;
  onSaved?: (message: string) => void;
}

/**
 * Shared body-weight modal (Perfil, Hoy and Progreso). Accessible dialog via
 * `ExerciseModal` (focus trap, Esc, backdrop, scroll lock, focus restore).
 * Create mode PUTs an upsert keyed by the Bogotá calendar day (default today);
 * edit mode PATCHes weight/body_fat/waist/notes with explicit `null` clears.
 */
export default function WeightLogModal({
  mode = "create",
  measurement,
  onClose,
  onSaved,
}: WeightLogModalProps) {
  const uid = useId().replace(/:/g, "");
  const editing = mode === "edit" && Boolean(measurement);
  const measurementDate = measurement?.date ? measurement.date.slice(0, 10) : "";

  const [date, setDate] = useState(() =>
    editing ? measurementDate : todayInBogota(),
  );
  const [weight, setWeight] = useState(() =>
    measurement?.weight != null ? String(measurement.weight) : "",
  );
  const [bodyFat, setBodyFat] = useState(() =>
    measurement?.body_fat != null ? String(measurement.body_fat) : "",
  );
  const [waist, setWaist] = useState(() =>
    measurement?.waist != null ? String(measurement.waist) : "",
  );
  const [notes, setNotes] = useState(() => measurement?.notes?.trim() ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { saveMeasurement, updateMeasurement } = useExerciseBodyActions();

  function buildPayload(): {
    failure: string | null;
    put?: PutMeasurementBody;
    patch?: PatchMeasurementBody;
  } {
    const dateValue = date.trim();
    if (dateValue) {
      if (!isYmd(dateValue) || dateValue < "1900-01-01") {
        return { failure: t("exercise.weightModal.errors.dateInvalid") };
      }
      if (dateValue > todayInBogota()) {
        return { failure: t("exercise.weightModal.errors.dateFuture") };
      }
    }

    if (!weight.trim()) {
      return { failure: t("exercise.weightModal.errors.weightRequired") };
    }
    const weightParsed = parseOptionalDecimalInRange(weight, 20, 500);
    if (weightParsed.invalid || weightParsed.value === null) {
      return { failure: t("exercise.weightModal.errors.weightInvalid") };
    }

    const bodyFatParsed = parseOptionalDecimalInRange(bodyFat, 1, 80);
    if (bodyFatParsed.invalid) {
      return { failure: t("exercise.weightModal.errors.bodyFatInvalid") };
    }
    const waistParsed = parseOptionalDecimalInRange(waist, 30, 300);
    if (waistParsed.invalid) {
      return { failure: t("exercise.weightModal.errors.waistInvalid") };
    }
    const trimmedNotes = notes.trim();
    if (trimmedNotes.length > 4000) {
      return { failure: t("exercise.weightModal.errors.notesTooLong") };
    }

    if (editing) {
      const patch: PatchMeasurementBody = {
        weight_kg: weightParsed.value,
        body_fat_pct: bodyFatParsed.value,
        waist_cm: waistParsed.value,
        notes: trimmedNotes ? trimmedNotes : null,
      };
      return { failure: null, patch };
    }

    const put: PutMeasurementBody = {
      weight_kg: weightParsed.value,
      source: "manual",
    };
    if (dateValue) put.date = dateValue;
    if (bodyFatParsed.value !== null) put.body_fat_pct = bodyFatParsed.value;
    if (waistParsed.value !== null) put.waist_cm = waistParsed.value;
    if (trimmedNotes) put.notes = trimmedNotes;
    return { failure: null, put };
  }

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setError(null);
    const payload = buildPayload();
    if (payload.failure) {
      setError(payload.failure);
      return;
    }
    setPending(true);
    try {
      if (editing && payload.patch) {
        await updateMeasurement(measurementDate, payload.patch);
        onSaved?.(t("exercise.weightModal.savedEdit"));
      } else if (payload.put) {
        await saveMeasurement(payload.put);
        onSaved?.(t("exercise.weightModal.savedCreate"));
      }
      onClose();
    } catch (err) {
      setError(
        serverMessage(err, t("exercise.weightModal.errors.saveFailed")),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <ExerciseModal
      title={
        editing
          ? t("exercise.weightModal.editTitle")
          : t("exercise.weightModal.title")
      }
      subtitle={t("exercise.weightModal.subtitle")}
      onClose={onClose}
      panelClassName="max-w-lg"
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => void handleSubmit(event)}
      >
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`weight-date-${uid}`} className={LABEL_CLASS}>
              {t("exercise.weightModal.dateLabel")}
            </label>
            <input
              id={`weight-date-${uid}`}
              type="date"
              value={date}
              readOnly={editing}
              aria-readonly={editing || undefined}
              onChange={(event) => setDate(event.target.value)}
              aria-describedby={`weight-date-hint-${uid}`}
              className={FIELD_CLASS}
            />
            <p id={`weight-date-hint-${uid}`} className={HINT_CLASS}>
              {editing
                ? t("exercise.weightModal.dateReadonlyHint")
                : t("exercise.weightModal.dateHint")}
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`weight-kg-${uid}`} className={LABEL_CLASS}>
              {t("exercise.weightModal.weightLabel")}
            </label>
            <input
              id={`weight-kg-${uid}`}
              type="number"
              inputMode="decimal"
              min={20}
              max={500}
              step="0.01"
              required
              aria-required="true"
              value={weight}
              placeholder={t("exercise.weightModal.weightPlaceholder")}
              onChange={(event) => setWeight(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`weight-fat-${uid}`} className={LABEL_CLASS}>
              {t("exercise.weightModal.bodyFatLabel")}
            </label>
            <input
              id={`weight-fat-${uid}`}
              type="number"
              inputMode="decimal"
              min={1}
              max={80}
              step="0.01"
              value={bodyFat}
              placeholder={t("exercise.weightModal.bodyFatPlaceholder")}
              onChange={(event) => setBodyFat(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`weight-waist-${uid}`} className={LABEL_CLASS}>
              {t("exercise.weightModal.waistLabel")}
            </label>
            <input
              id={`weight-waist-${uid}`}
              type="number"
              inputMode="decimal"
              min={30}
              max={300}
              step="0.01"
              value={waist}
              placeholder={t("exercise.weightModal.waistPlaceholder")}
              onChange={(event) => setWaist(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`weight-notes-${uid}`} className={LABEL_CLASS}>
            {t("exercise.weightModal.notesLabel")}
          </label>
          <textarea
            id={`weight-notes-${uid}`}
            value={notes}
            placeholder={t("exercise.weightModal.notesPlaceholder")}
            rows={2}
            onChange={(event) => setNotes(event.target.value)}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <div className="flex flex-col gap-2 border-t border-hair pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.weightModal.cancel")}
          </button>
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {pending
              ? t("exercise.weightModal.saving")
              : editing
                ? t("exercise.weightModal.submitEdit")
                : t("exercise.weightModal.submitCreate")}
          </button>
        </div>
      </form>
    </ExerciseModal>
  );
}
