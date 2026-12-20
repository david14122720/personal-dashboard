"use client";

import { useState } from "react";
import { useSWRConfig } from "swr";
import DeckCard from "@/components/dashboard/DeckCard";
import { SectionError } from "@/components/dashboard/SectionStates";
import { deck } from "@/components/ui/deckStyles";
import { serverMessage } from "@/lib/api/client";
import {
  isExerciseKey,
  updateExerciseProfile,
  useExerciseBody,
  useExerciseProfile,
  type BodySummary,
  type ExerciseActivityLevel,
  type ExerciseProfileWire,
  type ExerciseSexForFormula,
  type UpdateProfileBody,
} from "@/lib/api/exercise";
import {
  isValidBirthDate,
  parseOptionalDecimalInRange,
  parseOptionalIntegerInRange,
} from "@/lib/exercise/body";
import { isYmd, todayInBogota, toStringList } from "@/lib/exercise/exercise";
import {
  EQUIPMENT_TOKENS,
  LEVEL_TOKENS,
  equipmentLabel,
  levelLabel,
} from "@/lib/exercise/options";
import { t } from "@/lib/i18n";
import ExerciseCredits from "./ExerciseCredits";
import ExerciseSubNav from "./ExerciseSubNav";
import WeightLogModal from "./WeightLogModal";

const LABEL_CLASS = "text-xs font-semibold text-instrument-dim";
const FIELD_CLASS = `${deck.fieldInput} text-sm`;

function ProfileSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("exercise.profile.loading")}
      aria-busy="true"
      className="space-y-4"
    >
      <div className="h-5 w-44 animate-pulse rounded bg-hair motion-reduce:animate-none" />
      <div className="h-72 animate-pulse rounded-xl border border-hair bg-card motion-reduce:animate-none" />
    </div>
  );
}

function parseOptionalInt(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  if (!/^-?\d+$/.test(trimmed)) return { value: null, invalid: true };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { value: null, invalid: true };
  return { value, invalid: false };
}

function ProfileForm({
  initialProfile,
  bodySummary,
}: {
  initialProfile: ExerciseProfileWire | null;
  bodySummary: BodySummary | null;
}) {
  const { mutate } = useSWRConfig();
  const initialEquipment = toStringList(initialProfile?.equipment);
  const knownSet = new Set<string>(EQUIPMENT_TOKENS);
  const initialLevelRaw = (initialProfile?.level ?? "").trim().toLowerCase();
  const initialLevel = (LEVEL_TOKENS as readonly string[]).includes(initialLevelRaw)
    ? initialLevelRaw
    : "";
  const initialGoals =
    typeof initialProfile?.goals === "string"
      ? initialProfile.goals
      : toStringList(initialProfile?.goals).join(", ");
  const initialSexRaw = (initialProfile?.sex_for_formula ?? "").trim().toLowerCase();
  const initialSex: ExerciseSexForFormula | "" =
    initialSexRaw === "male" || initialSexRaw === "female" ? initialSexRaw : "";
  const initialActivityRaw = (initialProfile?.activity_level ?? "").trim().toLowerCase();
  const initialActivity: ExerciseActivityLevel | "" = [
    "sedentary",
    "light",
    "moderate",
    "high",
    "very_high",
  ].includes(initialActivityRaw)
    ? (initialActivityRaw as ExerciseActivityLevel)
    : "";

  const [selectedEquipment, setSelectedEquipment] = useState<string[]>(() => [
    ...EQUIPMENT_TOKENS.filter((token) => initialEquipment.includes(token)),
    ...initialEquipment.filter((token) => !knownSet.has(token)),
  ]);
  const [level, setLevel] = useState(initialLevel);
  const [goals, setGoals] = useState(initialGoals);
  const [limitations, setLimitations] = useState(initialProfile?.limitations?.trim() ?? "");
  const [daysPerWeek, setDaysPerWeek] = useState(
    initialProfile?.days_per_week != null ? String(initialProfile.days_per_week) : "",
  );
  const [defaultMinutes, setDefaultMinutes] = useState(
    initialProfile?.default_minutes != null ? String(initialProfile.default_minutes) : "",
  );
  const [notes, setNotes] = useState(initialProfile?.notes?.trim() ?? "");
  const [heightCm, setHeightCm] = useState(
    initialProfile?.height_cm != null ? String(initialProfile.height_cm) : "",
  );
  const [birthDate, setBirthDate] = useState(
    initialProfile?.birth_date ? initialProfile.birth_date.slice(0, 10) : "",
  );
  const [sexForFormula, setSexForFormula] = useState<ExerciseSexForFormula | "">(initialSex);
  const [activityLevel, setActivityLevel] = useState<ExerciseActivityLevel | "">(
    initialActivity,
  );
  const [targetWeightKg, setTargetWeightKg] = useState(
    initialProfile?.target_weight_kg != null ? String(initialProfile.target_weight_kg) : "",
  );
  const [bmrOverrideKcal, setBmrOverrideKcal] = useState(
    initialProfile?.bmr_override_kcal != null
      ? String(initialProfile.bmr_override_kcal)
      : "",
  );
  const [weightModalOpen, setWeightModalOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const extraTokens = selectedEquipment.filter((token) => !knownSet.has(token));
  const equipmentOptions: string[] = [...EQUIPMENT_TOKENS, ...extraTokens];
  const heightPreview = parseOptionalDecimalInRange(heightCm, 50, 250);
  const bmrPreview = parseOptionalIntegerInRange(bmrOverrideKcal, 500, 10000);
  const complete =
    !heightPreview.invalid &&
    heightPreview.value !== null &&
    isValidBirthDate(birthDate, todayInBogota()) &&
    bodySummary?.current_weight != null &&
    (sexForFormula !== "" || (!bmrPreview.invalid && bmrPreview.value !== null));

  function toggleEquipment(token: string): void {
    setSelectedEquipment((current) =>
      current.includes(token)
        ? current.filter((entry) => entry !== token)
        : [...current, token],
    );
  }

  async function handleSubmit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setError(null);
    setSuccess(null);

    const days = parseOptionalInt(daysPerWeek);
    if (days.invalid || (days.value !== null && (days.value < 1 || days.value > 7))) {
      setError(t("exercise.profile.invalidDays"));
      return;
    }
    const minutes = parseOptionalInt(defaultMinutes);
    if (minutes.invalid || (minutes.value !== null && (minutes.value < 1 || minutes.value > 600))) {
      setError(t("exercise.profile.invalidMinutes"));
      return;
    }
    const height = parseOptionalDecimalInRange(heightCm, 50, 250);
    if (height.invalid) {
      setError(t("exercise.profile.invalidHeight"));
      return;
    }
    const birthTrimmed = birthDate.trim();
    if (birthTrimmed) {
      if (!isYmd(birthTrimmed) || birthTrimmed < "1900-01-01") {
        setError(t("exercise.profile.invalidBirthDate"));
        return;
      }
      if (birthTrimmed > todayInBogota()) {
        setError(t("exercise.profile.invalidBirthDateFuture"));
        return;
      }
    }
    const targetWeight = parseOptionalDecimalInRange(targetWeightKg, 20, 500);
    if (targetWeight.invalid) {
      setError(t("exercise.profile.invalidTargetWeight"));
      return;
    }
    const bmrOverride = parseOptionalIntegerInRange(bmrOverrideKcal, 500, 10000);
    if (bmrOverride.invalid) {
      setError(t("exercise.profile.invalidBmrOverride"));
      return;
    }

    const orderedEquipment = equipmentOptions.filter((token) =>
      selectedEquipment.includes(token),
    );
    const body: UpdateProfileBody = {
      equipment: orderedEquipment,
      level: level ? level : null,
      goals: goals.trim() ? goals.trim() : null,
      limitations: limitations.trim() ? limitations.trim() : null,
      days_per_week: days.value,
      default_minutes: minutes.value,
      notes: notes.trim() ? notes.trim() : null,
      height_cm: height.value,
      birth_date: birthTrimmed || null,
      sex_for_formula: sexForFormula || null,
      activity_level: activityLevel || null,
      target_weight_kg: targetWeight.value,
      bmr_override_kcal: bmrOverride.value,
    };

    setPending(true);
    try {
      await updateExerciseProfile(body);
      await mutate(isExerciseKey);
      setSuccess(t("exercise.profile.saved"));
    } catch (err) {
      setError(serverMessage(err, t("exercise.profile.saveFailed")));
    } finally {
      setPending(false);
    }
  }

  return (
    <DeckCard
      title={t("exercise.profile.formTitle")}
      hint={t("exercise.profile.formHint")}
    >
      <div
        className={`mb-4 rounded-lg border px-3 py-2.5 text-xs leading-4 ${
          complete
            ? "border-flow/40 bg-flow/10 text-flow-soft"
            : "border-warn/40 bg-warn/[0.08] text-warn-soft"
        }`}
      >
        {complete
          ? t("exercise.profile.completeHint")
          : t("exercise.profile.incompleteHint")}
      </div>

      {error ? (
        <p role="alert" className={`${deck.alertBanner} mb-4`}>
          {error}
        </p>
      ) : null}
      {success ? (
        <p role="status" className={`${deck.successBanner} mb-4`}>
          {success}
        </p>
      ) : null}

      <form noValidate className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)}>
        <fieldset className="min-w-0 border-0 p-0">
          <legend className={LABEL_CLASS}>{t("exercise.profile.equipmentTitle")}</legend>
          <p className="mt-1 text-xs leading-4 text-muted">
            {t("exercise.profile.equipmentHint")}
          </p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {equipmentOptions.map((token) => {
              const selected = selectedEquipment.includes(token);
              return (
                <button
                  key={token}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleEquipment(token)}
                  className={`inline-flex min-h-11 items-center justify-center rounded-full border px-3.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                    selected
                      ? "border-signal/50 bg-signal/15 text-signal-soft shadow-[0_0_10px_rgba(56,189,248,0.25)]"
                      : "border-hair bg-card text-instrument-dim hover:border-hair-strong hover:text-instrument"
                  }`}
                >
                  {equipmentLabel(token)}
                </button>
              );
            })}
          </div>
        </fieldset>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="exercise-profile-level" className={LABEL_CLASS}>
              {t("exercise.profile.levelLabel")}
            </label>
            <select
              id="exercise-profile-level"
              value={level}
              onChange={(event) => setLevel(event.target.value)}
              className={FIELD_CLASS}
            >
              <option value="">{t("exercise.profile.levelUnset")}</option>
              {LEVEL_TOKENS.map((token) => (
                <option key={token} value={token}>
                  {levelLabel(token)}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="exercise-profile-goals" className={LABEL_CLASS}>
              {t("exercise.profile.goalsLabel")}
            </label>
            <input
              id="exercise-profile-goals"
              type="text"
              value={goals}
              onChange={(event) => setGoals(event.target.value)}
              placeholder={t("exercise.profile.goalsPlaceholder")}
              className={FIELD_CLASS}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="exercise-profile-limitations" className={LABEL_CLASS}>
            {t("exercise.profile.limitationsLabel")}
          </label>
          <textarea
            id="exercise-profile-limitations"
            value={limitations}
            onChange={(event) => setLimitations(event.target.value)}
            placeholder={t("exercise.profile.limitationsPlaceholder")}
            rows={2}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="exercise-profile-days" className={LABEL_CLASS}>
              {t("exercise.profile.daysPerWeekLabel")}
            </label>
            <input
              id="exercise-profile-days"
              type="number"
              inputMode="numeric"
              min={1}
              max={7}
              step={1}
              value={daysPerWeek}
              onChange={(event) => setDaysPerWeek(event.target.value)}
              aria-describedby="exercise-profile-days-hint"
              className={FIELD_CLASS}
            />
            <p id="exercise-profile-days-hint" className="text-[11px] leading-4 text-muted">
              {t("exercise.profile.daysPerWeekHint")}
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="exercise-profile-minutes" className={LABEL_CLASS}>
              {t("exercise.profile.defaultMinutesLabel")}
            </label>
            <input
              id="exercise-profile-minutes"
              type="number"
              inputMode="numeric"
              min={1}
              max={600}
              step={1}
              value={defaultMinutes}
              onChange={(event) => setDefaultMinutes(event.target.value)}
              aria-describedby="exercise-profile-minutes-hint"
              className={FIELD_CLASS}
            />
            <p id="exercise-profile-minutes-hint" className="text-[11px] leading-4 text-muted">
              {t("exercise.profile.defaultMinutesHint")}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="exercise-profile-notes" className={LABEL_CLASS}>
            {t("exercise.profile.notesLabel")}
          </label>
          <textarea
            id="exercise-profile-notes"
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder={t("exercise.profile.notesPlaceholder")}
            rows={2}
            className={`${FIELD_CLASS} min-h-20 resize-y py-2`}
          />
        </div>

        <fieldset className="min-w-0 border-0 p-0">
          <legend className={LABEL_CLASS}>{t("exercise.profile.bodyTitle")}</legend>
          <p className="mt-1 text-xs leading-4 text-muted">
            {t("exercise.profile.bodyHint")}
          </p>
          <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-height" className={LABEL_CLASS}>
                {t("exercise.profile.heightLabel")}
              </label>
              <input
                id="exercise-profile-height"
                type="number"
                inputMode="decimal"
                min={50}
                max={250}
                step="0.01"
                value={heightCm}
                placeholder={t("exercise.profile.heightPlaceholder")}
                onChange={(event) => setHeightCm(event.target.value)}
                className={FIELD_CLASS}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-birth-date" className={LABEL_CLASS}>
                {t("exercise.profile.birthDateLabel")}
              </label>
              <input
                id="exercise-profile-birth-date"
                type="date"
                min="1900-01-01"
                value={birthDate}
                onChange={(event) => setBirthDate(event.target.value)}
                aria-describedby="exercise-profile-birth-date-hint"
                className={FIELD_CLASS}
              />
              <p
                id="exercise-profile-birth-date-hint"
                className="text-[11px] leading-4 text-muted"
              >
                {t("exercise.profile.birthDateHint")}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-sex" className={LABEL_CLASS}>
                {t("exercise.profile.sexLabel")}
              </label>
              <select
                id="exercise-profile-sex"
                value={sexForFormula}
                onChange={(event) =>
                  setSexForFormula(event.target.value as ExerciseSexForFormula | "")
                }
                aria-describedby="exercise-profile-sex-hint"
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.profile.sexUnset")}</option>
                <option value="male">{t("exercise.profile.sexMale")}</option>
                <option value="female">{t("exercise.profile.sexFemale")}</option>
              </select>
              <p id="exercise-profile-sex-hint" className="text-[11px] leading-4 text-muted">
                {t("exercise.profile.sexHint")}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-activity" className={LABEL_CLASS}>
                {t("exercise.profile.activityLabel")}
              </label>
              <select
                id="exercise-profile-activity"
                value={activityLevel}
                onChange={(event) =>
                  setActivityLevel(event.target.value as ExerciseActivityLevel | "")
                }
                aria-describedby="exercise-profile-activity-hint"
                className={FIELD_CLASS}
              >
                <option value="">{t("exercise.profile.activityUnset")}</option>
                <option value="sedentary">{t("exercise.profile.activitySedentary")}</option>
                <option value="light">{t("exercise.profile.activityLight")}</option>
                <option value="moderate">{t("exercise.profile.activityModerate")}</option>
                <option value="high">{t("exercise.profile.activityHigh")}</option>
                <option value="very_high">{t("exercise.profile.activityVeryHigh")}</option>
              </select>
              <p id="exercise-profile-activity-hint" className="text-[11px] leading-4 text-muted">
                {t("exercise.profile.activityHint")}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-target-weight" className={LABEL_CLASS}>
                {t("exercise.profile.targetWeightLabel")}
              </label>
              <input
                id="exercise-profile-target-weight"
                type="number"
                inputMode="decimal"
                min={20}
                max={500}
                step="0.01"
                value={targetWeightKg}
                placeholder={t("exercise.profile.targetWeightPlaceholder")}
                onChange={(event) => setTargetWeightKg(event.target.value)}
                aria-describedby="exercise-profile-target-weight-hint"
                className={FIELD_CLASS}
              />
              <p
                id="exercise-profile-target-weight-hint"
                className="text-[11px] leading-4 text-muted"
              >
                {t("exercise.profile.targetWeightHint")}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="exercise-profile-bmr-override" className={LABEL_CLASS}>
                {t("exercise.profile.bmrOverrideLabel")}
              </label>
              <input
                id="exercise-profile-bmr-override"
                type="number"
                inputMode="numeric"
                min={500}
                max={10000}
                step={1}
                value={bmrOverrideKcal}
                placeholder={t("exercise.profile.bmrOverridePlaceholder")}
                onChange={(event) => setBmrOverrideKcal(event.target.value)}
                aria-describedby="exercise-profile-bmr-override-hint"
                className={FIELD_CLASS}
              />
              <p
                id="exercise-profile-bmr-override-hint"
                className="text-[11px] leading-4 text-muted"
              >
                {t("exercise.profile.bmrOverrideHint")}
              </p>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setWeightModalOpen(true)}
              className={`${deck.signalAction} min-h-11`}
            >
              {t("exercise.body.registerWeight")}
            </button>
          </div>
        </fieldset>

        <div className="flex justify-end border-t border-hair pt-4">
          <button
            type="submit"
            disabled={pending}
            aria-busy={pending}
            className={`${deck.heroCta} w-full justify-center sm:w-auto`}
          >
            {pending ? t("exercise.profile.saving") : t("exercise.profile.save")}
          </button>
        </div>
      </form>
      {weightModalOpen ? (
        <WeightLogModal
          onClose={() => setWeightModalOpen(false)}
          onSaved={(message) => setSuccess(message)}
        />
      ) : null}
    </DeckCard>
  );
}

export default function ProfileScreen() {
  const { data, error, isLoading, mutate: refetch } = useExerciseProfile();
  const bodyRead = useExerciseBody("90d");
  const showLoading = isLoading && data === undefined;
  const showError = Boolean(error) && data === undefined && !showLoading;

  return (
    <div className="mx-auto w-full max-w-[1600px]">
      <ExerciseSubNav />
      <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-signal-soft">
            {t("exercise.profile.eyebrow")}
          </p>
          <h1 className="mt-1 font-display text-headline-xl-mobile font-bold tracking-[-0.02em] text-instrument sm:text-headline-xl">
            {t("exercise.profile.title")}
          </h1>
          <p className="mt-0.5 text-sm leading-5 text-muted">
            {t("exercise.profile.subtitle")}
          </p>
        </div>
      </header>

      {showLoading ? (
        <ProfileSkeleton />
      ) : showError ? (
        <div className="space-y-2">
          <SectionError
            message={t("exercise.profile.loadFailed")}
            onRetry={() => void refetch()}
          />
          <p className="text-xs text-muted">{t("exercise.profile.loadFailedHint")}</p>
        </div>
      ) : (
        <ProfileForm initialProfile={data ?? null} bodySummary={bodyRead.data ?? null} />
      )}
      <div className="mt-5">
        <ExerciseCredits />
      </div>
    </div>
  );
}
