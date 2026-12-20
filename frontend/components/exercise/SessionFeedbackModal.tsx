"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import type { WorkoutFeedbackBody } from "@/lib/api/exercise";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

function parseOptionalInt(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { value: null, invalid: true };
  return { value, invalid: false };
}

/**
 * Optional post-session feedback panel. Every field is optional: the footer
 * keeps a one-tap "Terminar sin feedback" path and the main submit sends only
 * the filled values. Server errors are shown with `serverMessage` and keep the
 * modal open for retry.
 */
export default function SessionFeedbackModal({
  onClose,
  onSubmit,
}: {
  onClose: () => void;
  onSubmit: (body: WorkoutFeedbackBody) => Promise<void>;
}) {
  const uid = useId().replace(/:/g, "");
  const [rpe, setRpe] = useState("");
  const [energy, setEnergy] = useState("");
  const [discomfort, setDiscomfort] = useState("");
  const [notes, setNotes] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function validate(): string | null {
    const rpeParsed = parseOptionalInt(rpe);
    if (
      rpeParsed.invalid ||
      (rpeParsed.value !== null && (rpeParsed.value < 1 || rpeParsed.value > 10))
    ) {
      return t("exercise.session.feedbackRpeInvalid");
    }
    const energyParsed = parseOptionalInt(energy);
    if (
      energyParsed.invalid ||
      (energyParsed.value !== null &&
        (energyParsed.value < 1 || energyParsed.value > 5))
    ) {
      return t("exercise.session.feedbackEnergyInvalid");
    }
    if (discomfort.trim().length > 2000) {
      return t("exercise.session.feedbackDiscomfortTooLong");
    }
    if (notes.trim().length > 4000) {
      return t("exercise.session.feedbackNotesTooLong");
    }
    return null;
  }

  function buildBody(): WorkoutFeedbackBody {
    const body: WorkoutFeedbackBody = {};
    const rpeValue = parseOptionalInt(rpe).value;
    const energyValue = parseOptionalInt(energy).value;
    if (rpeValue !== null) body.rpe = rpeValue;
    if (energyValue !== null) body.energy = energyValue;
    if (discomfort.trim()) body.discomfort = discomfort.trim();
    if (notes.trim()) body.notes = notes.trim();
    return body;
  }

  async function submit(body: WorkoutFeedbackBody): Promise<void> {
    if (pending) return;
    setError(null);
    setPending(true);
    try {
      await onSubmit(body);
      onClose();
    } catch (err) {
      setError(serverMessage(err, t("exercise.actionFailed")));
    } finally {
      setPending(false);
    }
  }

  function handleSubmit(event: React.FormEvent): void {
    event.preventDefault();
    if (pending) return;
    const failure = validate();
    if (failure) {
      setError(failure);
      return;
    }
    void submit(buildBody());
  }

  return (
    <ExerciseModal
      title={t("exercise.session.feedbackTitle")}
      subtitle={t("exercise.session.feedbackSubtitle")}
      onClose={onClose}
      panelClassName="max-w-xl"
    >
      <form noValidate className="flex flex-col gap-4" onSubmit={handleSubmit}>
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}

        <p className="text-xs leading-4 text-muted">
          {t("exercise.session.feedbackHint")}
        </p>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`session-feedback-rpe-${uid}`} className={LABEL_CLASS}>
              {t("exercise.session.feedbackRpeLabel")}
            </label>
            <input
              id={`session-feedback-rpe-${uid}`}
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
            <label htmlFor={`session-feedback-energy-${uid}`} className={LABEL_CLASS}>
              {t("exercise.session.feedbackEnergyLabel")}
            </label>
            <input
              id={`session-feedback-energy-${uid}`}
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
          <label htmlFor={`session-feedback-discomfort-${uid}`} className={LABEL_CLASS}>
            {t("exercise.session.feedbackDiscomfortLabel")}
          </label>
          <textarea
            id={`session-feedback-discomfort-${uid}`}
            value={discomfort}
            onChange={(event) => setDiscomfort(event.target.value)}
            placeholder={t("exercise.session.feedbackDiscomfortPlaceholder")}
            rows={2}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor={`session-feedback-notes-${uid}`} className={LABEL_CLASS}>
            {t("exercise.session.feedbackNotesLabel")}
          </label>
          <textarea
            id={`session-feedback-notes-${uid}`}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder={t("exercise.session.feedbackNotesPlaceholder")}
            rows={2}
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
            {t("exercise.session.feedbackCancel")}
          </button>
          <button
            type="button"
            onClick={() => {
              setError(null);
              void submit({});
            }}
            disabled={pending}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.session.feedbackSkip")}
          </button>
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {pending
              ? t("exercise.finishPending")
              : t("exercise.session.feedbackSubmit")}
          </button>
        </div>
      </form>
    </ExerciseModal>
  );
}
