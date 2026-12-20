/**
 * Shared token lists and Spanish labels for the Exercise module.
 *
 * Dataset tokens are English (free-exercise-db / backend); every user-facing
 * label goes through the typed i18n dictionary so no copy is hardcoded in the
 * Semana, Perfil or Biblioteca surfaces.
 */

import { t, type EsKey } from "@/lib/i18n";

export const EQUIPMENT_TOKENS = [
  "bands",
  "barbell",
  "cable",
  "dumbbell",
  "e-z curl bar",
  "exercise ball",
  "foam roll",
  "kettlebells",
  "machine",
  "medicine ball",
  "other",
] as const;

export const MUSCLE_TOKENS = [
  "abdominals",
  "abductors",
  "adductors",
  "biceps",
  "calves",
  "chest",
  "forearms",
  "glutes",
  "hamstrings",
  "lats",
  "lower back",
  "middle back",
  "neck",
  "quadriceps",
  "shoulders",
  "traps",
  "triceps",
] as const;

export const LEVEL_TOKENS = ["beginner", "intermediate", "expert"] as const;

export const FORCE_TOKENS = ["push", "pull", "static"] as const;

export const MECHANIC_TOKENS = ["compound", "isolation"] as const;

export const CATEGORY_TOKENS = [
  "cardio",
  "olympic weightlifting",
  "plyometrics",
  "powerlifting",
  "strength",
  "stretching",
  "strongman",
] as const;

const EQUIPMENT_KEYS: Record<string, EsKey> = {
  bands: "exercise.options.equipment.bands",
  barbell: "exercise.options.equipment.barbell",
  cable: "exercise.options.equipment.cable",
  dumbbell: "exercise.options.equipment.dumbbell",
  "e-z curl bar": "exercise.options.equipment.ezCurlBar",
  "exercise ball": "exercise.options.equipment.exerciseBall",
  "foam roll": "exercise.options.equipment.foamRoll",
  kettlebells: "exercise.options.equipment.kettlebells",
  machine: "exercise.options.equipment.machine",
  "medicine ball": "exercise.options.equipment.medicineBall",
  other: "exercise.options.equipment.other",
  "body only": "exercise.options.equipment.bodyOnly",
  "no equipment": "exercise.options.equipment.bodyOnly",
};

const MUSCLE_KEYS: Record<string, EsKey> = {
  abdominals: "exercise.options.muscle.abdominals",
  abductors: "exercise.options.muscle.abductors",
  adductors: "exercise.options.muscle.adductors",
  biceps: "exercise.options.muscle.biceps",
  calves: "exercise.options.muscle.calves",
  chest: "exercise.options.muscle.chest",
  forearms: "exercise.options.muscle.forearms",
  glutes: "exercise.options.muscle.glutes",
  hamstrings: "exercise.options.muscle.hamstrings",
  lats: "exercise.options.muscle.lats",
  "lower back": "exercise.options.muscle.lowerBack",
  "middle back": "exercise.options.muscle.middleBack",
  neck: "exercise.options.muscle.neck",
  quadriceps: "exercise.options.muscle.quadriceps",
  shoulders: "exercise.options.muscle.shoulders",
  traps: "exercise.options.muscle.traps",
  triceps: "exercise.options.muscle.triceps",
};

const LEVEL_KEYS: Record<string, EsKey> = {
  beginner: "exercise.options.level.beginner",
  intermediate: "exercise.options.level.intermediate",
  expert: "exercise.options.level.expert",
};

const CATEGORY_KEYS: Record<string, EsKey> = {
  cardio: "exercise.options.category.cardio",
  "olympic weightlifting": "exercise.options.category.olympicWeightlifting",
  plyometrics: "exercise.options.category.plyometrics",
  powerlifting: "exercise.options.category.powerlifting",
  strength: "exercise.options.category.strength",
  stretching: "exercise.options.category.stretching",
  strongman: "exercise.options.category.strongman",
};

const FORCE_KEYS: Record<string, EsKey> = {
  push: "exercise.options.force.push",
  pull: "exercise.options.force.pull",
  static: "exercise.options.force.static",
};

const MECHANIC_KEYS: Record<string, EsKey> = {
  compound: "exercise.options.mechanic.compound",
  isolation: "exercise.options.mechanic.isolation",
};

const STATUS_KEYS: Record<string, EsKey> = {
  planned: "exercise.workoutStatus.planned",
  in_progress: "exercise.workoutStatus.in_progress",
  done: "exercise.workoutStatus.done",
  skipped: "exercise.workoutStatus.skipped",
};

function normalized(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function labelFor(
  raw: string | null | undefined,
  keys: Record<string, EsKey>,
): string {
  const token = normalized(raw);
  if (!token) return "";
  const key = keys[token];
  return key ? t(key) : (raw ?? "").trim();
}

export function equipmentLabel(raw: string): string {
  return labelFor(raw, EQUIPMENT_KEYS);
}

export function muscleLabel(raw: string): string {
  return labelFor(raw, MUSCLE_KEYS);
}

export function levelLabel(raw: string | null | undefined): string {
  return labelFor(raw, LEVEL_KEYS);
}

export function categoryLabel(raw: string | null | undefined): string {
  return labelFor(raw, CATEGORY_KEYS);
}

export function forceLabel(raw: string | null | undefined): string {
  return labelFor(raw, FORCE_KEYS);
}

export function mechanicLabel(raw: string | null | undefined): string {
  return labelFor(raw, MECHANIC_KEYS);
}

export function workoutStatusLabel(raw: string | null | undefined): string {
  const token = normalized(raw) || "planned";
  return labelFor(token, STATUS_KEYS);
}

/** Spanish name when the catalog has `name_es`, else the English `name`.
 * Returns the English secondary line only when the Spanish name replaced it. */
export function catalogDisplayName(exercise: {
  name: string;
  name_es?: string | null;
}): { display: string; english: string | null } {
  const es = exercise.name_es?.trim() ?? "";
  const en = exercise.name?.trim() ?? "";
  const display = es || en;
  const differs =
    Boolean(es) &&
    Boolean(en) &&
    es.toLocaleLowerCase("es") !== en.toLocaleLowerCase("es");
  return { display, english: differs ? en : null };
}
