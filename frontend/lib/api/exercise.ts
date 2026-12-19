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
  equipment?: string[] | string | null;
  level?: string | null;
  goals?: string[] | string | null;
  limitations?: string | null;
  days_per_week?: number | null;
  default_minutes?: number | null;
  notes?: string | null;
}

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
export const EXERCISE_KEYS_PREFIX = "exercise/";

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
