"use client";

import { useId, useState } from "react";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  EXERCISE_CATALOG_LIMIT,
  addExerciseWorkoutItem,
  deleteExerciseWorkoutItem,
  getExerciseWorkout,
  patchExerciseWorkout,
  patchExerciseWorkoutItem,
  reorderExerciseWorkoutItems,
  useExerciseCatalog,
  type CreateWorkoutItemBody,
  type ExercisePhase,
  type ExerciseWorkoutItemWire,
  type ExerciseWorkoutWire,
  type PatchWorkoutBody,
  type PatchWorkoutItemBody,
} from "@/lib/api/exercise";
import {
  exerciseDisplayName,
  isYmd,
  sortWorkoutItems,
  toStringList,
} from "@/lib/exercise/exercise";
import {
  EQUIPMENT_TOKENS,
  catalogDisplayName,
  equipmentLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseModal from "./ExerciseModal";

const LABEL_CLASS = "text-[11px] font-bold uppercase tracking-wider text-faint";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

const PHASE_OPTIONS: Array<{
  value: ExercisePhase;
  labelKey: "exercise.phaseWarmup" | "exercise.phaseMain" | "exercise.phaseCooldown";
}> = [
  { value: "warmup", labelKey: "exercise.phaseWarmup" },
  { value: "main", labelKey: "exercise.phaseMain" },
  { value: "cooldown", labelKey: "exercise.phaseCooldown" },
];

interface ItemDraft {
  phase: ExercisePhase;
  sets: string;
  reps: string;
  durationSeconds: string;
  restSeconds: string;
  targetWeight: string;
  notes: string;
}

function draftFor(item: ExerciseWorkoutItemWire): ItemDraft {
  const rawPhase = (item.phase ?? "main").trim().toLowerCase();
  const phase: ExercisePhase =
    rawPhase === "warmup" || rawPhase === "cooldown" ? rawPhase : "main";
  return {
    phase,
    sets: item.sets === null || item.sets === undefined ? "1" : String(item.sets),
    reps: item.reps === null || item.reps === undefined ? "" : String(item.reps),
    durationSeconds:
      item.duration_seconds === null || item.duration_seconds === undefined
        ? ""
        : String(item.duration_seconds),
    restSeconds:
      item.rest_seconds === null || item.rest_seconds === undefined
        ? "0"
        : String(item.rest_seconds),
    targetWeight:
      item.target_weight === null || item.target_weight === undefined
        ? ""
        : String(item.target_weight),
    notes: item.notes ?? "",
  };
}

function draftsFor(workout: ExerciseWorkoutWire): Record<string, ItemDraft> {
  const out: Record<string, ItemDraft> = {};
  for (const item of workout.items ?? []) {
    out[item.id] = draftFor(item);
  }
  return out;
}

function parseOptionalInt(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { value: null, invalid: true };
  return { value, invalid: false };
}

function parseOptionalWeight(raw: string): { value: string | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed) || Number(trimmed) > 10000) {
    return { value: null, invalid: true };
  }
  return { value: trimmed, invalid: false };
}

function validateMetrics(fields: {
  sets: string;
  reps: string;
  durationSeconds: string;
  restSeconds: string;
  targetWeight: string;
  notes: string;
}): string | null {
  const sets = parseOptionalInt(fields.sets);
  if (sets.invalid || sets.value === null || sets.value < 1 || sets.value > 50) {
    return t("exercise.routineManage.validation.setsInvalid");
  }
  const reps = parseOptionalInt(fields.reps);
  if (reps.invalid || (reps.value !== null && (reps.value < 1 || reps.value > 1000))) {
    return t("exercise.routineManage.validation.repsInvalid");
  }
  const duration = parseOptionalInt(fields.durationSeconds);
  if (
    duration.invalid ||
    (duration.value !== null && (duration.value < 1 || duration.value > 36000))
  ) {
    return t("exercise.routineManage.validation.durationInvalid");
  }
  if (reps.value === null && duration.value === null) {
    return t("exercise.routineManage.validation.metricRequired");
  }
  const rest = parseOptionalInt(fields.restSeconds);
  if (rest.invalid || (rest.value !== null && (rest.value < 0 || rest.value > 3600))) {
    return t("exercise.routineManage.validation.restInvalid");
  }
  if (parseOptionalWeight(fields.targetWeight).invalid) {
    return t("exercise.routineManage.validation.weightInvalid");
  }
  if (fields.notes.trim().length > 2000) {
    return t("exercise.routineManage.validation.notesTooLong");
  }
  return null;
}

export default function RoutineEditModal({
  workout,
  onClose,
  onUpdated,
}: {
  workout: ExerciseWorkoutWire;
  onClose: () => void;
  onUpdated: (workout: ExerciseWorkoutWire) => void | Promise<void>;
}) {
  const uid = useId().replace(/:/g, "");
  const [current, setCurrent] = useState<ExerciseWorkoutWire>(workout);
  const [itemDrafts, setItemDrafts] = useState<Record<string, ItemDraft>>(() =>
    draftsFor(workout),
  );

  const initialEquipment = toStringList(workout.equipment);
  const knownEquipment = new Set<string>(EQUIPMENT_TOKENS);
  const extraTokens = initialEquipment.filter((token) => !knownEquipment.has(token));
  const equipmentOptions: string[] = [...EQUIPMENT_TOKENS, ...extraTokens];

  const [title, setTitle] = useState(workout.title);
  const [focus, setFocus] = useState(workout.focus ?? "");
  const [date, setDate] = useState((workout.date ?? "").slice(0, 10));
  const [plannedMinutes, setPlannedMinutes] = useState(
    workout.planned_minutes === null || workout.planned_minutes === undefined
      ? ""
      : String(workout.planned_minutes),
  );
  const [estimatedMinutes, setEstimatedMinutes] = useState(
    workout.estimated_minutes === null || workout.estimated_minutes === undefined
      ? ""
      : String(workout.estimated_minutes),
  );
  const [selectedEquipment, setSelectedEquipment] = useState<string[]>(() =>
    Array.from(new Set(initialEquipment)),
  );
  const [coachNotes, setCoachNotes] = useState(workout.coach_notes ?? "");
  const [userNotes, setUserNotes] = useState(workout.user_notes ?? "");

  const [addExerciseId, setAddExerciseId] = useState("");
  const [addCustomName, setAddCustomName] = useState("");
  const [addPhase, setAddPhase] = useState<ExercisePhase>("main");
  const [addSets, setAddSets] = useState("3");
  const [addReps, setAddReps] = useState("10");
  const [addDuration, setAddDuration] = useState("");
  const [addRest, setAddRest] = useState("60");
  const [addWeight, setAddWeight] = useState("");
  const [addNotes, setAddNotes] = useState("");

  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const catalogQuery = useExerciseCatalog({
    limit: EXERCISE_CATALOG_LIMIT,
    include_inactive: false,
  });
  const catalog = Array.isArray(catalogQuery.data) ? catalogQuery.data : [];

  const items = sortWorkoutItems(current.items);

  function clearFeedback(): void {
    setError(null);
    setSuccess(null);
  }

  function applyWorkout(next: ExerciseWorkoutWire): void {
    setCurrent(next);
    setItemDrafts(draftsFor(next));
  }

  function toggleEquipment(token: string): void {
    setSelectedEquipment((entries) =>
      entries.includes(token)
        ? entries.filter((entry) => entry !== token)
        : [...entries, token],
    );
  }

  function updateDraft(itemId: string, patch: Partial<ItemDraft>): void {
    setItemDrafts((entries) => ({
      ...entries,
      [itemId]: { ...entries[itemId], ...patch },
    }));
  }

  function validateMetadata(): string | null {
    if (!title.trim()) return t("exercise.routineManage.validation.titleRequired");
    if (!isYmd(date.trim())) return t("exercise.routineManage.validation.dateInvalid");
    for (const raw of [plannedMinutes, estimatedMinutes]) {
      const parsed = parseOptionalInt(raw);
      if (
        parsed.invalid ||
        (parsed.value !== null && (parsed.value < 1 || parsed.value > 600))
      ) {
        return t("exercise.routineManage.validation.minutesInvalid");
      }
    }
    if (coachNotes.trim().length > 4000 || userNotes.trim().length > 4000) {
      return t("exercise.routineManage.validation.notesTooLong");
    }
    return null;
  }

  async function handleSaveMetadata(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    clearFeedback();
    const failure = validateMetadata();
    if (failure) {
      setError(failure);
      return;
    }
    const body: PatchWorkoutBody = {
      date: date.trim(),
      title: title.trim(),
      focus: focus.trim() ? focus.trim() : null,
      planned_minutes: parseOptionalInt(plannedMinutes).value,
      estimated_minutes: parseOptionalInt(estimatedMinutes).value,
      equipment: equipmentOptions.filter((token) => selectedEquipment.includes(token)),
      coach_notes: coachNotes.trim() ? coachNotes.trim() : null,
      user_notes: userNotes.trim() ? userNotes.trim() : null,
    };
    setPending("metadata");
    try {
      const updated = await patchExerciseWorkout(current.id, body);
      setCurrent(updated);
      await onUpdated(updated);
      const warnings = Array.isArray(updated.warnings) ? updated.warnings : [];
      setSuccess(
        warnings.length > 0
          ? `${t("exercise.routineManage.metadataSaved")} ${warnings.join(" ")}`
          : t("exercise.routineManage.metadataSaved"),
      );
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.metadataFailed")));
    } finally {
      setPending(null);
    }
  }

  async function reloadWorkout(): Promise<void> {
    const fresh = await getExerciseWorkout(current.id);
    applyWorkout(fresh);
    await onUpdated(fresh);
  }

  async function handleSaveItem(item: ExerciseWorkoutItemWire): Promise<void> {
    if (pending) return;
    const draft = itemDrafts[item.id] ?? draftFor(item);
    clearFeedback();
    const failure = validateMetrics(draft);
    if (failure) {
      setError(failure);
      return;
    }
    const body: PatchWorkoutItemBody = {
      phase: draft.phase,
      sets: parseOptionalInt(draft.sets).value ?? 1,
      reps: parseOptionalInt(draft.reps).value,
      duration_seconds: parseOptionalInt(draft.durationSeconds).value,
      rest_seconds: parseOptionalInt(draft.restSeconds).value ?? 0,
      target_weight: parseOptionalWeight(draft.targetWeight).value,
      notes: draft.notes.trim() ? draft.notes.trim() : null,
    };
    setPending(`item:${item.id}`);
    try {
      await patchExerciseWorkoutItem(current.id, item.id, body);
      await reloadWorkout();
      setSuccess(t("exercise.routineManage.itemSaved"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.itemSaveFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleRemoveItem(item: ExerciseWorkoutItemWire): Promise<void> {
    if (pending) return;
    clearFeedback();
    setPending(`remove:${item.id}`);
    try {
      await deleteExerciseWorkoutItem(current.id, item.id);
      await reloadWorkout();
      setSuccess(t("exercise.routineManage.itemRemoved"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.itemRemoveFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleMove(index: number, direction: -1 | 1): Promise<void> {
    if (pending) return;
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    clearFeedback();
    const ordered = items.map((item) => item.id);
    const [moved] = ordered.splice(index, 1);
    ordered.splice(target, 0, moved);
    setPending(`reorder:${items[index]?.id ?? "item"}`);
    try {
      const updated = await reorderExerciseWorkoutItems(current.id, ordered);
      applyWorkout(updated);
      await onUpdated(updated);
      setSuccess(t("exercise.routineManage.reorderSuccess"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.reorderFailed")));
    } finally {
      setPending(null);
    }
  }

  async function handleAddItem(): Promise<void> {
    if (pending) return;
    clearFeedback();
    const customName = addCustomName.trim();
    const exerciseId = addExerciseId.trim();
    if (!customName && !exerciseId) {
      setError(t("exercise.routineManage.validation.identityRequired"));
      return;
    }
    const failure = validateMetrics({
      sets: addSets,
      reps: addReps,
      durationSeconds: addDuration,
      restSeconds: addRest,
      targetWeight: addWeight,
      notes: addNotes,
    });
    if (failure) {
      setError(failure);
      return;
    }
    const item: CreateWorkoutItemBody = {
      phase: addPhase,
      sets: parseOptionalInt(addSets).value ?? 1,
      rest_seconds: parseOptionalInt(addRest).value ?? 0,
    };
    if (customName) item.custom_name = customName;
    else item.exercise_id = exerciseId;
    const reps = parseOptionalInt(addReps).value;
    const duration = parseOptionalInt(addDuration).value;
    const weight = parseOptionalWeight(addWeight).value;
    if (reps !== null) item.reps = reps;
    if (duration !== null) item.duration_seconds = duration;
    if (weight !== null) item.target_weight = weight;
    if (addNotes.trim()) item.notes = addNotes.trim();

    setPending("add");
    try {
      await addExerciseWorkoutItem(current.id, item);
      await reloadWorkout();
      setAddExerciseId("");
      setAddCustomName("");
      setAddReps("10");
      setAddDuration("");
      setAddWeight("");
      setAddNotes("");
      setSuccess(t("exercise.routineManage.addSuccess"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.routineManage.addFailed")));
    } finally {
      setPending(null);
    }
  }

  return (
    <ExerciseModal
      title={t("exercise.routineManage.editorTitle")}
      subtitle={t("exercise.routineManage.editorSubtitle")}
      onClose={onClose}
      panelClassName="max-w-3xl"
    >
      <div className="flex flex-col gap-5">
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

        <form noValidate className="flex flex-col gap-4" onSubmit={(event) => void handleSaveMetadata(event)}>
          <section aria-labelledby={`${uid}-metadata-title`}>
            <h3
              id={`${uid}-metadata-title`}
              className="font-display text-base font-semibold text-instrument"
            >
              {t("exercise.routineManage.metadataTitle")}
            </h3>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-title`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.titleLabel")}
                </label>
                <input
                  id={`${uid}-title`}
                  type="text"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-date`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.dateLabel")}
                </label>
                <input
                  id={`${uid}-date`}
                  type="date"
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-focus`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.focusLabel")}
                </label>
                <input
                  id={`${uid}-focus`}
                  type="text"
                  value={focus}
                  onChange={(event) => setFocus(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${uid}-planned`} className={LABEL_CLASS}>
                    {t("exercise.routineManage.plannedMinutesLabel")}
                  </label>
                  <input
                    id={`${uid}-planned`}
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
                  <label htmlFor={`${uid}-estimated`} className={LABEL_CLASS}>
                    {t("exercise.routineManage.estimatedMinutesLabel")}
                  </label>
                  <input
                    id={`${uid}-estimated`}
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

            <fieldset className="mt-3 min-w-0 border-0 p-0">
              <legend className={LABEL_CLASS}>
                {t("exercise.routineManage.equipmentLabel")}
              </legend>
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

            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-coach-notes`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.coachNotesLabel")}
                </label>
                <textarea
                  id={`${uid}-coach-notes`}
                  rows={3}
                  value={coachNotes}
                  onChange={(event) => setCoachNotes(event.target.value)}
                  className={`${FIELD_CLASS} py-2`}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-user-notes`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.userNotesLabel")}
                </label>
                <textarea
                  id={`${uid}-user-notes`}
                  rows={3}
                  value={userNotes}
                  onChange={(event) => setUserNotes(event.target.value)}
                  className={`${FIELD_CLASS} py-2`}
                />
              </div>
            </div>
          </section>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={pending !== null}
              aria-busy={pending === "metadata"}
              className={`${deck.signalAction} min-h-11`}
            >
              {pending === "metadata"
                ? t("exercise.routineManage.metadataSaving")
                : t("exercise.routineManage.metadataSave")}
            </button>
          </div>
        </form>

        <section aria-labelledby={`${uid}-items-title`} className="border-t border-hair pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id={`${uid}-items-title`}
              className="font-display text-base font-semibold text-instrument"
            >
              {t("exercise.routineManage.editorItemsTitle")}
            </h3>
            <span className={`${deck.countPill} shrink-0`}>{items.length}</span>
          </div>

          {items.length === 0 ? (
            <p className="mt-2 text-xs leading-4 text-muted">
              {t("exercise.routineManage.itemsEmpty")}
            </p>
          ) : (
            <ul className="mt-3 flex flex-col gap-3">
              {items.map((item, index) => {
                const draft = itemDrafts[item.id] ?? draftFor(item);
                const { display } = exerciseDisplayName(
                  item,
                  t("exercise.exerciseFallback", { n: index + 1 }),
                );
                const itemPending = pending === `item:${item.id}`;
                const removePending = pending === `remove:${item.id}`;
                const movePending = pending === `reorder:${item.id}`;
                return (
                  <li
                    key={item.id}
                    aria-label={t("exercise.routineManage.itemTitle", { n: index + 1 })}
                    className="rounded-lg border border-hair bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="break-words text-sm font-semibold text-instrument">
                          {display}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void handleMove(index, -1)}
                          disabled={pending !== null || index === 0}
                          aria-label={t("exercise.routineManage.itemUpLabel", { name: display })}
                          className={`${deck.ghostButton} min-h-11 justify-center disabled:cursor-not-allowed disabled:opacity-50`}
                        >
                          {t("exercise.routineManage.itemUp")}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleMove(index, 1)}
                          disabled={pending !== null || index === items.length - 1}
                          aria-label={t("exercise.routineManage.itemDownLabel", { name: display })}
                          className={`${deck.ghostButton} min-h-11 justify-center disabled:cursor-not-allowed disabled:opacity-50`}
                        >
                          {t("exercise.routineManage.itemDown")}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRemoveItem(item)}
                          disabled={pending !== null}
                          aria-busy={removePending}
                          aria-label={t("exercise.routineManage.itemRemoveLabel", { name: display })}
                          className={`${deck.dangerAction} min-h-11`}
                        >
                          {t("exercise.routineManage.itemRemove")}
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-phase`} className={LABEL_CLASS}>
                          {t("exercise.routine.phaseLabel")}
                        </label>
                        <select
                          id={`item-${item.id}-phase`}
                          value={draft.phase}
                          onChange={(event) =>
                            updateDraft(item.id, {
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
                        <label htmlFor={`item-${item.id}-sets`} className={LABEL_CLASS}>
                          {t("exercise.routine.setsLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-sets`}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={50}
                          step={1}
                          value={draft.sets}
                          onChange={(event) =>
                            updateDraft(item.id, { sets: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-reps`} className={LABEL_CLASS}>
                          {t("exercise.routine.repsLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-reps`}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={1000}
                          step={1}
                          value={draft.reps}
                          onChange={(event) =>
                            updateDraft(item.id, { reps: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-duration`} className={LABEL_CLASS}>
                          {t("exercise.routine.durationLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-duration`}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={36000}
                          step={1}
                          value={draft.durationSeconds}
                          onChange={(event) =>
                            updateDraft(item.id, { durationSeconds: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-rest`} className={LABEL_CLASS}>
                          {t("exercise.routine.restLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-rest`}
                          type="number"
                          inputMode="numeric"
                          min={0}
                          max={3600}
                          step={1}
                          value={draft.restSeconds}
                          onChange={(event) =>
                            updateDraft(item.id, { restSeconds: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-weight`} className={LABEL_CLASS}>
                          {t("exercise.routine.targetWeightLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-weight`}
                          type="text"
                          inputMode="decimal"
                          value={draft.targetWeight}
                          onChange={(event) =>
                            updateDraft(item.id, { targetWeight: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                      <div className="col-span-2 flex flex-col gap-1">
                        <label htmlFor={`item-${item.id}-notes`} className={LABEL_CLASS}>
                          {t("exercise.routine.notesLabel")}
                        </label>
                        <input
                          id={`item-${item.id}-notes`}
                          type="text"
                          value={draft.notes}
                          onChange={(event) =>
                            updateDraft(item.id, { notes: event.target.value })
                          }
                          className={FIELD_CLASS}
                        />
                      </div>
                    </div>
                    <div className="mt-3 flex justify-end">
                      <button
                        type="button"
                        onClick={() => void handleSaveItem(item)}
                        disabled={pending !== null}
                        aria-busy={itemPending || movePending}
                        className={`${deck.signalAction} min-h-11`}
                      >
                        {itemPending
                          ? t("exercise.routineManage.itemSaving")
                          : t("exercise.routineManage.itemSave")}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="mt-4 rounded-lg border border-hair bg-panel/60 p-3">
            <h4 className="font-display text-sm font-semibold text-instrument">
              {t("exercise.routineManage.addTitle")}
            </h4>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-add-exercise`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.addExerciseLabel")}
                </label>
                <select
                  id={`${uid}-add-exercise`}
                  value={addExerciseId}
                  onChange={(event) => setAddExerciseId(event.target.value)}
                  disabled={catalog.length === 0}
                  className={FIELD_CLASS}
                >
                  <option value="">{t("exercise.routineManage.addExercisePlaceholder")}</option>
                  {catalog.map((exercise) => (
                    <option key={exercise.id} value={exercise.id}>
                      {catalogDisplayName(exercise).display}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-add-custom-name`} className={LABEL_CLASS}>
                  {t("exercise.routineManage.addCustomNameLabel")}
                </label>
                <input
                  id={`${uid}-add-custom-name`}
                  type="text"
                  value={addCustomName}
                  onChange={(event) => setAddCustomName(event.target.value)}
                  placeholder={t("exercise.routineManage.addCustomNamePlaceholder")}
                  className={FIELD_CLASS}
                />
              </div>
            </div>
            {catalog.length === 0 ? (
              <p className="mt-2 text-xs leading-4 text-muted">
                {t("exercise.routineManage.catalogEmpty")}
              </p>
            ) : null}
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-add-phase`} className={LABEL_CLASS}>
                  {t("exercise.routine.phaseLabel")}
                </label>
                <select
                  id={`${uid}-add-phase`}
                  value={addPhase}
                  onChange={(event) => setAddPhase(event.target.value as ExercisePhase)}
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
                <label htmlFor={`${uid}-add-sets`} className={LABEL_CLASS}>
                  {t("exercise.routine.setsLabel")}
                </label>
                <input
                  id={`${uid}-add-sets`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={50}
                  step={1}
                  value={addSets}
                  onChange={(event) => setAddSets(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-add-reps`} className={LABEL_CLASS}>
                  {t("exercise.routine.repsLabel")}
                </label>
                <input
                  id={`${uid}-add-reps`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1000}
                  step={1}
                  value={addReps}
                  onChange={(event) => setAddReps(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-add-duration`} className={LABEL_CLASS}>
                  {t("exercise.routine.durationLabel")}
                </label>
                <input
                  id={`${uid}-add-duration`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={36000}
                  step={1}
                  value={addDuration}
                  onChange={(event) => setAddDuration(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-add-rest`} className={LABEL_CLASS}>
                  {t("exercise.routine.restLabel")}
                </label>
                <input
                  id={`${uid}-add-rest`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={3600}
                  step={1}
                  value={addRest}
                  onChange={(event) => setAddRest(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={`${uid}-add-weight`} className={LABEL_CLASS}>
                  {t("exercise.routine.targetWeightLabel")}
                </label>
                <input
                  id={`${uid}-add-weight`}
                  type="text"
                  inputMode="decimal"
                  value={addWeight}
                  onChange={(event) => setAddWeight(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
              <div className="col-span-2 flex flex-col gap-1">
                <label htmlFor={`${uid}-add-notes`} className={LABEL_CLASS}>
                  {t("exercise.routine.notesLabel")}
                </label>
                <input
                  id={`${uid}-add-notes`}
                  type="text"
                  value={addNotes}
                  onChange={(event) => setAddNotes(event.target.value)}
                  className={FIELD_CLASS}
                />
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void handleAddItem()}
                disabled={pending !== null}
                aria-busy={pending === "add"}
                className={`${deck.ghostButton} min-h-11 justify-center`}
              >
                {pending === "add"
                  ? t("exercise.routineManage.addSubmitting")
                  : t("exercise.routineManage.addSubmit")}
              </button>
            </div>
          </div>
        </section>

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
