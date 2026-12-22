/**
 * Productivity read layer: typed fetchers over `apiFetch`/`apiGet` plus SWR
 * hooks for the productivity screens (`/dashboard/productivity`).
 *
 * Habits carry streak + today status from `GET /habits/today`; quick log
 * actions POST today's log and fall back to PATCH when the log already
 * exists (409). Goals expose trigger-owned `progress` (0-100, never written
 * from the client). Tasks list unfiltered and group client-side. Events take
 * optional `from`/`to` RFC 3339 bounds (upcoming list one-sided, calendar
 * both). Notes ride the FTS endpoint
 * `GET /notes/search?q=` (blank `q` returns every owned note pinned-first).
 */

import useSWR, { type SWRConfiguration } from "swr";
import { apiDelete, apiFetch, apiGet, apiPost, toApiError } from "@/lib/api/client";
import { GOALS_KEY, HABITS_TODAY_KEY, eventsKey } from "@/lib/api/keys";
import { todayInBogota } from "@/lib/time/bogota";

/** Canonical keys shared with `lib/api/dashboard.ts` (one cache entry per read). */
export { GOALS_KEY, HABITS_TODAY_KEY, eventsKey };

export type HabitLogStatus = "done" | "missed" | "skipped";

export interface HabitTodayWire {
  habit_id: string;
  name: string;
  habit_frequency: string;
  days_of_week: number[];
  current_streak: number;
  today_status: string;
}

export interface GoalWire {
  id: string;
  name: string;
  description: string | null;
  area: string;
  start_date?: string;
  due_date: string | null;
  progress: number;
  status: string;
  color: string | null;
}

export interface TaskWire {
  id: string;
  title: string;
  priority: string;
  status: string;
  due_date: string | null;
  completed_at: string | null;
  goal_id: string | null;
}

export interface EventWire {
  id: string;
  title: string;
  kind: string;
  starts_at: string;
  ends_at: string | null;
  all_day: boolean;
  location: string | null;
}

export interface NoteWire {
  id: string;
  title: string;
  body: string;
  is_pinned: boolean;
  updated_at: string;
}

const config: SWRConfiguration = { revalidateOnFocus: false };

export const TASKS_KEY = "productivity/tasks";

export function useHabitsToday() {
  return useSWR<HabitTodayWire[]>(HABITS_TODAY_KEY, () => apiGet<HabitTodayWire[]>("/habits/today"), config);
}

export const HABITS_LIST_KEY = "productivity/habits-list";

/** Full owned habit rows (`GET /habits`), including archived ones and metadata. */
export function useHabitsList() {
  return useSWR<HabitWire[]>(HABITS_LIST_KEY, () => apiGet<HabitWire[]>("/habits?shape=brief"), config);
}

/** One row of `GET /habits/logs?from&to` (multi-habit, single round-trip). */
export interface HabitLogWire { habit_id: string; log_date: string; status: string; }

export const HABITS_HISTORY_KEY = "habits-history";

/** SWR key for a range; null when the range is invalid so SWR stays idle. */
export function habitsHistoryKey(from: string | null, to: string | null): string | null {
  if (!from || !to || from > to) return null;
  return `${HABITS_HISTORY_KEY}:${from}:${to}`;
}

/** Range logs for calendars, stats and evolution. Bearer + single-flight 401 via `apiGet`. */
export function useHabitsHistory(from: string | null, to: string | null, swrConfig?: SWRConfiguration) {
  const key = habitsHistoryKey(from, to);
  return useSWR<HabitLogWire[]>(
    key,
    () => apiGet<HabitLogWire[]>(`/habits/logs?from=${encodeURIComponent(from as string)}&to=${encodeURIComponent(to as string)}`),
    { ...config, ...swrConfig },
  );
}

export function useGoals() {
  return useSWR<GoalWire[]>(GOALS_KEY, () => apiGet<GoalWire[]>("/goals?shape=brief"), config);
}

export function useTasks() {
  return useSWR<TaskWire[]>(TASKS_KEY, () => apiGet<TaskWire[]>("/tasks?shape=brief"), config);
}

/** `?from=…&to=…&shape=brief` for `GET /events`, encoded; empty bounds keep
 * the request shape `?shape=brief`. The SWR key itself is the canonical
 * `eventsKey` (bounds only), so the dashboard widget reading the unbounded
 * list shares this screen's cache entry. */
function eventsQuery(from: string | null, to: string | null): string {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const qs = params.toString();
  return qs ? `?${qs}&shape=brief` : "?shape=brief";
}

/**
 * Events read. Both bounds are optional and always RFC 3339 (the backend
 * rejects bare `YYYY-MM-DD`); callers convert local day ranges with
 * `toEventRange`. The productivity Eventos section reads the **unbounded**
 * owned list (``useEvents(null, null)``) so its `VENCIDOS` pill is a real
 * filter result instead of a structural zero — which means that list grows
 * with the user's whole event history, because the backend applies no bound
 * and no `LIMIT` (`backend/src/routes/events.rs`, `LIST_EVENTS_SQL`). The
 * calendar still sends both grid bounds. A server-side bound would be the
 * proper fix and is tracked as a follow-up, not done here.
 */
export function useEvents(from: string | null, to: string | null) {
  const key = eventsKey(from, to);
  return useSWR<EventWire[]>(key, () => apiGet<EventWire[]>(`/events${eventsQuery(from, to)}`), config);
}

export function notesSearchKey(query: string): string {
  return query ? `productivity/notes-search?q=${encodeURIComponent(query)}` : "productivity/notes-search";
}

export function useNotesSearch(query: string) {
  const key = notesSearchKey(query);
  return useSWR<NoteWire[]>(
    key,
    () => apiGet<NoteWire[]>(query ? `/notes/search?q=${encodeURIComponent(query)}&shape=brief` : "/notes/search?shape=brief"),
    config,
  );
}

/**
 * POST a log for any `date` (`YYYY-MM-DD`); when the log already exists (409)
 * PATCH the same date instead, so a repeated tap updates rather than errors.
 */
async function logHabitStatus(habitId: string, date: string, status: HabitLogStatus): Promise<void> {
  const res = await apiFetch(`/habits/${habitId}/logs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ log_date: date, status }),
  });
  if (res.ok) return;
  if (res.status === 409) {
    const patch = await apiFetch(`/habits/${habitId}/logs/${date}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    if (!patch.ok) throw await toApiError(patch);
    return;
  }
  throw await toApiError(res);
}

/** Log today's status for a habit (`POST` with 409 -> `PATCH` fallback). */
export async function logHabitToday(
  habitId: string,
  status: HabitLogStatus,
  today: string,
): Promise<void> {
  await logHabitStatus(habitId, today, status);
}

/** Delete one habit log for a date (`DELETE /habits/{id}/logs/{date}`). Idempotent upstream (204). */
export function deleteHabitLog(habitId: string, date: string): Promise<void> {
  return apiDelete(`/habits/${habitId}/logs/${date}`);
}

/**
 * Toggle a habit log for any date: when it is currently done the log is
 * deleted, otherwise it is marked done through the POST/409-PATCH helper.
 */
export async function toggleHabitLog(habitId: string, date: string, currentlyDone: boolean): Promise<void> {
  if (currentlyDone) {
    await deleteHabitLog(habitId, date);
    return;
  }
  await logHabitStatus(habitId, date, "done");
}

/** Toggle a task between `completed` and `pending` (reopen). */
export async function patchTaskStatus(taskId: string, status: string): Promise<TaskWire> {
  const res = await apiFetch(`/tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as TaskWire;
}

/* -- S2 (Hoy accionable): CRUD mínimo sobre apiPost/apiDelete/apiFetch -- */


function stripEmptyStrings<T extends Record<string, unknown>>(input: T): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    body[key] = value;
  }
  return body;
}

export interface CreateTaskInput {
  title: string;
  description?: string | null;
  priority?: string;
  status?: string;
  due_date?: string | null;
  goal_id?: string | null;
  sort_order?: number;
}

export type UpdateTaskInput = Partial<CreateTaskInput>;

/** Create a task (`POST /tasks`). Title is required; goal travels as id. */
export function createTask(input: CreateTaskInput): Promise<TaskWire> {
  return apiPost<TaskWire>("/tasks", stripEmptyStrings({ ...input }));
}

/** Patch a task (`PATCH /tasks/{id}`). Rejects empty patches upstream (422). */
export async function updateTask(taskId: string, patch: UpdateTaskInput): Promise<TaskWire> {
  const res = await apiFetch(`/tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stripEmptyStrings({ ...patch })),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as TaskWire;
}

/** Delete a task (`DELETE /tasks/{id}`). */
export function deleteTask(taskId: string): Promise<void> {
  return apiDelete(`/tasks/${taskId}`);
}

export interface CreateEventInput {
  title: string;
  description?: string | null;
  kind?: string;
  starts_at: string;
  ends_at?: string | null;
  all_day?: boolean;
  location?: string | null;
}

export type UpdateEventInput = Partial<CreateEventInput>;

/** Create an event (`POST /events`). `starts_at` must be RFC 3339. */
export function createEvent(input: CreateEventInput): Promise<EventWire> {
  return apiPost<EventWire>("/events", stripEmptyStrings({ ...input }));
}

/** Patch an event (`PATCH /events/{id}`). */
export async function updateEvent(eventId: string, patch: UpdateEventInput): Promise<EventWire> {
  const res = await apiFetch(`/events/${eventId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stripEmptyStrings({ ...patch })),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as EventWire;
}

/** Delete an event (`DELETE /events/{id}`). */
export function deleteEvent(eventId: string): Promise<void> {
  return apiDelete(`/events/${eventId}`);
}

export interface CreateNoteInput {
  title: string;
  body?: string | null;
  is_pinned?: boolean;
}

export type UpdateNoteInput = Partial<CreateNoteInput>;

/** Create a note (`POST /notes`). */
export function createNote(input: CreateNoteInput): Promise<NoteWire> {
  return apiPost<NoteWire>("/notes", stripEmptyStrings({ ...input }));
}

/** Patch a note (`PATCH /notes/{id}`) — also backs pin/unpin. */
export async function updateNote(noteId: string, patch: UpdateNoteInput): Promise<NoteWire> {
  const res = await apiFetch(`/notes/${noteId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stripEmptyStrings({ ...patch })),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as NoteWire;
}

/** Delete a note (`DELETE /notes/{id}`). */
export function deleteNote(noteId: string): Promise<void> {
  return apiDelete(`/notes/${noteId}`);
}

export interface CreateGoalInput {
  name: string;
  description?: string | null;
  area: string;
  start_date?: string;
  due_date?: string | null;
  status?: string;
  color?: string | null;
}

export type UpdateGoalInput = Partial<CreateGoalInput>;

/** Create a goal (`POST /goals`). `area` picks the category by name; an
 * omitted `start_date` defaults to the Bogotá business day. */
export function createGoal(input: CreateGoalInput): Promise<GoalWire> {
  const startDate = input.start_date?.trim() || todayInBogota();
  return apiPost<GoalWire>("/goals", stripEmptyStrings({ ...input, start_date: startDate }));
}

/** Patch a goal (`PATCH /goals/{id}`). Never sends trigger-owned `progress`. */
export async function updateGoal(goalId: string, patch: UpdateGoalInput): Promise<GoalWire> {
  const res = await apiFetch(`/goals/${goalId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stripEmptyStrings({ ...patch })),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as GoalWire;
}

/** Delete a goal (`DELETE /goals/{id}`). */
export function deleteGoal(goalId: string): Promise<void> {
  return apiDelete(`/goals/${goalId}`);
}

export type HabitDirection = "build" | "maintain" | "reduce" | "quit";
export type HabitFrequency = "daily" | "weekly" | "monthly" | "custom";

export interface CreateHabitInput {
  name: string;
  direction: HabitDirection;
  frequency?: HabitFrequency;
  days_of_week?: number[];
  target_per_period?: string;
  start_date?: string;
  end_date?: string;
  category_id?: string;
  category?: string;
  short_label?: string;
  color?: string;
  icon?: string;
  description?: string;
}

export interface HabitWire {
  id: string;
  name: string;
  direction: string;
  frequency: string;
  days_of_week: number[];
  start_date: string;
  end_date: string | null;
  category: string | null;
  short_label: string | null;
  color: string | null;
  icon: string | null;
  is_archived: boolean;
}

/**
 * Create a habit (`POST /habits`). Mirrors `createGoal`: empty strings are
 * stripped, `ApiError` (409 duplicate, 422 validation) surfaces to the
 * caller. Callers revalidate the canonical `HABITS_TODAY_KEY`, which the
 * dashboard «Hoy» widget and the shell rail count share (one cache entry).
 */
export function createHabit(input: CreateHabitInput): Promise<HabitWire> {
  return apiPost<HabitWire>("/habits", stripEmptyStrings({ ...input }));
}

/** Archive or restore a habit (`PATCH /habits/{id}`) and return the updated row. */
export async function archiveHabit(habitId: string, archived: boolean): Promise<HabitWire> {
  const res = await apiFetch(`/habits/${habitId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ is_archived: archived }),
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as HabitWire;
}
