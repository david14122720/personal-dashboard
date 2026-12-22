/**
 * Exercise module API layer (T8 / S4 / S9).
 *
 * ── Backend contract (phase 2 must match this exact shape) ──────────────────
 *
 * Base path: `/api` (same-origin cookie session, like every module).
 *
 * 1) `GET /api/exercise/context?days_back=14&days_ahead=3`
 *    200 response:
 *    {
 *      planned_workouts: ExerciseWorkoutWire[],   // includes today + upcoming
 *      unconfirmed_past: ExerciseWorkoutWire[],   // past planned days awaiting confirmation
 *      profile: ExerciseProfileWire | null,
 *      profile_complete: boolean,
 *      adherence: ExerciseAdherenceWire,
 *      hints?: string[] | null,                   // rule-based coach signals
 *      user_notes?: ExerciseUserNoteWire[] | string | null
 *    }
 *    Each workout carries `items[]` ordered by phase/position; `phase_minutes`
 *    is optional but lets the session ring show the warmup/main/cooldown split.
 *
 * 2) `POST /api/exercise/workouts/{workout_id}/complete`
 *    Body (optional): `{ rpe?: 1..10, energy?: 1..5, discomfort?: string,
 *    notes?: string }`
 *    200/201 response: `ExerciseWorkoutWire` with `status: "done"` and
 *    `completed_at`/`completed_by`. With no set logs the backend creates the
 *    session with `quick_complete: true` and counts the plan as done.
 *
 * 3) `POST /api/exercise/workouts/{workout_id}/skip`
 *    Body `{}`. Response: `ExerciseWorkoutWire` with `status: "skipped"`.
 *
 * 4) `POST /api/exercise/sessions`
 *    Body: `{ workout_id: string }` (S13: sessions always belong to a workout).
 *    Response: `ExerciseSessionWire` (must include `id` and `workout_id`).
 *
 * 5) `PUT /api/exercise/sessions/{session_id}/sets` (session_log_set)
 *    Body: `{ workout_item_id: string, set_number: number (1-based),
 *    reps?: number, duration_seconds?: number, weight?: number | string }`
 *    Response: `ExerciseSetLogWire`.
 *
 * 6) `POST /api/exercise/sessions/{session_id}/finish`
 *    Body (optional): `{ rpe?: 1..10, energy?: 1..5, discomfort?: string,
 *    notes?: string }`
 *    Response: `ExerciseSessionWire` closed (`ended_at` set) and its workout
 *    marked done.
 *
 * Errors use the standard `{ code, message }` body (`VALIDATION_ERROR` and
 * `CONFLICT` messages are Spanish and surfaced through `serverMessage`).
 *
 * Cache keys live under `exercise/...`; every mutation revalidates the whole
 * `exercise/` namespace through `isExerciseKey`.
 */

import useSWR, { useSWRConfig, type SWRConfiguration } from "swr";
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from "@/lib/api/client";

export type ExercisePhase = "warmup" | "main" | "cooldown";

export interface ExerciseWorkoutItemWire {
  id: string;
  position: number;
  phase: ExercisePhase | string;
  exercise_id?: string | null;
  exercise_name?: string | null;
  name_es?: string | null;
  custom_name?: string | null;
  equipment?: string | string[] | null;
  sets?: number | null;
  reps?: number | null;
  duration_seconds?: number | null;
  rest_seconds?: number | null;
  target_weight?: number | string | null;
  notes?: string | null;
  /** Whether the caller can see at least one media row for this item's
   * exercise (global curated or caller-owned). False for custom_name items. */
  has_media?: boolean;
}

export interface ExerciseSetLogWire {
  id?: string;
  session_id?: string;
  workout_item_id?: string | null;
  exercise_id?: string | null;
  exercise_name?: string | null;
  primary_muscles?: string[] | null;
  secondary_muscles?: string[] | null;
  phase?: ExercisePhase | string | null;
  set_number: number;
  reps?: number | null;
  duration_seconds?: number | null;
  weight?: number | string | null;
  notes?: string | null;
  completed_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ExerciseSessionWire {
  id: string;
  workout_id?: string | null;
  user_id?: string;
  started_at?: string | null;
  ended_at?: string | null;
  duration_seconds?: number | null;
  quick_complete?: boolean;
  rpe?: number | null;
  energy?: number | null;
  discomfort?: string | null;
  notes?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  workout_title?: string | null;
  workout_focus?: string | null;
  workout_date?: string | null;
  set_logs?: ExerciseSetLogWire[] | null;
  total_sets?: number | null;
}

/** `PATCH /api/exercise/sessions/{id}` body (`PatchSessionRequest`). Absent
 * fields keep the stored value; explicit `null` clears a nullable field.
 * `set_logs[]` corrects an existing row by `id` or upserts by
 * `workout_item_id` + `set_number` (backend DTO). */
export interface ExerciseSetLogPatch {
  id?: string;
  workout_item_id?: string;
  set_number?: number;
  reps?: number | null;
  duration_seconds?: number | null;
  weight?: number | string | null;
  notes?: string | null;
}

export interface PatchExerciseSessionBody {
  rpe?: number | null;
  energy?: number | null;
  discomfort?: string | null;
  notes?: string | null;
  set_logs?: ExerciseSetLogPatch[];
}

export interface ExerciseSessionListParams {
  from?: string;
  to?: string;
}

export interface ExerciseWorkoutWire {
  id: string;
  /** Calendar day `YYYY-MM-DD` in America/Bogota; `null` for templates. */
  date?: string | null;
  title: string;
  focus?: string | null;
  planned_minutes?: number | null;
  estimated_minutes?: number | null;
  equipment?: string[] | string | null;
  status?: "planned" | "in_progress" | "done" | "skipped" | string | null;
  source?: "agent" | "manual" | "template" | string | null;
  coach_notes?: string | null;
  user_notes?: string | null;
  is_template?: boolean;
  completed_at?: string | null;
  completed_by?: "ui" | "agent_on_user_request" | string | null;
  created_at?: string | null;
  agent_name?: string | null;
  phase_minutes?: Partial<Record<ExercisePhase, number | string>> | null;
  items?: ExerciseWorkoutItemWire[] | null;
  active_session?: ExerciseSessionWire | null;
}

export interface ExerciseProfileWire {
  user_id?: string;
  equipment?: string[] | string | null;
  level?: string | null;
  goals?: string[] | string | null;
  limitations?: string | null;
  days_per_week?: number | null;
  default_minutes?: number | null;
  notes?: string | null;
  height_cm?: number | null;
  birth_date?: string | null;
  sex_for_formula?: "male" | "female" | string | null;
  activity_level?:
    | "sedentary"
    | "light"
    | "moderate"
    | "high"
    | "very_high"
    | string
    | null;
  target_weight_kg?: number | null;
  bmr_override_kcal?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Visual media row returned by the backend (`ExerciseMediaWire`).
 * Global curated rows plus caller-owned manual rows are visible to the caller;
 * `match_confidence === "manual"` identifies caller-owned rows that can be
 * removed through the media endpoints. */
export type ExerciseMediaType = "image" | "gif" | "video" | "youtube";

export interface ExerciseMediaWire {
  id: string;
  exercise_id: string;
  type: ExerciseMediaType | string;
  url: string;
  position: number;
  source: string;
  license: string | null;
  attribution_text: string | null;
  match_confidence: string;
}

/** One item accepted by `PUT /api/exercise/catalog/{id}/media`. The backend
 * infers `type` from the URL when omitted and defaults `source` to `manual`. */
export interface ExerciseMediaInput {
  type?: ExerciseMediaType | string;
  url: string;
  source?: string | null;
  license?: string | null;
  attribution_text?: string | null;
}

export interface SetExerciseMediaBody {
  media: ExerciseMediaInput[];
}

/** `GET /api/exercise/catalog` row (backend `CatalogExerciseResponse`). */
export interface ExerciseCatalogWire {
  id: string;
  name: string;
  force?: string | null;
  level?: string | null;
  mechanic?: string | null;
  equipment?: string[] | null;
  primary_muscles?: string[] | null;
  secondary_muscles?: string[] | null;
  instructions?: string[] | null;
  category?: string | null;
  images?: string[] | null;
  source?: string | null;
  name_es?: string | null;
  instructions_es?: string[] | null;
  active?: boolean;
  user_id?: string | null;
  home_only?: boolean;
  /** Visible media sorted by position/id (global curated + caller-owned).
   * Optional for older fixtures; the backend always serializes it. */
  media?: ExerciseMediaWire[];
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ExerciseWorkoutListParams {
  from?: string;
  to?: string;
  status?: string;
  template?: boolean;
}

export interface ExerciseCatalogQuery {
  q?: string;
  muscle?: string;
  equipment?: string;
  level?: string;
  category?: string;
  home_only?: boolean;
  limit?: number;
  include_inactive?: boolean;
}

/** `POST /api/exercise/catalog` body (backend `CreateExerciseRequest`). */
export interface CreateExerciseCatalogBody {
  id?: string;
  name: string;
  force?: string | null;
  level?: string | null;
  mechanic?: string | null;
  equipment?: string[];
  primary_muscles?: string[];
  secondary_muscles?: string[];
  instructions?: string[];
  category?: string | null;
  images?: string[];
  name_es?: string | null;
  instructions_es?: string[] | null;
  active?: boolean;
}

/** `PATCH /api/exercise/catalog/{id}` body (`PatchExerciseRequest`).
 * Dataset rows only allow `name_es`, `instructions_es` and `active`; custom
 * rows accept every field. Nullable fields use explicit `null` to clear. */
export interface PatchExerciseCatalogBody {
  name?: string;
  force?: string | null;
  level?: string | null;
  mechanic?: string | null;
  equipment?: string[];
  primary_muscles?: string[];
  secondary_muscles?: string[];
  instructions?: string[];
  category?: string | null;
  images?: string[];
  name_es?: string | null;
  instructions_es?: string[] | null;
  active?: boolean;
}

/** Full-replace body of `PUT /api/exercise/profile` (S9/S1 body extension).
 * Omitted fields become NULL server-side, so every body field is sent
 * explicitly (`null` clears optional values). */
export type ExerciseSexForFormula = "male" | "female";
export type ExerciseActivityLevel =
  | "sedentary"
  | "light"
  | "moderate"
  | "high"
  | "very_high";

export interface UpdateProfileBody {
  equipment: string[];
  level: string | null;
  goals: string | null;
  limitations: string | null;
  days_per_week: number | null;
  default_minutes: number | null;
  notes: string | null;
  height_cm: number | null;
  birth_date: string | null;
  sex_for_formula: ExerciseSexForFormula | null;
  activity_level: ExerciseActivityLevel | null;
  target_weight_kg: number | null;
  bmr_override_kcal: number | null;
}

/** Body range query accepted by `GET /api/exercise/body` (`Nd`, 1..365). */
export type ExerciseBodyRange = string;

export interface BodyRange {
  days: number;
  from: string;
  to: string;
}

export interface MovingAveragePoint {
  date: string;
  weight: number;
}

export interface WeightTrend {
  change_7d: number | null;
  change_30d: number | null;
  change_90d: number | null;
  weekly_rate_kg: number | null;
  moving_average_7d: MovingAveragePoint[];
  target_weight: number | null;
  distance_to_target: number | null;
  latest_date: string | null;
  days_since_last: number | null;
}

export interface BodyMeasurementPoint {
  date: string;
  weight: number;
  body_fat: number | null;
  waist: number | null;
  notes: string | null;
  source: string;
}

/** `GET /api/exercise/body?range=...` response: backend flattens the shared
 * `BodySummary` plus the range metadata and history window. */
export interface BodySummary {
  today: string;
  height_cm: number | null;
  /** Alias of `height_cm` returned by the backend for the MCP contract. */
  height: number | null;
  age: number | null;
  current_weight: number | null;
  bmi: number | null;
  bmi_category: string | null;
  bmi_note: string | null;
  bmr_kcal: number | null;
  /** `"estimation"`, `"manual"` or `null`. */
  bmr_source: string | null;
  /** Human label: `"estimación"`, `"manual"` or `null`. */
  bmr_label: string | null;
  tdee_kcal: number | null;
  tdee_label: string | null;
  activity_factor: number | null;
  target_weight: number | null;
  distance_to_target: number | null;
  trend: WeightTrend;
  missing_fields: string[];
  hints: string[];
  profile_complete: boolean;
  range: BodyRange;
  measurements: BodyMeasurementPoint[];
}

export type BodyResponse = BodySummary;

/** `GET /api/exercise/measurements` row (`MeasurementWire`). */
export interface MeasurementWire {
  date: string;
  weight_kg: number;
  body_fat_pct: number | null;
  waist_cm: number | null;
  notes: string | null;
  source: string;
  created_at?: string | null;
  updated_at?: string | null;
}

/** `PUT /api/exercise/measurements` upsert by `(user, date)`. Omitted `date`
 * defaults to today in America/Bogotá; omitted optional fields clear to NULL
 * (PUT semantics). UI always sends `source: "manual"`. */
export interface PutMeasurementBody {
  date?: string;
  weight_kg: number | string;
  body_fat_pct?: number | string | null;
  waist_cm?: number | string | null;
  notes?: string | null;
  source?: "manual" | "agent" | "import" | string;
}

/** `PATCH /api/exercise/measurements/{date}` partial update. Absent keeps the
 * stored value; explicit `null` clears a nullable field. */
export interface PatchMeasurementBody {
  weight_kg?: number | string;
  body_fat_pct?: number | string | null;
  waist_cm?: number | string | null;
  notes?: string | null;
  source?: "manual" | "agent" | "import" | string;
}

export interface ExerciseMeasurementListParams {
  from?: string;
  to?: string;
}

/** Manual routine item (backend `WorkoutItemInput`). */
export interface CreateWorkoutItemBody {
  position?: number;
  phase?: ExercisePhase | string;
  exercise_id?: string;
  custom_name?: string;
  sets?: number;
  reps?: number;
  duration_seconds?: number;
  rest_seconds?: number;
  target_weight?: number | string;
  notes?: string;
}

/** `POST /api/exercise/workouts` body (backend `CreateWorkoutRequest`). */
export interface CreateWorkoutBody {
  date: string;
  title: string;
  focus?: string;
  planned_minutes?: number;
  estimated_minutes?: number;
  equipment?: string[];
  source?: "agent" | "manual" | "template";
  coach_notes?: string;
  user_notes?: string;
  items?: CreateWorkoutItemBody[];
  replace?: boolean;
}

/** `PATCH /api/exercise/workouts/{id}` body (`PatchWorkoutRequest`).
 * Absent keeps the stored value; explicit `null` clears a nullable column. */
export interface PatchWorkoutBody {
  date?: string;
  title?: string;
  focus?: string | null;
  planned_minutes?: number | null;
  estimated_minutes?: number | null;
  equipment?: string[];
  source?: "agent" | "manual" | "template";
  coach_notes?: string | null;
  user_notes?: string | null;
}

/** `PATCH /api/exercise/workouts/{id}/items/{item_id}` body
 * (`PatchWorkoutItemRequest`). Nullable fields use `null` to clear. */
export interface PatchWorkoutItemBody {
  position?: number;
  phase?: ExercisePhase | string;
  exercise_id?: string | null;
  custom_name?: string | null;
  sets?: number;
  reps?: number | null;
  duration_seconds?: number | null;
  rest_seconds?: number;
  target_weight?: number | string | null;
  notes?: string | null;
}

/** `POST /api/exercise/workouts/{id}/items/reorder` body. */
export interface ReorderWorkoutItemsBody {
  ordered_item_ids: string[];
}

/** `PUT /api/exercise/workouts/{id}/items` body. */
export interface ReplaceWorkoutItemsBody {
  items: CreateWorkoutItemBody[];
}

/** Status targets accepted by `PATCH /api/exercise/workouts/{id}/status`.
 * (`done`/`skipped` are rejected by the backend with guidance; keep the wider
 * string type so callers can surface the server message.) */
export type ExerciseWorkoutStatusTarget = "planned" | "in_progress" | string;

/** Create/update response: the workout plus non-blocking server warnings. */
export type ExerciseWorkoutCreateResponse = ExerciseWorkoutWire & {
  warnings?: string[] | null;
};

export interface ExerciseSetSnapshotWire {
  reps?: number | null;
  duration_seconds?: number | null;
  weight?: number | string | null;
}

/** Entry returned by `GET /api/exercise/history/by-exercise|by-muscle`. */
export interface ExerciseHistoryEntryWire {
  session_id: string;
  workout_id?: string | null;
  date: string;
  started_at?: string | null;
  ended_at?: string | null;
  quick_complete?: boolean;
  rpe?: number | null;
  energy?: number | null;
  discomfort?: string | null;
  notes?: string | null;
  workout_title?: string | null;
  workout_focus?: string | null;
  sets: ExerciseSetLogWire[];
  best_set?: ExerciseSetSnapshotWire | null;
  total_sets?: number;
}

export interface ExerciseHistoryResponseWire {
  exercise_id?: string;
  exercise_name?: string | null;
  muscle?: string;
  last_done?: string | null;
  count: number;
  total_sets: number;
  sessions: ExerciseHistoryEntryWire[];
}

export interface ExerciseWindowAdherenceWire {
  from?: string | null;
  to?: string | null;
  planned?: number | string | null;
  completed?: number | string | null;
  skipped?: number | string | null;
  percent?: number | string | null;
}

export interface ExerciseAdherenceSummaryWire extends ExerciseAdherenceWire {
  days_7?: ExerciseWindowAdherenceWire | null;
  days_30?: ExerciseWindowAdherenceWire | null;
}

export interface ExerciseMuscleVolumeWire {
  sets?: number | string | null;
  primary_sets?: number | string | null;
  secondary_sets?: number | string | null;
  reps?: number | string | null;
  duration_seconds?: number | string | null;
  weight_volume?: number | string | null;
}

export interface ExerciseWeeklyVolumeWire {
  week_start?: string | null;
  week_end?: string | null;
  sessions?: number | string | null;
  minutes?: number | string | null;
}

export interface ExerciseMuscleStatusWire {
  days_since_last?: number | string | null;
  last_worked_on?: string | null;
  volume_7d?: number | string | null;
  volume_30d?: number | string | null;
}

export interface ExerciseProgressionSessionWire {
  session_id?: string | null;
  date?: string | null;
  best_set?: ExerciseSetSnapshotWire | null;
  total_sets?: number | string | null;
}

export interface ExerciseProgressionWire {
  exercise_id?: string | null;
  exercise_name: string;
  last_done?: string | null;
  last_session_id?: string | null;
  total_sessions?: number | string | null;
  total_sets?: number | string | null;
  best_set?: ExerciseSetSnapshotWire | null;
  trend?: string | null;
  trend_metric?: string | null;
  latest_session?: ExerciseProgressionSessionWire | null;
  previous_session?: ExerciseProgressionSessionWire | null;
  reps_delta?: number | string | null;
  duration_delta?: number | string | null;
  weight_delta?: number | string | null;
}

export interface ExerciseEffortDurationWire {
  sessions_compared?: number | string | null;
  planned_minutes_total?: number | string | null;
  actual_minutes_total?: number | string | null;
  avg_planned_minutes?: number | string | null;
  avg_actual_minutes?: number | string | null;
  actual_vs_planned_percent?: number | string | null;
  quick_complete_sessions_range?: number | string | null;
}

export interface ExerciseDiscomfortWire {
  session_id?: string | null;
  date?: string | null;
  discomfort?: string | null;
}

export interface ExerciseStatsWire {
  today?: string | null;
  range?: {
    days?: number | string | null;
    from?: string | null;
    to?: string | null;
  } | null;
  adherence: ExerciseAdherenceSummaryWire;
  range_adherence?: ExerciseWindowAdherenceWire | null;
  volume?: {
    sessions_this_week?: number | string | null;
    minutes_this_week?: number | string | null;
    sessions_7d?: number | string | null;
    sessions_30d?: number | string | null;
    sessions_range?: number | string | null;
    minutes_7d?: number | string | null;
    minutes_30d?: number | string | null;
    minutes_range?: number | string | null;
    total_sets_7d?: number | string | null;
    total_sets_30d?: number | string | null;
    total_sets_range?: number | string | null;
    weekly?: ExerciseWeeklyVolumeWire[] | null;
    muscle_volume_7d?: Record<string, ExerciseMuscleVolumeWire> | null;
    muscle_volume_30d?: Record<string, ExerciseMuscleVolumeWire> | null;
    muscle_volume_range?: Record<string, ExerciseMuscleVolumeWire> | null;
    muscle_status?: Record<string, ExerciseMuscleStatusWire> | null;
  } | null;
  variety?: {
    distinct_exercises_14d?: number | string | null;
    distinct_exercises_30d?: number | string | null;
    top_repeated?: Array<{
      exercise_id?: string | null;
      exercise_name?: string | null;
      sessions?: number | string | null;
      sets?: number | string | null;
    }> | null;
    stale?: Array<{
      exercise_id?: string | null;
      exercise_name?: string | null;
      last_done?: string | null;
      days_since?: number | string | null;
    }> | null;
  } | null;
  progression?: ExerciseProgressionWire[] | null;
  effort?: {
    avg_rpe_7d?: number | string | null;
    avg_rpe_30d?: number | string | null;
    avg_rpe_range?: number | string | null;
    avg_rpe_last_3?: number | string | null;
    rpe_trend?: string | null;
    avg_energy_7d?: number | string | null;
    avg_energy_30d?: number | string | null;
    avg_energy_range?: number | string | null;
    avg_energy_last_3?: number | string | null;
    energy_trend?: string | null;
    discomforts?: ExerciseDiscomfortWire[] | null;
    discomfort_count?: number | string | null;
    duration?: ExerciseEffortDurationWire | null;
  } | null;
  balance?: {
    window_days?: number | string | null;
    by_muscle_group?: Record<
      string,
      { sets?: number | string | null; percent?: number | string | null }
    > | null;
    by_force?: Record<
      string,
      { sets?: number | string | null; percent?: number | string | null }
    > | null;
  } | null;
  hints?: string[] | null;
  last_done_by_exercise?: Array<{
    exercise_id?: string | null;
    exercise_name?: string | null;
    last_done?: string | null;
    days_since?: number | string | null;
    count_30d?: number | string | null;
    sets_30d?: number | string | null;
    total_sessions?: number | string | null;
    total_sets?: number | string | null;
  }> | null;
}

export type ExerciseStatsRange = "7d" | "14d" | "30d" | "90d";

export interface ExerciseAdherenceWire {
  week_percent?: number | string | null;
  week_planned?: number | string | null;
  week_completed?: number | string | null;
  week_skipped?: number | string | null;
  current_streak_days?: number | string | null;
  best_streak_days?: number | string | null;
  minutes_this_week?: number | string | null;
  week_start?: string | null;
  week_end?: string | null;
  hint?: string | null;
}

export interface ExerciseUserNoteWire {
  workout_id?: string | null;
  date?: string | null;
  text: string;
}

export interface ExerciseContextWire {
  planned_workouts: ExerciseWorkoutWire[];
  unconfirmed_past: ExerciseWorkoutWire[];
  profile: ExerciseProfileWire | null;
  profile_complete: boolean;
  adherence: ExerciseAdherenceWire;
  hints?: string[] | null;
  user_notes?: ExerciseUserNoteWire[] | string | null;
}

/** Optional feedback accepted by complete/finish (S4: everything is optional). */
export interface WorkoutFeedbackBody {
  rpe?: number;
  energy?: number;
  discomfort?: string;
  notes?: string;
}

export interface SessionSetLogBody {
  workout_item_id: string;
  set_number: number;
  reps?: number | null;
  duration_seconds?: number | null;
  weight?: number | string | null;
}

export const EXERCISE_CONTEXT_QUERY = "days_back=14&days_ahead=3";
export const EXERCISE_CONTEXT_KEY = `exercise/context?${EXERCISE_CONTEXT_QUERY}`;
export const EXERCISE_PROFILE_KEY = "exercise/profile";
export const EXERCISE_KEYS_PREFIX = "exercise/";
/** Catalog page size used by the Biblioteca surface (backend max is 200). */
export const EXERCISE_CATALOG_LIMIT = 100;

function appendQueryValue(
  params: URLSearchParams,
  key: string,
  value: string | number | boolean | undefined | null,
): void {
  if (value === undefined || value === null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    params.set(key, trimmed);
    return;
  }
  params.set(key, String(value));
}

/** Deterministic query string for `GET /api/exercise/workouts`. */
export function exerciseWorkoutListQuery(
  params: ExerciseWorkoutListParams,
): string {
  const search = new URLSearchParams();
  appendQueryValue(search, "from", params.from);
  appendQueryValue(search, "to", params.to);
  appendQueryValue(search, "status", params.status);
  if (params.template) search.set("template", "true");
  return search.toString();
}

export function exerciseWorkoutsKey(params: ExerciseWorkoutListParams): string {
  return `exercise/workouts?${exerciseWorkoutListQuery(params)}`;
}

/** Deterministic query string for `GET /api/exercise/catalog`. Empty filters
 * are omitted; `limit` is always bounded by the caller/default. */
export function exerciseCatalogQuery(filters: ExerciseCatalogQuery): string {
  const search = new URLSearchParams();
  appendQueryValue(search, "q", filters.q);
  appendQueryValue(search, "muscle", filters.muscle);
  appendQueryValue(search, "equipment", filters.equipment);
  appendQueryValue(search, "level", filters.level);
  appendQueryValue(search, "category", filters.category);
  if (filters.home_only) search.set("home_only", "true");
  if (filters.include_inactive) search.set("include_inactive", "true");
  appendQueryValue(search, "limit", filters.limit ?? EXERCISE_CATALOG_LIMIT);
  return search.toString();
}

export function exerciseCatalogKey(filters: ExerciseCatalogQuery): string {
  return `exercise/catalog?${exerciseCatalogQuery(filters)}`;
}

/** Deterministic query string for `GET /api/exercise/sessions?from=&to=`. */
export function exerciseSessionsQuery(params: ExerciseSessionListParams = {}): string {
  const search = new URLSearchParams();
  appendQueryValue(search, "from", params.from);
  appendQueryValue(search, "to", params.to);
  return search.toString();
}

export function exerciseSessionsKey(params: ExerciseSessionListParams = {}): string {
  const query = exerciseSessionsQuery(params);
  return query ? `exercise/sessions?${query}` : "exercise/sessions";
}

export function exerciseStatsKey(range: ExerciseStatsRange): string {
  return `exercise/stats?range=${range}`;
}

/** Deterministic query string for `GET /api/exercise/body` (default `90d`). */
export function exerciseBodyQuery(range: ExerciseBodyRange = "90d"): string {
  return `range=${encodeURIComponent(range)}`;
}

export function exerciseBodyKey(range: ExerciseBodyRange = "90d"): string {
  return `exercise/body?${exerciseBodyQuery(range)}`;
}

/** Deterministic query string for `GET /api/exercise/measurements`. */
export function exerciseMeasurementsQuery(
  params: ExerciseMeasurementListParams = {},
): string {
  const search = new URLSearchParams();
  appendQueryValue(search, "from", params.from);
  appendQueryValue(search, "to", params.to);
  return search.toString();
}

export function exerciseMeasurementsKey(
  params: ExerciseMeasurementListParams = {},
): string {
  const query = exerciseMeasurementsQuery(params);
  return query ? `exercise/measurements?${query}` : "exercise/measurements";
}

export function exerciseCatalogDetailKey(exerciseId: string): string {
  return `exercise/catalog/${encodeURIComponent(exerciseId)}`;
}

export function exerciseWorkoutDetailKey(workoutId: string): string {
  return `exercise/workouts/${encodeURIComponent(workoutId)}`;
}

export const EXERCISE_TEMPLATES_KEY = "exercise/templates";

export function exerciseHistoryByExerciseKey(exerciseId: string): string {
  return `exercise/history/by-exercise/${encodeURIComponent(exerciseId)}`;
}

export function exerciseHistoryByMuscleKey(muscle: string): string {
  return `exercise/history/by-muscle/${encodeURIComponent(muscle)}`;
}

/** True for every SWR cache key owned by the exercise module. */
export function isExerciseKey(key: unknown): key is string {
  return typeof key === "string" && key.startsWith(EXERCISE_KEYS_PREFIX);
}

const config: SWRConfiguration = { revalidateOnFocus: false };

export function useExerciseContext() {
  return useSWR<ExerciseContextWire>(
    EXERCISE_CONTEXT_KEY,
    () => apiGet<ExerciseContextWire>(`/exercise/context?${EXERCISE_CONTEXT_QUERY}`),
    config,
  );
}

export function completeWorkout(
  workoutId: string,
  body: WorkoutFeedbackBody = {},
): Promise<ExerciseWorkoutWire> {
  return apiPost<ExerciseWorkoutWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/complete`,
    body,
  );
}

export function skipWorkout(workoutId: string): Promise<ExerciseWorkoutWire> {
  return apiPost<ExerciseWorkoutWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/skip`,
    {},
  );
}

export function startSession(workoutId: string): Promise<ExerciseSessionWire> {
  return apiPost<ExerciseSessionWire>("/exercise/sessions", { workout_id: workoutId });
}

export function logSessionSet(
  sessionId: string,
  body: SessionSetLogBody,
): Promise<ExerciseSetLogWire> {
  return apiPut<ExerciseSetLogWire>(
    `/exercise/sessions/${encodeURIComponent(sessionId)}/sets`,
    body,
  );
}

/** `DELETE /api/exercise/sessions/{session_id}/sets/{workout_item_id}/{set_number}`.
 * Idempotent upstream (204) for an owned open session; closed sessions reject. */
export function unlogSessionSet(
  sessionId: string,
  workoutItemId: string,
  setNumber: number,
): Promise<void> {
  return apiDelete(
    `/exercise/sessions/${encodeURIComponent(sessionId)}/sets/${encodeURIComponent(workoutItemId)}/${encodeURIComponent(String(setNumber))}`,
  );
}

export function finishSession(
  sessionId: string,
  body: WorkoutFeedbackBody = {},
): Promise<ExerciseSessionWire> {
  return apiPost<ExerciseSessionWire>(
    `/exercise/sessions/${encodeURIComponent(sessionId)}/finish`,
    body,
  );
}

/** `GET /api/exercise/profile`; resolves to `null` while the user has not
 * saved a profile yet (backend returns JSON `null`). */
export function useExerciseProfile() {
  return useSWR<ExerciseProfileWire | null>(
    EXERCISE_PROFILE_KEY,
    () => apiGet<ExerciseProfileWire | null>("/exercise/profile"),
    config,
  );
}

/** `PUT /api/exercise/profile` — full replace (omitted data clears fields). */
export function updateExerciseProfile(
  body: UpdateProfileBody,
): Promise<ExerciseProfileWire> {
  return apiPut<ExerciseProfileWire>("/exercise/profile", body);
}

/** `GET /api/exercise/body?range=` — shared body summary + range history.
 * Defaults to the backend default `90d`; all numbers come from the single
 * backend calculation service (UI/MCP parity). */
export function getExerciseBody(
  range: ExerciseBodyRange = "90d",
): Promise<BodySummary> {
  return apiGet<BodySummary>(`/exercise/body?${exerciseBodyQuery(range)}`);
}

export function useExerciseBody(range: ExerciseBodyRange = "90d") {
  return useSWR<BodySummary>(
    exerciseBodyKey(range),
    () => getExerciseBody(range),
    config,
  );
}

/** `GET /api/exercise/measurements?from=&to=` — ascending user-scoped rows. */
export function listExerciseMeasurements(
  params: ExerciseMeasurementListParams = {},
): Promise<MeasurementWire[]> {
  const query = exerciseMeasurementsQuery(params);
  return apiGet<MeasurementWire[]>(
    `/exercise/measurements${query ? `?${query}` : ""}`,
  );
}

export function useExerciseMeasurements(
  params: ExerciseMeasurementListParams = {},
) {
  return useSWR<MeasurementWire[]>(
    exerciseMeasurementsKey(params),
    () => listExerciseMeasurements(params),
    config,
  );
}

/** `PUT /api/exercise/measurements` — upsert one measurement per day. */
export function putExerciseMeasurement(
  body: PutMeasurementBody,
): Promise<MeasurementWire> {
  return apiPut<MeasurementWire>("/exercise/measurements", body);
}

/** `PATCH /api/exercise/measurements/{date}` — partial update by natural key;
 * explicit `null` clears nullable fields. */
export function patchExerciseMeasurement(
  date: string,
  body: PatchMeasurementBody,
): Promise<MeasurementWire> {
  return apiPatch<MeasurementWire>(
    `/exercise/measurements/${encodeURIComponent(date)}`,
    body,
  );
}

/** `DELETE /api/exercise/measurements/{date}`. */
export function deleteExerciseMeasurement(date: string): Promise<void> {
  return apiDelete(`/exercise/measurements/${encodeURIComponent(date)}`);
}

/** Body/measurement mutations bound to the active SWR cache: every mutation
 * revalidates the whole `exercise/` prefix after success. */
export function useExerciseBodyActions() {
  const { mutate } = useSWRConfig();
  return {
    async saveMeasurement(body: PutMeasurementBody): Promise<MeasurementWire> {
      const result = await putExerciseMeasurement(body);
      await mutate(isExerciseKey);
      return result;
    },
    async updateMeasurement(
      date: string,
      body: PatchMeasurementBody,
    ): Promise<MeasurementWire> {
      const result = await patchExerciseMeasurement(date, body);
      await mutate(isExerciseKey);
      return result;
    },
    async removeMeasurement(date: string): Promise<void> {
      await deleteExerciseMeasurement(date);
      await mutate(isExerciseKey);
    },
  };
}

/** `GET /api/exercise/workouts?from=&to=` (pass `null` to hold the read). */
export function useExerciseWorkouts(params: ExerciseWorkoutListParams | null) {
  const query = params ? exerciseWorkoutListQuery(params) : "";
  const key = params ? `exercise/workouts?${query}` : null;
  return useSWR<ExerciseWorkoutWire[]>(
    key,
    () => apiGet<ExerciseWorkoutWire[]>(`/exercise/workouts?${query}`),
    config,
  );
}

/** `GET /api/exercise/catalog` with the backend filter query contract. */
export function useExerciseCatalog(filters: ExerciseCatalogQuery | null) {
  const query = filters ? exerciseCatalogQuery(filters) : "";
  const key = filters ? `exercise/catalog?${query}` : null;
  return useSWR<ExerciseCatalogWire[]>(
    key,
    () => apiGet<ExerciseCatalogWire[]>(`/exercise/catalog?${query}`),
    config,
  );
}

/** `POST /api/exercise/workouts` (manual routine creation, S9). */
export function createExerciseWorkout(
  body: CreateWorkoutBody,
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPost<ExerciseWorkoutCreateResponse>("/exercise/workouts", body);
}

/** `GET /api/exercise/sessions?from=&to=` — finished sessions, newest first.
 * Pass `null` to hold the read. */
export function useExerciseSessions(params?: ExerciseSessionListParams | null) {
  const query = params === null ? "" : exerciseSessionsQuery(params ?? {});
  const key = params === null ? null : query ? `exercise/sessions?${query}` : "exercise/sessions";
  return useSWR<ExerciseSessionWire[]>(
    key,
    () => apiGet<ExerciseSessionWire[]>(`/exercise/sessions${query ? `?${query}` : ""}`),
    config,
  );
}

export function getExerciseSession(sessionId: string): Promise<ExerciseSessionWire> {
  return apiGet<ExerciseSessionWire>(
    `/exercise/sessions/${encodeURIComponent(sessionId)}`,
  );
}

export function useExerciseSession(sessionId: string | null | undefined) {
  return useSWR<ExerciseSessionWire>(
    sessionId ? `exercise/sessions/${encodeURIComponent(sessionId)}` : null,
    () => apiGet<ExerciseSessionWire>(`/exercise/sessions/${encodeURIComponent(sessionId ?? "")}`),
    config,
  );
}

/** `PATCH /api/exercise/sessions/{id}` — correction (`session_update`). */
export function patchExerciseSession(
  sessionId: string,
  body: PatchExerciseSessionBody,
): Promise<ExerciseSessionWire> {
  return apiPatch<ExerciseSessionWire>(
    `/exercise/sessions/${encodeURIComponent(sessionId)}`,
    body,
  );
}

/** `DELETE /api/exercise/sessions/{id}` — explicit delete only. */
export function deleteExerciseSession(sessionId: string): Promise<void> {
  return apiDelete(`/exercise/sessions/${encodeURIComponent(sessionId)}`);
}

/** `GET /api/exercise/history/by-exercise/{exercise_id}`. */
export function useExerciseHistoryByExercise(exerciseId: string | null | undefined) {
  const key = exerciseId ? exerciseHistoryByExerciseKey(exerciseId) : null;
  return useSWR<ExerciseHistoryResponseWire>(
    key,
    () =>
      apiGet<ExerciseHistoryResponseWire>(
        `/exercise/history/by-exercise/${encodeURIComponent(exerciseId ?? "")}`,
      ),
    config,
  );
}

/** `GET /api/exercise/history/by-muscle/{muscle}`. */
export function useExerciseHistoryByMuscle(muscle: string | null | undefined) {
  const key = muscle ? exerciseHistoryByMuscleKey(muscle) : null;
  return useSWR<ExerciseHistoryResponseWire>(
    key,
    () =>
      apiGet<ExerciseHistoryResponseWire>(
        `/exercise/history/by-muscle/${encodeURIComponent(muscle ?? "")}`,
      ),
    config,
  );
}

/** `GET /api/exercise/stats?range=7d|14d|30d|90d` — single metrics service. */
export function useExerciseStats(range: ExerciseStatsRange) {
  return useSWR<ExerciseStatsWire>(
    exerciseStatsKey(range),
    () => apiGet<ExerciseStatsWire>(`/exercise/stats?${new URLSearchParams({ range }).toString()}`),
    config,
  );
}

/** `GET /api/exercise/catalog/{exercise_id}` — detail used by the session
 * stage for the optional image and ES/EN instructions. */
export function useExerciseCatalogDetail(exerciseId: string | null | undefined) {
  const key = exerciseId ? exerciseCatalogDetailKey(exerciseId) : null;
  return useSWR<ExerciseCatalogWire>(
    key,
    () =>
      apiGet<ExerciseCatalogWire>(
        `/exercise/catalog/${encodeURIComponent(exerciseId ?? "")}`,
      ),
    config,
  );
}

export function getExerciseCatalogDetail(exerciseId: string): Promise<ExerciseCatalogWire> {
  return apiGet<ExerciseCatalogWire>(
    `/exercise/catalog/${encodeURIComponent(exerciseId)}`,
  );
}


/** `POST /api/exercise/catalog` — create a custom exercise. */
export function createExerciseCatalog(
  body: CreateExerciseCatalogBody,
): Promise<ExerciseCatalogWire> {
  return apiPost<ExerciseCatalogWire>("/exercise/catalog", body);
}

/** `PATCH /api/exercise/catalog/{id}` — dataset translations/active or full
 * custom exercise update. */
export function patchExerciseCatalog(
  exerciseId: string,
  body: PatchExerciseCatalogBody,
): Promise<ExerciseCatalogWire> {
  return apiPatch<ExerciseCatalogWire>(
    `/exercise/catalog/${encodeURIComponent(exerciseId)}`,
    body,
  );
}

/** `DELETE /api/exercise/catalog/{id}` — custom exercises only. */
export function deleteExerciseCatalog(exerciseId: string): Promise<void> {
  return apiDelete(`/exercise/catalog/${encodeURIComponent(exerciseId)}`);
}

/** `PUT /api/exercise/catalog/{id}/media` — replace the caller's manual media
 * rows, preserving curated global rows. Returns the full visible media list. */
export function setExerciseMedia(
  exerciseId: string,
  media: ExerciseMediaInput[],
): Promise<ExerciseMediaWire[]> {
  const body: SetExerciseMediaBody = { media };
  return apiPut<ExerciseMediaWire[]>(
    `/exercise/catalog/${encodeURIComponent(exerciseId)}/media`,
    body,
  );
}

/** `DELETE /api/exercise/catalog/{id}/media/{media_id}` — remove one
 * caller-owned manual media row. Curated global rows answer 403. */
export function removeExerciseMedia(
  exerciseId: string,
  mediaId: string,
): Promise<void> {
  return apiDelete(
    `/exercise/catalog/${encodeURIComponent(exerciseId)}/media/${encodeURIComponent(mediaId)}`,
  );
}

/** Media mutations bound to the active SWR cache: every mutation revalidates
 * the whole `exercise/` prefix (catalog list/search/detail). */
export function useExerciseMediaActions() {
  const { mutate } = useSWRConfig();
  return {
    async saveMedia(
      exerciseId: string,
      media: ExerciseMediaInput[],
    ): Promise<ExerciseMediaWire[]> {
      const result = await setExerciseMedia(exerciseId, media);
      await mutate(isExerciseKey);
      return result;
    },
    async removeMedia(exerciseId: string, mediaId: string): Promise<void> {
      await removeExerciseMedia(exerciseId, mediaId);
      await mutate(isExerciseKey);
    },
  };
}

/** `GET /api/exercise/workouts/{id}` — fresh routine detail (`workout_get`). */
export function getExerciseWorkout(workoutId: string): Promise<ExerciseWorkoutWire> {
  return apiGet<ExerciseWorkoutWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}`,
  );
}

/** SWR hook for `GET /api/exercise/workouts/{id}`. */
export function useExerciseWorkout(workoutId: string | null | undefined) {
  return useSWR<ExerciseWorkoutWire>(
    workoutId ? exerciseWorkoutDetailKey(workoutId) : null,
    () =>
      apiGet<ExerciseWorkoutWire>(
        `/exercise/workouts/${encodeURIComponent(workoutId ?? "")}`,
      ),
    config,
  );
}

/** `PATCH /api/exercise/workouts/{id}` — routine metadata (`workout_update`). */
export function patchExerciseWorkout(
  workoutId: string,
  body: PatchWorkoutBody,
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPatch<ExerciseWorkoutCreateResponse>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}`,
    body,
  );
}

/** `PUT /api/exercise/workouts/{id}/items` — replace all items. */
export function replaceExerciseWorkoutItems(
  workoutId: string,
  items: CreateWorkoutItemBody[],
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPut<ExerciseWorkoutCreateResponse>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/items`,
    { items },
  );
}

/** `POST /api/exercise/workouts/{id}/items` — append/add one item. */
export function addExerciseWorkoutItem(
  workoutId: string,
  item: CreateWorkoutItemBody,
): Promise<ExerciseWorkoutItemWire> {
  return apiPost<ExerciseWorkoutItemWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/items`,
    item,
  );
}

/** `PATCH /api/exercise/workouts/{id}/items/{item_id}` — update one item. */
export function patchExerciseWorkoutItem(
  workoutId: string,
  itemId: string,
  body: PatchWorkoutItemBody,
): Promise<ExerciseWorkoutItemWire> {
  return apiPatch<ExerciseWorkoutItemWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/items/${encodeURIComponent(itemId)}`,
    body,
  );
}

/** `DELETE /api/exercise/workouts/{id}/items/{item_id}` — remove one item. */
export function deleteExerciseWorkoutItem(
  workoutId: string,
  itemId: string,
): Promise<void> {
  return apiDelete(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/items/${encodeURIComponent(itemId)}`,
  );
}

/** `POST /api/exercise/workouts/{id}/items/reorder` — ordered ids. */
export function reorderExerciseWorkoutItems(
  workoutId: string,
  orderedItemIds: string[],
): Promise<ExerciseWorkoutCreateResponse> {
  const body: ReorderWorkoutItemsBody = { ordered_item_ids: orderedItemIds };
  return apiPost<ExerciseWorkoutCreateResponse>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/items/reorder`,
    body,
  );
}

/** `PATCH /api/exercise/workouts/{id}/status` — planned/in_progress targets
 * (the backend rejects done/skipped with actionable guidance). */
export function patchExerciseWorkoutStatus(
  workoutId: string,
  status: ExerciseWorkoutStatusTarget,
): Promise<ExerciseWorkoutWire> {
  return apiPatch<ExerciseWorkoutWire>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/status`,
    { status },
  );
}

/** `DELETE /api/exercise/workouts/{id}` — deletes the routine, preserves
 * finished session history; refused while an open session exists. */
export function deleteExerciseWorkout(workoutId: string): Promise<void> {
  return apiDelete(`/exercise/workouts/${encodeURIComponent(workoutId)}`);
}

/** `POST /api/exercise/workouts/{id}/duplicate` — copy to a new date. */
export function duplicateExerciseWorkout(
  workoutId: string,
  newDate: string,
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPost<ExerciseWorkoutCreateResponse>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/duplicate`,
    { new_date: newDate },
  );
}

/** `POST /api/exercise/workouts/{id}/save-as-template` — dateless template. */
export function saveExerciseWorkoutAsTemplate(
  workoutId: string,
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPost<ExerciseWorkoutCreateResponse>(
    `/exercise/workouts/${encodeURIComponent(workoutId)}/save-as-template`,
    {},
  );
}

/** `GET /api/exercise/templates` — dateless templates newest first. */
export function useExerciseTemplates() {
  return useSWR<ExerciseWorkoutWire[]>(
    EXERCISE_TEMPLATES_KEY,
    () => apiGet<ExerciseWorkoutWire[]>("/exercise/templates"),
    config,
  );
}

/** `POST /api/exercise/templates/{id}/create` — create a dated routine from
 * a template (`source='template'`). */
export function createExerciseWorkoutFromTemplate(
  templateId: string,
  date: string,
): Promise<ExerciseWorkoutCreateResponse> {
  return apiPost<ExerciseWorkoutCreateResponse>(
    `/exercise/templates/${encodeURIComponent(templateId)}/create`,
    { date },
  );
}
