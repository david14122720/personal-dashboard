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

import useSWR, { type SWRConfiguration } from "swr";
import { apiGet, apiPost, apiPut } from "@/lib/api/client";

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
}

export interface ExerciseSetLogWire {
  id?: string;
  session_id?: string;
  workout_item_id: string;
  set_number: number;
  reps?: number | null;
  duration_seconds?: number | null;
  weight?: number | string | null;
  completed_at?: string | null;
}

export interface ExerciseSessionWire {
  id: string;
  workout_id: string;
  started_at?: string | null;
  ended_at?: string | null;
  quick_complete?: boolean;
  rpe?: number | null;
  energy?: number | null;
  discomfort?: string | null;
  notes?: string | null;
  set_logs?: ExerciseSetLogWire[] | null;
}

export interface ExerciseWorkoutWire {
  id: string;
  /** Calendar day `YYYY-MM-DD` in America/Bogota. */
  date: string;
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
  created_at?: string | null;
  updated_at?: string | null;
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
}

/** Full-replace body of `PUT /api/exercise/profile` (S9/backend semantics). */
export interface UpdateProfileBody {
  equipment: string[];
  level: string | null;
  goals: string | null;
  limitations: string | null;
  days_per_week: number | null;
  default_minutes: number | null;
  notes: string | null;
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

/** Create/update response: the workout plus non-blocking server warnings. */
export type ExerciseWorkoutCreateResponse = ExerciseWorkoutWire & {
  warnings?: string[] | null;
};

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
  appendQueryValue(search, "limit", filters.limit ?? EXERCISE_CATALOG_LIMIT);
  return search.toString();
}

export function exerciseCatalogKey(filters: ExerciseCatalogQuery): string {
  return `exercise/catalog?${exerciseCatalogQuery(filters)}`;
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
