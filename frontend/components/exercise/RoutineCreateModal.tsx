"use client";

import { useRef, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { ApiError, serverMessage } from "@/lib/api/client";
import {
  createExerciseWorkout,
  type CreateWorkoutBody,
  type CreateWorkoutItemBody,
  type ExerciseCatalogWire,
  type ExercisePhase,
  type ExerciseWorkoutWire,
} from "@/lib/api/exercise";
import { formatLongDate, isYmd } from "@/lib/exercise/exercise";
import {
  EQUIPMENT_TOKENS,
  catalogDisplayName,
  equipmentLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

interface DraftItem {
  key: string;
  exerciseId: string;
  name: string;
  phase: ExercisePhase;
  sets: string;
  reps: string;
  durationSeconds: string;
  restSeconds: string;
  targetWeight: string;
  notes: string;
}

function makeDraftItem(exercise: ExerciseCatalogWire, key: string): DraftItem {
  return {
    key,
    exerciseId: exercise.id,
    name: catalogDisplayName(exercise).display,
    phase: "main",
    sets: "3",
    reps: "10",
    durationSeconds: "",
    restSeconds: "60",
    targetWeight: "",
    notes: "",
  };
}

function parseOptionalInt(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { value: null, invalid: true };
  return { value, invalid: false };
}

const PHASE_OPTIONS: Array<{ value: ExercisePhase; labelKey: "exercise.phaseWarmup" | "exercise.phaseMain" | "exercise.phaseCooldown" }> = [
  { value: "warmup", labelKey: "exercise.phaseWarmup" },
  { value: "main", labelKey: "exercise.phaseMain" },
  { value: "cooldown", labelKey: "exercise.phaseCooldown" },
];

export default function RoutineCreateModal({
  initialExercise,
  catalog,
  defaultDate,
  onClose,
  onCreated,
}: {
  initialExercise: ExerciseCatalogWire | null;
  catalog: ExerciseCatalogWire[];
  defaultDate: string;
  onClose: () => void;
  onCreated: (workout: ExerciseWorkoutWire) => void | Promise<void>;
}) {
  const knownEquipment = new Set<string>(EQUIPMENT_TOKENS);
  const initialEquipment = (initialExercise?.equipment ?? [])
    .map((token) => String(token).trim().toLowerCase())
    .filter((token) => token && knownEquipment.has(token));

  const [date, setDate] = useState(defaultDate);
  const [title, setTitle] = useState("");
  const [focus, setFocus] = useState("");
  const [plannedMinutes, setPlannedMinutes] = useState("");
  const [estimatedMinutes, setEstimatedMinutes] = useState("");
  const [selectedEquipment, setSelectedEquipment] = useState<string[]>(() =>
    Array.from(new Set(initialEquipment)),
  );
  const [items, setItems] = useState<DraftItem[]>(() =>
    initialExercise ? [makeDraftItem(initialExercise, "draft-initial")] : [],
  );
  const [pickId, setPickId] = useState("");
  const nextKey = useRef(1);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);

  const extraTokens = selectedEquipment.filter((token) => !knownEquipment.has(token));
  const equipmentOptions: string[] = [...EQUIPMENT_TOKENS, ...extraTokens];

  function toggleEquipment(token: string): void {
    setSelectedEquipment((current) =>
      current.includes(token)
        ? current.filter((entry) => entry !== token)
        : [...current, token],
    );
  }

  function addExercise(): void {
    const exercise = catalog.find((entry) => entry.id === pickId);
    if (!exercise) return;
    const key = `draft-${nextKey.current}`;
    nextKey.current += 1;
    setItems((current) => [...current, makeDraftItem(exercise, key)]);
    setPickId("");
  }

  function updateItem(key: string, patch: Partial<DraftItem>): void {
    setItems((current) =>
      current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  }

  function removeItem(key: string): void {
    setItems((current) => current.filter((item) => item.key !== key));
  }

  function validate(): string | null {
    if (!title.trim()) return t("exercise.routine.errors.titleRequired");
    if (!isYmd(date.trim())) return t("exercise.routine.errors.dateInvalid");
    const planned = parseOptionalInt(plannedMinutes);
    if (
      planned.invalid ||
      (planned.value !== null && (planned.value < 1 || planned.value > 600))
    ) {
      return t("exercise.routine.errors.minutesInvalid");
    }
    const estimated = parseOptionalInt(estimatedMinutes);
    if (
      estimated.invalid ||
      (estimated.value !== null && (estimated.value < 1 || estimated.value > 600))
    ) {
      return t("exercise.routine.errors.minutesInvalid");
    }
    if (items.length === 0) return t("exercise.routine.errors.itemsRequired");
    for (const item of items) {
      const sets = parseOptionalInt(item.sets);
      if (sets.invalid || sets.value === null || sets.value < 1 || sets.value > 50) {
        return t("exercise.routine.errors.setsInvalid");
      }
      const reps = parseOptionalInt(item.reps);
      if (reps.invalid || (reps.value !== null && (reps.value < 1 || reps.value > 1000))) {
        return t("exercise.routine.errors.repsInvalid");
      }
      const duration = parseOptionalInt(item.durationSeconds);
      if (
        duration.invalid ||
        (duration.value !== null && (duration.value < 1 || duration.value > 36000))
      ) {
        return t("exercise.routine.errors.durationInvalid");
      }
      if (reps.value === null && duration.value === null) {
        return t("exercise.routine.errors.metricRequired");
      }
      const rest = parseOptionalInt(item.restSeconds);
      if (rest.invalid || (rest.value !== null && (rest.value < 0 || rest.value > 3600))) {
        return t("exercise.routine.errors.restInvalid");
      }
      const weight = item.targetWeight.trim();
      if (weight && (!/^\d+(\.\d{1,2})?$/.test(weight) || Number(weight) > 10000)) {
        return t("exercise.routine.errors.weightInvalid");
      }
    }
    return null;
  }

  async function submit(replace: boolean): Promise<void> {
    if (pending) return;
    setError(null);
    setConflictMessage(null);
    const failure = validate();
    if (failure) {
      setError(failure);
      return;
    }
    const planned = parseOptionalInt(plannedMinutes);
    const estimated = parseOptionalInt(estimatedMinutes);
    const body: CreateWorkoutBody = {
      date: date.trim(),
      title: title.trim(),
      source: "manual",
      equipment: equipmentOptions.filter((token) => selectedEquipment.includes(token)),
      items: items.map((item, index) => {
        const input: CreateWorkoutItemBody = {
          position: index,
          phase: item.phase,
          exercise_id: item.exerciseId,
          sets: Number(item.sets.trim()),
          rest_seconds: item.restSeconds.trim() ? Number(item.restSeconds.trim()) : 0,
        };
        if (item.reps.trim()) input.reps = Number(item.reps.trim());
        if (item.durationSeconds.trim()) {
          input.duration_seconds = Number(item.durationSeconds.trim());
        }
        if (item.targetWeight.trim()) input.target_weight = Number(item.targetWeight.trim());
        if (item.notes.trim()) input.notes = item.notes.trim();
        return input;
      }),
    };
    if (focus.trim()) body.focus = focus.trim();
    if (planned.value !== null) body.planned_minutes = planned.value;
    if (estimated.value !== null) body.estimated_minutes = estimated.value;
    if (replace) body.replace = true;

    setPending(true);
    try {
      const created = await createExerciseWorkout(body);
      await onCreated(created);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !replace) {
        setConflictMessage(
          serverMessage(err, t("exercise.routine.errors.dateConflict")),
        );
      } else {
        setError(serverMessage(err, t("exercise.routine.errors.saveFailed")));
      }
    } finally {
      setPending(false);
    }
  }

  const conflictDate = isYmd(date.trim()) ? formatLongDate(date.trim()) : date.trim();

  return (
    <ExerciseModal
      title={t("exercise.routine.title")}
      subtitle={t("exercise.routine.subtitle")}
      onClose={onClose}
      panelClassName="max-w-3xl"
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(false);
        }}
      >
        {error ? (
          <p role="alert" className={deck.alertBanner}>
            {error}
          </p>
        ) : null}
        {conflictMessage ? (
          <div
            role="alert"
            className="rounded-lg border border-warn/40 bg-warn/[0.08] p-3.5"
          >
            <p className="font-mono text-[11px] font-bold uppercase leading-4 tracking-[0.08em] text-warn-soft">
              {t("exercise.routine.conflictTitle")}
            </p>
            <p className="mt-1 text-sm leading-5 text-instrument-dim">
              {conflictMessage}
            </p>
            <p className="mt-1 text-xs leading-4 text-muted">
              {t("exercise.routine.replaceConfirm", { date: conflictDate })}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void submit(true)}
                disabled={pending}
                className={deck.signalAction}
              >
                {t("exercise.routine.replaceAction")}
              </button>
              <button
                type="button"
                onClick={() => setConflictMessage(null)}
                disabled={pending}
                className={`${deck.ghostButton} min-h-11 justify-center`}
              >
                {t("exercise.routine.replaceCancel")}
              </button>
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="routine-date" className={LABEL_CLASS}>
              {t("exercise.routine.dateLabel")}
            </label>
            <input
              id="routine-date"
              type="date"
              value={date}
              onChange={(event) => setDate(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="routine-title" className={LABEL_CLASS}>
              {t("exercise.routine.titleLabel")}
            </label>
            <input
              id="routine-title"
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("exercise.routine.titlePlaceholder")}
              className={FIELD_CLASS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="routine-focus" className={LABEL_CLASS}>
              {t("exercise.routine.focusLabel")}
            </label>
            <input
              id="routine-focus"
              type="text"
              value={focus}
              onChange={(event) => setFocus(event.target.value)}
              placeholder={t("exercise.routine.focusPlaceholder")}
              className={FIELD_CLASS}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="routine-planned" className={LABEL_CLASS}>
                {t("exercise.routine.plannedMinutesLabel")}
              </label>
              <input
                id="routine-planned"
                type="number"
                inputMode="numeric"
                min={1}
                max={600}
                step={1}
                value={plannedMinutes}
                onChange={(event) => setPlannedMinutes(event.target.value)}
                className={FIELD_CLASS}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="routine-estimated" className={LABEL_CLASS}>
                {t("exercise.routine.estimatedMinutesLabel")}
              </label>
              <input
                id="routine-estimated"
                type="number"
                inputMode="numeric"
                min={1}
                max={600}
                step={1}
                value={estimatedMinutes}
                onChange={(event) => setEstimatedMinutes(event.target.value)}
                className={FIELD_CLASS}
              />
            </div>
          </div>
        </div>

        <fieldset className="min-w-0 border-0 p-0">
          <legend className={LABEL_CLASS}>{t("exercise.routine.equipmentLabel")}</legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {equipmentOptions.map((token) => {
              const selected = selectedEquipment.includes(token);
              return (
                <button
                  key={token}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleEquipment(token)}
                  className={`inline-flex min-h-11 items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                    selected
                      ? "border-signal/50 bg-signal/15 text-signal-soft"
                      : "border-hair bg-card text-instrument-dim hover:border-hair-strong hover:text-instrument"
                  }`}
                >
                  {equipmentLabel(token)}
                </button>
              );
            })}
          </div>
        </fieldset>

        <section aria-labelledby="routine-items-title">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h3
                id="routine-items-title"
                className="font-display text-base font-semibold text-instrument"
              >
                {t("exercise.routine.itemsTitle")}
              </h3>
              <p className="mt-0.5 text-xs text-muted">
                {t("exercise.routine.itemsEmptyHint")}
              </p>
            </div>
            <span className={`${deck.countPill} shrink-0`}>{items.length}</span>
          </div>

          {items.length === 0 ? (
            <div className="mt-3 rounded-lg border border-dashed border-hair bg-card/60 p-4 text-center">
              <p className="text-sm font-medium text-instrument-dim">
                {t("exercise.routine.itemsEmpty")}
              </p>
              <p className="mt-1 text-xs text-muted">
                {t("exercise.routine.itemsEmptyHint")}
              </p>
            </div>
          ) : (
            <ul className="mt-3 flex flex-col gap-3">
              {items.map((item, index) => {
                const idFor = (field: string): string =>
                  `routine-item-${item.key}-${field}`;
                return (
                  <li
                    key={item.key}
                    aria-label={t("exercise.routine.itemTitle", { n: index + 1 })}
                    className="rounded-lg border border-hair bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
                          {t("exercise.routine.itemTitle", { n: index + 1 })}
                        </p>
                        <p className="mt-0.5 break-words text-sm font-semibold text-instrument">
                          {item.name}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeItem(item.key)}
                        aria-label={t("exercise.routine.removeItemLabel", {
                          name: item.name,
                        })}
                        className={`${deck.dangerAction} min-h-11`}
                      >
                        {t("exercise.routine.removeItem")}
                      </button>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("phase")} className={LABEL_CLASS}>
                          {t("exercise.routine.phaseLabel")}
                        </label>
                        <select
                          id={idFor("phase")}
                          value={item.phase}
                          onChange={(event) =>
                            updateItem(item.key, {
                              phase: event.target.value as ExercisePhase,
                            })
                          }
                          className={FIELD_CLASS}
                        >
                          {PHASE_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {t(option.labelKey)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("sets")} className={LABEL_CLASS}>
                          {t("exercise.routine.setsLabel")}
                        </label>
                        <input
                          id={idFor("sets")}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={50}
                          step={1}
                          value={item.sets}
                          onChange={(event) =>
                            updateItem(item.key, { sets: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("reps")} className={LABEL_CLASS}>
                          {t("exercise.routine.repsLabel")}
                        </label>
                        <input
                          id={idFor("reps")}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={1000}
                          step={1}
                          value={item.reps}
                          onChange={(event) =>
                            updateItem(item.key, { reps: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("duration")} className={LABEL_CLASS}>
                          {t("exercise.routine.durationLabel")}
                        </label>
                        <input
                          id={idFor("duration")}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={36000}
                          step={1}
                          value={item.durationSeconds}
                          onChange={(event) =>
                            updateItem(item.key, {
                              durationSeconds: event.target.value,
                            })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("rest")} className={LABEL_CLASS}>
                          {t("exercise.routine.restLabel")}
                        </label>
                        <input
                          id={idFor("rest")}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={3600}
                          step={1}
                          value={item.restSeconds}
                          onChange={(event) =>
                            updateItem(item.key, { restSeconds: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={idFor("weight")} className={LABEL_CLASS}>
                          {t("exercise.routine.targetWeightLabel")}
                        </label>
                        <input
                          id={idFor("weight")}
                          type="text"
                          inputMode="decimal"
                          value={item.targetWeight}
                          onChange={(event) =>
                            updateItem(item.key, { targetWeight: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="col-span-2 flex flex-col gap-1 sm:col-span-3">
                        <label htmlFor={idFor("notes")} className={LABEL_CLASS}>
                          {t("exercise.routine.notesLabel")}
                        </label>
                        <input
                          id={idFor("notes")}
                          type="text"
                          value={item.notes}
                          onChange={(event) =>
                            updateItem(item.key, { notes: event.target.value })
                          }
                          placeholder={t("exercise.routine.notesPlaceholder")}
                          className={FIELD_CLASS}
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="mt-4 rounded-lg border border-hair bg-panel/60 p-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <label htmlFor="routine-add-exercise" className={LABEL_CLASS}>
                  {t("exercise.routine.addExerciseLabel")}
                </label>
                <select
                  id="routine-add-exercise"
                  value={pickId}
                  onChange={(event) => setPickId(event.target.value)}
                  disabled={catalog.length === 0}
                  className={FIELD_CLASS}
                >
                  <option value="">{t("exercise.routine.addExercisePlaceholder")}</option>
                  {catalog.map((exercise) => (
                    <option key={exercise.id} value={exercise.id}>
                      {catalogDisplayName(exercise).display}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                onClick={addExercise}
                disabled={!pickId || pending}
                className={`${deck.ghostButton} min-h-11 justify-center`}
              >
                {t("exercise.routine.addExerciseButton")}
              </button>
            </div>
            {catalog.length === 0 ? (
              <p className="mt-2 text-xs leading-4 text-muted">
                {t("exercise.routine.addExerciseNoCatalog")}
              </p>
            ) : null}
          </div>
        </section>

        <div className="flex flex-col gap-2 border-t border-hair pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className={`${deck.ghostButton} min-h-11 justify-center`}
          >
            {t("exercise.routine.cancel")}
          </button>
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} min-h-11 justify-center`}
          >
            {pending ? t("exercise.routine.saving") : t("exercise.routine.save")}
          </button>
        </div>
      </form>
    </ExerciseModal>
  );
}
