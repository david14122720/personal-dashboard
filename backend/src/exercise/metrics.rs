//! Single source of truth for every derived exercise number.
//!
//! The context endpoint, the stats endpoint and the history endpoints all read
//! their derived figures from this module (and its pure helper functions), so
//! the UI and MCP can never disagree. All functions are pure over the raw rows
//! loaded by [`load_metrics_data`] — deterministic and easy to unit-test.
//!
//! ## Metric semantics (documented contract)
//!
//! * **Dates / windows**: all calendar logic is America/Bogota (UTC-05:00). A
//!   session belongs to the Bogota date of its `started_at`. Rolling windows
//!   are inclusive `N`-day windows ending today: `7d = [today-6, today]`,
//!   `30d = [today-29, today]`. The "this week" fields use the current ISO
//!   week (Monday-Sunday).
//! * **Finished sessions only**: volume, effort, muscle history, variety and
//!   progression only use sessions with `ended_at IS NOT NULL`. Skipped
//!   routines never create a session or set_log, so they never appear in
//!   muscle/history data.
//! * **Quick complete**: a quick-complete session snapshots the planned sets
//!   as set_logs and is flagged `quick_complete = true`. It counts in volume
//!   (sets/muscles/variety/progression) exactly like a detailed session, and the
//!   flag lets the agent know there is no real per-set detail. Its minutes use
//!   the real `duration_seconds` when present, otherwise the routine's planned
//!   minutes as the "count the plan as done" fallback.
//! * **Adherence**: planned = every non-template routine whose date falls in the
//!   due window (done + skipped + still planned/in_progress). Completed = status
//!   `done`. Skipped = status `skipped`. Percent = `round(completed / planned *
//!   100)`, 0 when no routine was planned. Skipped routines count in adherence
//!   (they are planned and reduce the percentage) but never in muscle history.
//! * **Streaks**: consecutive scheduled routines marked `done`. Days with no
//!   routine are rest days and are neutral (they never break a streak). A
//!   skipped routine or a past routine still planned/in_progress breaks it;
//!   today's still-pending planned/in_progress routine does not break the
//!   streak yet and is not counted until completed.
//! * **Muscle volume**: one set_log contributes 1 set to each muscle in
//!   `primary_muscles` and 1 set to each muscle in `secondary_muscles` that is
//!   not already primary (union). `primary_sets` / `secondary_sets` break that
//!   down; `reps`, `duration_seconds` and `weight_volume` sum the same logs.
//! * **Streak/muscle "days since"**: difference in Bogota calendar days from
//!   the last finished session that included the muscle to today.
//! * **Variety**: distinct exercise keys in 14/30 days (`exercise_id` when the
//!   snapshot has one, otherwise the lowercased exercise name). `top_repeated`
//!   covers the requested stats range; `stale` lists exercises ever performed
//!   whose last use is at least 14 days ago.
//! * **Progression**: per exercise key, best set ranking is
//!   `(weight DESC, reps DESC, duration_seconds DESC)`; trend compares the best
//!   sets of the latest two sessions (weight if either has weight, else reps if
//!   either has reps, else duration).
//! * **Effort**: averages are over finished sessions with that value in the
//!   window (rounded to 1 decimal). Trend compares the last up to 3 values
//!   against the preceding up to 3 values; an absolute delta under 0.25 is
//!   `flat`. `avg_*_last_3` are the raw averages used by the hint rules.
//! * **Actual vs planned duration**: compares finished sessions in the range
//!   that have both a real `duration_seconds` and a linked workout with
//!   `planned_minutes` (falling back to `estimated_minutes`). Quick-complete
//!   sessions without a real duration are excluded from that comparison.
//! * **Balance**: `by_muscle_group` counts primary-muscle hits per set (sets
//!   with no primary muscles go to `unknown`); `by_force` counts sets per
//!   catalog `force` value (`push`/`pull`/`static`/`unknown`).
//! * **Hints**: short rule-based Spanish signals only; they never take an
//!   action and the agent decides. Rules: incomplete profile, muscles not
//!   worked >= 5 days, last-3-session RPE >= 8, last-3-session energy <= 2,
//!   discomforts in the last 7 days, and two consecutive 7-day windows at 100%
//!   adherence.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::{DateTime, NaiveDate, Utc};
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::dates::{add_days, bogota_date_of, week_bounds, window_from};

const METRICS_WORKOUTS_SQL: &str = "SELECT id, date, status::text AS status, planned_minutes, estimated_minutes FROM workouts WHERE user_id=$1 AND NOT is_template ORDER BY date ASC NULLS LAST, created_at ASC";
const METRICS_SESSIONS_SQL: &str = "SELECT id, workout_id, started_at, ended_at, duration_seconds, rpe, energy, discomfort, quick_complete FROM workout_sessions WHERE user_id=$1 ORDER BY started_at ASC, id ASC";
const METRICS_SET_LOGS_SQL: &str = "SELECT sl.session_id, sl.exercise_id, sl.exercise_name, sl.primary_muscles, sl.secondary_muscles, sl.reps, sl.duration_seconds, sl.weight FROM set_logs sl JOIN workout_sessions s ON s.id=sl.session_id WHERE s.user_id=$1 ORDER BY s.started_at ASC, sl.created_at ASC, sl.set_number ASC";
const METRICS_FORCE_SQL: &str = "SELECT id, force FROM exercise_catalog WHERE force IS NOT NULL AND ((source='free-exercise-db' AND user_id IS NULL) OR (source='custom' AND user_id=$1))";
const METRICS_KNOWN_MUSCLES_SQL: &str = "SELECT DISTINCT m FROM (SELECT unnest(primary_muscles || secondary_muscles) AS m FROM exercise_catalog WHERE active AND ((source='free-exercise-db' AND user_id IS NULL) OR (source='custom' AND user_id=$1))) u ORDER BY m";

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RawWorkout {
    pub id: Uuid,
    pub date: Option<NaiveDate>,
    pub status: String,
    pub planned_minutes: Option<i16>,
    pub estimated_minutes: Option<i16>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RawSession {
    pub id: Uuid,
    pub workout_id: Option<Uuid>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_seconds: Option<i32>,
    pub rpe: Option<i16>,
    pub energy: Option<i16>,
    pub discomfort: Option<String>,
    pub quick_complete: bool,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RawSetLog {
    pub session_id: Uuid,
    pub exercise_id: Option<String>,
    pub exercise_name: String,
    pub primary_muscles: Vec<String>,
    pub secondary_muscles: Vec<String>,
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub weight: Option<Decimal>,
}

#[derive(Debug, Clone)]
pub struct MetricsData {
    pub workouts: Vec<RawWorkout>,
    pub sessions: Vec<RawSession>,
    pub set_logs: Vec<RawSetLog>,
    pub exercise_force: BTreeMap<String, String>,
    pub known_muscles: Vec<String>,
}

/// Load every raw row needed by the metrics service for one user. Personal
/// dataset sizes are small; loading once per request keeps the SQL simple and
/// all derived math in one testable pure layer.
pub async fn load_metrics_data(pool: &PgPool, user_id: Uuid) -> Result<MetricsData, AppError> {
    let (workouts, sessions, set_logs, force_rows, known_muscles) = tokio::try_join!(
        async {
            sqlx::query_as::<_, RawWorkout>(METRICS_WORKOUTS_SQL)
                .bind(user_id)
                .fetch_all(pool)
                .await
                .map_err(|_| AppError::Internal)
        },
        async {
            sqlx::query_as::<_, RawSession>(METRICS_SESSIONS_SQL)
                .bind(user_id)
                .fetch_all(pool)
                .await
                .map_err(|_| AppError::Internal)
        },
        async {
            sqlx::query_as::<_, RawSetLog>(METRICS_SET_LOGS_SQL)
                .bind(user_id)
                .fetch_all(pool)
                .await
                .map_err(|_| AppError::Internal)
        },
        async {
            sqlx::query_as::<_, (String, String)>(METRICS_FORCE_SQL)
                .bind(user_id)
                .fetch_all(pool)
                .await
                .map_err(|_| AppError::Internal)
        },
        async {
            sqlx::query_scalar::<_, String>(METRICS_KNOWN_MUSCLES_SQL)
                .bind(user_id)
                .fetch_all(pool)
                .await
                .map_err(|_| AppError::Internal)
        },
    )?;
    let exercise_force = force_rows.into_iter().collect();
    Ok(MetricsData {
        workouts,
        sessions,
        set_logs,
        exercise_force,
        known_muscles,
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct WindowAdherence {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub planned: i64,
    pub completed: i64,
    pub skipped: i64,
    pub percent: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AdherenceSummary {
    pub week_percent: i64,
    pub week_planned: i64,
    pub week_completed: i64,
    pub week_skipped: i64,
    pub current_streak_days: i64,
    pub best_streak_days: i64,
    pub minutes_this_week: f64,
    pub week_start: NaiveDate,
    pub week_end: NaiveDate,
    pub hint: Option<String>,
    pub days_7: WindowAdherence,
    pub days_30: WindowAdherence,
}

#[derive(Debug, Clone, Serialize)]
pub struct LastDoneByExercise {
    pub exercise_id: Option<String>,
    pub exercise_name: String,
    pub last_done: NaiveDate,
    pub days_since: i64,
    pub count_30d: i64,
    pub sets_30d: i64,
    pub total_sessions: i64,
    pub total_sets: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MuscleStatusEntry {
    pub days_since_last: Option<i64>,
    pub last_worked_on: Option<NaiveDate>,
    pub volume_7d: i64,
    pub volume_30d: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MuscleVolume {
    pub sets: i64,
    pub primary_sets: i64,
    pub secondary_sets: i64,
    pub reps: i64,
    pub duration_seconds: i64,
    pub weight_volume: Decimal,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct SetSnapshot {
    pub reps: Option<i16>,
    pub duration_seconds: Option<i32>,
    pub weight: Option<Decimal>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionBest {
    pub session_id: Uuid,
    pub date: NaiveDate,
    pub best_set: SetSnapshot,
    pub total_sets: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExerciseProgression {
    pub exercise_id: Option<String>,
    pub exercise_name: String,
    pub last_done: NaiveDate,
    pub last_session_id: Uuid,
    pub total_sessions: i64,
    pub total_sets: i64,
    pub best_set: SetSnapshot,
    pub trend: String,
    pub trend_metric: String,
    pub latest_session: SessionBest,
    pub previous_session: Option<SessionBest>,
    pub reps_delta: Option<i32>,
    pub duration_delta: Option<i32>,
    pub weight_delta: Option<Decimal>,
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Exercise identity used by variety/progression/last-done: the snapshot
/// `exercise_id` when present, otherwise the lowercased snapshot name.
pub fn exercise_key(exercise_id: Option<&str>, exercise_name: &str) -> String {
    match exercise_id {
        Some(id) => format!("id:{id}"),
        None => format!("name:{}", exercise_name.trim().to_lowercase()),
    }
}

fn session_date(session: &RawSession) -> NaiveDate {
    bogota_date_of(session.started_at)
}

fn finished_sessions(data: &MetricsData) -> Vec<&RawSession> {
    data.sessions
        .iter()
        .filter(|session| session.ended_at.is_some())
        .collect()
}

fn workout_map(data: &MetricsData) -> HashMap<Uuid, &RawWorkout> {
    data.workouts
        .iter()
        .filter(|workout| workout.date.is_some())
        .map(|workout| (workout.id, workout))
        .collect()
}

/// Minutes credited to a finished session. Real duration wins; when a
/// quick-complete session has no real duration, the plan counts as done.
pub fn session_minutes(session: &RawSession, workouts: &HashMap<Uuid, &RawWorkout>) -> f64 {
    if let Some(seconds) = session.duration_seconds {
        return f64::from(seconds.max(0)) / 60.0;
    }
    if session.quick_complete {
        if let Some(workout) = session.workout_id.and_then(|id| workouts.get(&id)) {
            return f64::from(
                workout
                    .planned_minutes
                    .or(workout.estimated_minutes)
                    .unwrap_or(0),
            );
        }
    }
    0.0
}

fn minutes_in_window(
    data: &MetricsData,
    from: NaiveDate,
    to: NaiveDate,
) -> f64 {
    let workouts = workout_map(data);
    let total: f64 = finished_sessions(data)
        .into_iter()
        .filter(|session| {
            let date = session_date(session);
            date >= from && date <= to
        })
        .map(|session| session_minutes(session, &workouts))
        .sum();
    round1(total)
}

pub fn compute_window_adherence(
    workouts: &[RawWorkout],
    from: NaiveDate,
    to: NaiveDate,
) -> WindowAdherence {
    let mut planned = 0i64;
    let mut completed = 0i64;
    let mut skipped = 0i64;
    for workout in workouts {
        let Some(date) = workout.date else {
            continue;
        };
        if date < from || date > to {
            continue;
        }
        planned += 1;
        match workout.status.as_str() {
            "done" => completed += 1,
            "skipped" => skipped += 1,
            _ => {}
        }
    }
    let percent = if planned == 0 {
        0
    } else {
        ((completed as f64 / planned as f64) * 100.0).round() as i64
    };
    WindowAdherence {
        from,
        to,
        planned,
        completed,
        skipped,
        percent,
    }
}

/// Current and best streak in consecutive scheduled `done` routines. Rest
/// days (calendar days without a routine) are neutral and never break a streak.
pub fn compute_streak(workouts: &[RawWorkout], today: NaiveDate) -> (i64, i64) {
    let mut by_date: BTreeMap<NaiveDate, String> = BTreeMap::new();
    for workout in workouts {
        if let Some(date) = workout.date {
            if date <= today {
                by_date.insert(date, workout.status.clone());
            }
        }
    }
    let mut best = 0i64;
    let mut run = 0i64;
    for status in by_date.values() {
        if status == "done" {
            run += 1;
            if run > best {
                best = run;
            }
        } else {
            run = 0;
        }
    }
    let mut current = 0i64;
    for (date, status) in by_date.iter().rev() {
        if *date == today && (status == "planned" || status == "in_progress") {
            // Today's routine is not due-missed until the day is over.
            continue;
        }
        if status == "done" {
            current += 1;
        } else {
            break;
        }
    }
    (current, best)
}

pub fn compute_adherence_summary(data: &MetricsData, today: NaiveDate) -> AdherenceSummary {
    let (week_start, week_end) = week_bounds(today);
    let week = compute_window_adherence(&data.workouts, week_start, today);
    let days_7 = compute_window_adherence(&data.workouts, window_from(today, 7), today);
    let days_30 = compute_window_adherence(&data.workouts, window_from(today, 30), today);
    let (current_streak_days, best_streak_days) = compute_streak(&data.workouts, today);
    let minutes_this_week = minutes_in_window(data, week_start, week_end);
    AdherenceSummary {
        week_percent: week.percent,
        week_planned: week.planned,
        week_completed: week.completed,
        week_skipped: week.skipped,
        current_streak_days,
        best_streak_days,
        minutes_this_week,
        week_start,
        week_end,
        hint: None,
        days_7,
        days_30,
    }
}

fn log_muscles(log: &RawSetLog) -> Vec<(String, bool)> {
    let mut primary: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for muscle in &log.primary_muscles {
        let token = muscle.trim().to_lowercase();
        if !token.is_empty() && primary.insert(token.clone()) {
            out.push((token, true));
        }
    }
    for muscle in &log.secondary_muscles {
        let token = muscle.trim().to_lowercase();
        if !token.is_empty() && primary.insert(token.clone()) {
            out.push((token, false));
        }
    }
    out
}

pub fn compute_muscle_volume(
    data: &MetricsData,
    from: NaiveDate,
    to: NaiveDate,
) -> BTreeMap<String, MuscleVolume> {
    let finished: HashMap<Uuid, &RawSession> = finished_sessions(data)
        .into_iter()
        .map(|session| (session.id, session))
        .collect();
    let mut volumes: BTreeMap<String, MuscleVolume> = BTreeMap::new();
    for log in &data.set_logs {
        let Some(session) = finished.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        if date < from || date > to {
            continue;
        }
        for (muscle, is_primary) in log_muscles(log) {
            let entry = volumes.entry(muscle).or_insert_with(|| MuscleVolume {
                sets: 0,
                primary_sets: 0,
                secondary_sets: 0,
                reps: 0,
                duration_seconds: 0,
                weight_volume: Decimal::ZERO,
            });
            entry.sets += 1;
            if is_primary {
                entry.primary_sets += 1;
            } else {
                entry.secondary_sets += 1;
            }
            if let Some(reps) = log.reps {
                entry.reps += i64::from(reps);
                if let Some(weight) = log.weight {
                    entry.weight_volume += weight * Decimal::from(reps);
                }
            }
            if let Some(seconds) = log.duration_seconds {
                entry.duration_seconds += i64::from(seconds);
            }
        }
    }
    volumes
}

pub fn compute_muscle_status(
    data: &MetricsData,
    today: NaiveDate,
) -> BTreeMap<String, MuscleStatusEntry> {
    let finished: HashMap<Uuid, &RawSession> = finished_sessions(data)
        .into_iter()
        .map(|session| (session.id, session))
        .collect();
    let mut last_worked: BTreeMap<String, NaiveDate> = BTreeMap::new();
    let mut all_muscles: BTreeSet<String> = data.known_muscles.iter().cloned().collect();
    for log in &data.set_logs {
        let Some(session) = finished.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        for (muscle, _) in log_muscles(log) {
            all_muscles.insert(muscle.clone());
            let entry = last_worked
                .entry(muscle)
                .or_insert(date);
            if date > *entry {
                *entry = date;
            }
        }
    }
    let vol_7 = compute_muscle_volume(data, window_from(today, 7), today);
    let vol_30 = compute_muscle_volume(data, window_from(today, 30), today);
    let mut out = BTreeMap::new();
    for muscle in all_muscles {
        let last = last_worked.get(&muscle).copied();
        let days_since_last = last.map(|date| (today - date).num_days().max(0));
        out.insert(
            muscle.clone(),
            MuscleStatusEntry {
                days_since_last,
                last_worked_on: last,
                volume_7d: vol_7.get(&muscle).map(|v| v.sets).unwrap_or(0),
                volume_30d: vol_30.get(&muscle).map(|v| v.sets).unwrap_or(0),
            },
        );
    }
    out
}

#[derive(Debug, Default)]
struct ExerciseAgg {
    exercise_id: Option<String>,
    exercise_name: String,
    last_done: Option<NaiveDate>,
    last_started_at: Option<DateTime<Utc>>,
    sessions_30d: HashSet<Uuid>,
    sets_30d: i64,
    all_sessions: HashSet<Uuid>,
    total_sets: i64,
}

pub fn compute_last_done_by_exercise(
    data: &MetricsData,
    today: NaiveDate,
) -> Vec<LastDoneByExercise> {
    let finished: HashMap<Uuid, &RawSession> = finished_sessions(data)
        .into_iter()
        .map(|session| (session.id, session))
        .collect();
    let fresh_from = window_from(today, 30);
    let mut groups: HashMap<String, ExerciseAgg> = HashMap::new();
    for log in &data.set_logs {
        let Some(session) = finished.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        let key = exercise_key(log.exercise_id.as_deref(), &log.exercise_name);
        let agg = groups.entry(key).or_default();
        agg.exercise_id = log.exercise_id.clone();
        agg.all_sessions.insert(session.id);
        agg.total_sets += 1;
        if date >= fresh_from && date <= today {
            agg.sessions_30d.insert(session.id);
            agg.sets_30d += 1;
        }
        let newer = match (agg.last_done, agg.last_started_at) {
            (None, _) => true,
            (Some(last), Some(last_started)) => {
                date > last || (date == last && session.started_at >= last_started)
            }
            (Some(last), None) => date >= last,
        };
        if newer {
            agg.last_done = Some(date);
            agg.last_started_at = Some(session.started_at);
            agg.exercise_name = log.exercise_name.clone();
            agg.exercise_id = log.exercise_id.clone();
        }
    }
    let mut out: Vec<LastDoneByExercise> = groups
        .into_values()
        .filter_map(|agg| {
            let last_done = agg.last_done?;
            Some(LastDoneByExercise {
                exercise_id: agg.exercise_id,
                exercise_name: agg.exercise_name,
                last_done,
                days_since: (today - last_done).num_days().max(0),
                count_30d: agg.sessions_30d.len() as i64,
                sets_30d: agg.sets_30d,
                total_sessions: agg.all_sessions.len() as i64,
                total_sets: agg.total_sets,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        b.last_done
            .cmp(&a.last_done)
            .then_with(|| a.exercise_name.cmp(&b.exercise_name))
    });
    out
}

// ---------------------------------------------------------------------------
// Best-set / progression helpers (shared with history endpoints)
// ---------------------------------------------------------------------------

pub fn compare_snapshots(a: &SetSnapshot, b: &SetSnapshot) -> Ordering {
    let weight_order = match (&a.weight, &b.weight) {
        (Some(x), Some(y)) => x.cmp(y),
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (None, None) => Ordering::Equal,
    };
    weight_order
        .then_with(|| {
            a.reps
                .unwrap_or(0)
                .cmp(&b.reps.unwrap_or(0))
        })
        .then_with(|| {
            a.duration_seconds
                .unwrap_or(0)
                .cmp(&b.duration_seconds.unwrap_or(0))
        })
}

/// Pick the best set from `(reps, duration_seconds, weight)` triples using the
/// documented ranking `(weight DESC, reps DESC, duration_seconds DESC)`.
pub fn best_set_snapshot<I>(sets: I) -> Option<SetSnapshot>
where
    I: IntoIterator<Item = (Option<i16>, Option<i32>, Option<Decimal>)>,
{
    let mut best: Option<SetSnapshot> = None;
    for (reps, duration_seconds, weight) in sets {
        let candidate = SetSnapshot {
            reps,
            duration_seconds,
            weight,
        };
        match &best {
            Some(current) if compare_snapshots(&candidate, current) != Ordering::Greater => {}
            _ => best = Some(candidate),
        }
    }
    best
}

type ExerciseLogGroups<'a> =
    HashMap<String, (Option<String>, String, HashMap<Uuid, Vec<&'a RawSetLog>>)>;
type RepeatedAgg = (
    Option<String>,
    String,
    HashSet<Uuid>,
    i64,
    NaiveDate,
    DateTime<Utc>,
);

pub fn compute_progression(data: &MetricsData, _today: NaiveDate) -> Vec<ExerciseProgression> {
    let finished: HashMap<Uuid, &RawSession> = finished_sessions(data)
        .into_iter()
        .map(|session| (session.id, session))
        .collect();
    let mut groups: ExerciseLogGroups<'_> = HashMap::new();
    for log in &data.set_logs {
        if !finished.contains_key(&log.session_id) {
            continue;
        }
        let key = exercise_key(log.exercise_id.as_deref(), &log.exercise_name);
        let entry = groups.entry(key).or_insert_with(|| {
            (
                log.exercise_id.clone(),
                log.exercise_name.clone(),
                HashMap::new(),
            )
        });
        entry.2.entry(log.session_id).or_default().push(log);
    }
    let mut out = Vec::new();
    for (mut exercise_id, mut exercise_name, by_session) in groups.into_values() {
        let mut session_ids: Vec<Uuid> = by_session.keys().copied().collect();
        session_ids.sort_by_key(|id| {
            let session = finished.get(id).expect("finished session");
            (session.started_at, *id)
        });
        let mut session_bests: Vec<SessionBest> = Vec::new();
        let mut all_snapshots: Vec<SetSnapshot> = Vec::new();
        let mut total_sets = 0i64;
        for session_id in &session_ids {
            let logs = &by_session[session_id];
            if let Some(last_log) = logs.last() {
                exercise_name = last_log.exercise_name.clone();
                exercise_id = last_log.exercise_id.clone();
            }
            let session = finished.get(session_id).expect("finished session");
            let snapshots: Vec<SetSnapshot> = logs
                .iter()
                .map(|log| SetSnapshot {
                    reps: log.reps,
                    duration_seconds: log.duration_seconds,
                    weight: log.weight,
                })
                .collect();
            let best = best_set_snapshot(
                snapshots
                    .iter()
                    .map(|s| (s.reps, s.duration_seconds, s.weight)),
            )
            .expect("completed set log with reps or duration");
            all_snapshots.push(best.clone());
            total_sets += logs.len() as i64;
            session_bests.push(SessionBest {
                session_id: *session_id,
                date: session_date(session),
                best_set: best,
                total_sets: logs.len() as i64,
            });
        }
        let Some(latest) = session_bests.last().cloned() else {
            continue;
        };
        let best_set = best_set_snapshot(
            all_snapshots
                .iter()
                .map(|s| (s.reps, s.duration_seconds, s.weight)),
        )
        .unwrap_or_else(|| latest.best_set.clone());
        let (trend, trend_metric, previous_session, reps_delta, duration_delta, weight_delta) =
            if session_bests.len() < 2 {
                (
                    "insufficient_data".to_string(),
                    "none".to_string(),
                    None,
                    None,
                    None,
                    None,
                )
            } else {
                let previous = session_bests[session_bests.len() - 2].clone();
                let last_set = &latest.best_set;
                let prev_set = &previous.best_set;
                let metric = if last_set.weight.is_some() || prev_set.weight.is_some() {
                    "weight"
                } else if last_set.reps.is_some() || prev_set.reps.is_some() {
                    "reps"
                } else {
                    "duration_seconds"
                };
                let trend = match metric {
                    "weight" => compare_numbers(
                        last_set.weight.unwrap_or(Decimal::ZERO),
                        prev_set.weight.unwrap_or(Decimal::ZERO),
                    ),
                    "reps" => compare_numbers(
                        Decimal::from(last_set.reps.unwrap_or(0)),
                        Decimal::from(prev_set.reps.unwrap_or(0)),
                    ),
                    _ => compare_numbers(
                        Decimal::from(last_set.duration_seconds.unwrap_or(0)),
                        Decimal::from(prev_set.duration_seconds.unwrap_or(0)),
                    ),
                };
                let weight_delta = match (last_set.weight, prev_set.weight) {
                    (Some(a), Some(b)) => Some(a - b),
                    _ => None,
                };
                let reps_delta = match (last_set.reps, prev_set.reps) {
                    (Some(a), Some(b)) => Some(i32::from(a) - i32::from(b)),
                    _ => None,
                };
                let duration_delta = match (last_set.duration_seconds, prev_set.duration_seconds) {
                    (Some(a), Some(b)) => Some(a - b),
                    _ => None,
                };
                (
                    trend.to_string(),
                    metric.to_string(),
                    Some(previous),
                    reps_delta,
                    duration_delta,
                    weight_delta,
                )
            };
        out.push(ExerciseProgression {
            exercise_id,
            exercise_name,
            last_done: latest.date,
            last_session_id: latest.session_id,
            total_sessions: session_bests.len() as i64,
            total_sets,
            best_set,
            trend,
            trend_metric,
            latest_session: latest,
            previous_session,
            reps_delta,
            duration_delta,
            weight_delta,
        });
    }
    out.sort_by(|a, b| {
        b.last_done
            .cmp(&a.last_done)
            .then_with(|| a.exercise_name.cmp(&b.exercise_name))
    });
    out
}

fn compare_numbers(latest: Decimal, previous: Decimal) -> &'static str {
    if latest > previous {
        "up"
    } else if latest < previous {
        "down"
    } else {
        "flat"
    }
}

// ---------------------------------------------------------------------------
// Effort / hints / stats
// ---------------------------------------------------------------------------

fn average(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        None
    } else {
        Some(round1(values.iter().sum::<f64>() / values.len() as f64))
    }
}

fn average_sessions_in_window(
    sessions: &[&RawSession],
    from: NaiveDate,
    to: NaiveDate,
    pickup: impl Fn(&RawSession) -> Option<i16>,
) -> Option<f64> {
    let values: Vec<f64> = sessions
        .iter()
        .filter(|s| {
            let date = session_date(s);
            date >= from && date <= to
        })
        .filter_map(|s| pickup(s).map(f64::from))
        .collect();
    average(&values)
}

fn trend_from_series(values: &[f64]) -> &'static str {
    if values.len() < 2 {
        return "insufficient_data";
    }
    let recent_n = values.len().saturating_sub(1).min(3);
    let split = values.len() - recent_n;
    let recent = &values[split..];
    let previous = &values[split.saturating_sub(3)..split];
    if previous.is_empty() {
        return "insufficient_data";
    }
    let recent_avg = recent.iter().sum::<f64>() / recent.len() as f64;
    let previous_avg = previous.iter().sum::<f64>() / previous.len() as f64;
    let delta = recent_avg - previous_avg;
    if delta > 0.25 {
        "up"
    } else if delta < -0.25 {
        "down"
    } else {
        "flat"
    }
}

pub fn muscle_es(token: &str) -> String {
    match token {
        "abdominals" => "abdominales",
        "abductors" => "abductores",
        "adductors" => "aductores",
        "biceps" => "bíceps",
        "calves" => "gemelos",
        "chest" => "pecho",
        "forearms" => "antebrazos",
        "glutes" => "glúteos",
        "hamstrings" => "isquiotibiales",
        "lats" => "dorsales",
        "lower back" => "zona lumbar",
        "middle back" => "espalda media",
        "neck" => "cuello",
        "quadriceps" => "cuádriceps",
        "shoulders" => "hombros",
        "traps" => "trapecios",
        "triceps" => "tríceps",
        other => other,
    }
    .to_string()
}

pub fn compute_hints(data: &MetricsData, today: NaiveDate, profile_complete: bool) -> Vec<String> {
    let mut hints: Vec<String> = Vec::new();
    if !profile_complete {
        hints.push(
            "Perfil incompleto: completa altura, peso, fecha de nacimiento y sexo o TMB manual antes de planificar"
                .to_string(),
        );
    }
    let muscle_status = compute_muscle_status(data, today);
    let mut neglected: Vec<(i64, String)> = muscle_status
        .iter()
        .filter_map(|(muscle, status)| {
            let days = status.days_since_last?;
            if days >= 5 {
                Some((days, muscle.clone()))
            } else {
                None
            }
        })
        .collect();
    neglected.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for (days, muscle) in neglected.into_iter().take(2) {
        let label = muscle_es(&muscle);
        let unit = if days == 1 { "día" } else { "días" };
        hints.push(format!("{label} sin trabajar hace {days} {unit}"));
    }

    let finished = finished_sessions(data);
    let rpe_values: Vec<(DateTime<Utc>, f64)> = finished
        .iter()
        .filter_map(|s| s.rpe.map(|rpe| (s.started_at, f64::from(rpe))))
        .collect();
    if !rpe_values.is_empty() {
        let mut last: Vec<&(DateTime<Utc>, f64)> = rpe_values.iter().rev().take(3).collect();
        last.reverse();
        let avg = last.iter().map(|(_, v)| *v).sum::<f64>() / last.len() as f64;
        if avg >= 8.0 {
            hints.push("RPE promedio ≥8 en las últimas 3 sesiones".to_string());
        }
    }
    let energy_values: Vec<(DateTime<Utc>, f64)> = finished
        .iter()
        .filter_map(|s| s.energy.map(|energy| (s.started_at, f64::from(energy))))
        .collect();
    if !energy_values.is_empty() {
        let mut last: Vec<&(DateTime<Utc>, f64)> = energy_values.iter().rev().take(3).collect();
        last.reverse();
        let avg = last.iter().map(|(_, v)| *v).sum::<f64>() / last.len() as f64;
        if avg <= 2.0 {
            hints.push(
                "Energía promedio ≤2 en las últimas 3 sesiones: considera bajar la intensidad"
                    .to_string(),
            );
        }
    }
    let discomfort_from = window_from(today, 7);
    let recent_discomfort = finished.iter().any(|session| {
        let date = session_date(session);
        date >= discomfort_from
            && date <= today
            && session
                .discomfort
                .as_deref()
                .is_some_and(|text| !text.trim().is_empty())
    });
    if recent_discomfort {
        hints.push(
            "Molestias reportadas recientemente: prioriza descanso o consulta a un profesional"
                .to_string(),
        );
    }
    let last_week = window_from(today, 7);
    let previous_week_to = add_days(today, -7);
    let previous_week_from = window_from(today, 14);
    let week_a = compute_window_adherence(&data.workouts, last_week, today);
    let week_b = compute_window_adherence(&data.workouts, previous_week_from, previous_week_to);
    if week_a.planned > 0
        && week_a.completed == week_a.planned
        && week_b.planned > 0
        && week_b.completed == week_b.planned
    {
        hints.push("2 semanas completas: se puede subir la progresión".to_string());
    }
    hints.truncate(6);
    hints
}

pub fn distinct_exercises_in_window(
    data: &MetricsData,
    from: NaiveDate,
    to: NaiveDate,
) -> i64 {
    let finished: HashMap<Uuid, &RawSession> = finished_sessions(data)
        .into_iter()
        .map(|session| (session.id, session))
        .collect();
    let mut keys: HashSet<String> = HashSet::new();
    for log in &data.set_logs {
        let Some(session) = finished.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        if date >= from && date <= to {
            keys.insert(exercise_key(log.exercise_id.as_deref(), &log.exercise_name));
        }
    }
    keys.len() as i64
}

/// Build the complete S5 statistics payload for `GET /api/exercise/stats`.
/// All numbers come from the shared pure functions in this module.
pub fn compute_stats(
    data: &MetricsData,
    today: NaiveDate,
    range_days: i64,
    profile_complete: bool,
) -> Value {
    let range_from = window_from(today, range_days);
    let range_to = today;
    let adherence = compute_adherence_summary(data, today);
    let range_adherence = compute_window_adherence(&data.workouts, range_from, range_to);
    let workouts = workout_map(data);
    let finished = finished_sessions(data);
    let finished_map: HashMap<Uuid, &RawSession> = finished
        .iter()
        .map(|session| (session.id, *session))
        .collect();

    let count_sessions = |from: NaiveDate, to: NaiveDate| -> i64 {
        finished
            .iter()
            .filter(|session| {
                let date = session_date(session);
                date >= from && date <= to
            })
            .count() as i64
    };
    let count_sets = |from: NaiveDate, to: NaiveDate| -> i64 {
        data.set_logs
            .iter()
            .filter(|log| {
                finished_map.get(&log.session_id).is_some_and(|session| {
                    let date = session_date(session);
                    date >= from && date <= to
                })
            })
            .count() as i64
    };

    // -- Volume -----------------------------------------------------------
    let sessions_7d = count_sessions(window_from(today, 7), today);
    let sessions_30d = count_sessions(window_from(today, 30), today);
    let sessions_range = count_sessions(range_from, range_to);
    let minutes_7d = minutes_in_window(data, window_from(today, 7), today);
    let minutes_30d = minutes_in_window(data, window_from(today, 30), today);
    let minutes_range = minutes_in_window(data, range_from, range_to);
    let total_sets_7d = count_sets(window_from(today, 7), today);
    let total_sets_30d = count_sets(window_from(today, 30), today);
    let total_sets_range = count_sets(range_from, range_to);

    let mut weekly = Vec::new();
    let (mut week_start, _) = week_bounds(range_from);
    while week_start <= today {
        let week_end = add_days(week_start, 6);
        let bucket_from = week_start.max(range_from);
        let bucket_to = week_end.min(today);
        let sessions = if bucket_from <= bucket_to {
            count_sessions(bucket_from, bucket_to)
        } else {
            0
        };
        let minutes = if bucket_from <= bucket_to {
            minutes_in_window(data, bucket_from, bucket_to)
        } else {
            0.0
        };
        weekly.push(json!({
            "week_start": week_start,
            "week_end": week_end,
            "sessions": sessions,
            "minutes": minutes,
        }));
        week_start = add_days(week_start, 7);
    }

    let muscle_volume_7d = compute_muscle_volume(data, window_from(today, 7), today);
    let muscle_volume_30d = compute_muscle_volume(data, window_from(today, 30), today);
    let muscle_volume_range = compute_muscle_volume(data, range_from, range_to);
    let muscle_status = compute_muscle_status(data, today);

    // -- Variety ----------------------------------------------------------
    let last_done = compute_last_done_by_exercise(data, today);
    let distinct_14d = distinct_exercises_in_window(data, window_from(today, 14), today);
    let distinct_30d = distinct_exercises_in_window(data, window_from(today, 30), today);

    let mut repeated: HashMap<String, RepeatedAgg> = HashMap::new();
    for log in &data.set_logs {
        let Some(session) = finished_map.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        if date < range_from || date > range_to {
            continue;
        }
        let key = exercise_key(log.exercise_id.as_deref(), &log.exercise_name);
        let entry = repeated.entry(key).or_insert_with(|| {
            (
                log.exercise_id.clone(),
                log.exercise_name.clone(),
                HashSet::new(),
                0,
                date,
                session.started_at,
            )
        });
        entry.2.insert(session.id);
        entry.3 += 1;
        if date > entry.4 || (date == entry.4 && session.started_at >= entry.5) {
            entry.4 = date;
            entry.5 = session.started_at;
            entry.1 = log.exercise_name.clone();
            entry.0 = log.exercise_id.clone();
        }
    }
    let mut top_repeated: Vec<(i64, i64, Option<String>, String)> = repeated
        .into_values()
        .map(|(id, name, sessions, sets, _, _)| (sessions.len() as i64, sets, id, name))
        .collect();
    top_repeated.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.3.cmp(&b.3))
    });
    top_repeated.truncate(10);
    let top_repeated_json: Vec<Value> = top_repeated
        .into_iter()
        .map(|(sessions, sets, exercise_id, exercise_name)| {
            json!({
                "exercise_id": exercise_id,
                "exercise_name": exercise_name,
                "sessions": sessions,
                "sets": sets,
            })
        })
        .collect();

    let mut stale: Vec<&LastDoneByExercise> = last_done
        .iter()
        .filter(|entry| entry.days_since >= 14)
        .collect();
    stale.sort_by(|a, b| b.days_since.cmp(&a.days_since).then_with(|| a.exercise_name.cmp(&b.exercise_name)));
    stale.truncate(10);
    let stale_json: Vec<Value> = stale
        .into_iter()
        .map(|entry| {
            json!({
                "exercise_id": entry.exercise_id,
                "exercise_name": entry.exercise_name,
                "last_done": entry.last_done,
                "days_since": entry.days_since,
            })
        })
        .collect();

    // -- Progression ------------------------------------------------------
    let progression = compute_progression(data, today);

    // -- Effort / recovery ------------------------------------------------
    let rpe_7d = average_sessions_in_window(&finished, window_from(today, 7), today, |s| s.rpe);
    let rpe_30d = average_sessions_in_window(&finished, window_from(today, 30), today, |s| s.rpe);
    let rpe_range = average_sessions_in_window(&finished, range_from, range_to, |s| s.rpe);
    let energy_7d = average_sessions_in_window(&finished, window_from(today, 7), today, |s| s.energy);
    let energy_30d = average_sessions_in_window(&finished, window_from(today, 30), today, |s| s.energy);
    let energy_range = average_sessions_in_window(&finished, range_from, range_to, |s| s.energy);
    let rpe_series: Vec<f64> = finished
        .iter()
        .filter_map(|s| s.rpe.map(f64::from))
        .collect();
    let energy_series: Vec<f64> = finished
        .iter()
        .filter_map(|s| s.energy.map(f64::from))
        .collect();
    let last3_rpe: Vec<f64> = rpe_series.iter().rev().take(3).copied().collect();
    let last3_energy: Vec<f64> = energy_series.iter().rev().take(3).copied().collect();
    let avg_rpe_last_3 = average(&last3_rpe);
    let avg_energy_last_3 = average(&last3_energy);
    let mut discomforts: Vec<Value> = finished
        .iter()
        .filter_map(|session| {
            let date = session_date(session);
            if date < range_from || date > range_to {
                return None;
            }
            let text = session.discomfort.as_deref()?.trim();
            if text.is_empty() {
                return None;
            }
            Some(json!({
                "session_id": session.id,
                "date": date,
                "discomfort": text,
            }))
        })
        .collect();
    discomforts.reverse();

    let mut compared_sessions = 0i64;
    let mut planned_total = 0.0f64;
    let mut actual_total = 0.0f64;
    for session in &finished {
        let date = session_date(session);
        if date < range_from || date > range_to {
            continue;
        }
        let Some(seconds) = session.duration_seconds else {
            continue;
        };
        let planned = session
            .workout_id
            .and_then(|id| workouts.get(&id))
            .and_then(|workout| workout.planned_minutes.or(workout.estimated_minutes));
        let Some(planned) = planned else {
            continue;
        };
        compared_sessions += 1;
        planned_total += f64::from(planned);
        actual_total += f64::from(seconds.max(0)) / 60.0;
    }
    let quick_complete_range = finished
        .iter()
        .filter(|session| {
            session.quick_complete && {
                let date = session_date(session);
                date >= range_from && date <= range_to
            }
        })
        .count() as i64;

    // -- Balance ----------------------------------------------------------
    let mut primary_hits: BTreeMap<String, i64> = BTreeMap::new();
    let mut unknown_sets = 0i64;
    let mut force_counts: BTreeMap<String, i64> = BTreeMap::new();
    force_counts.insert("push".into(), 0);
    force_counts.insert("pull".into(), 0);
    force_counts.insert("static".into(), 0);
    force_counts.insert("unknown".into(), 0);
    let mut balance_sets = 0i64;
    for log in &data.set_logs {
        let Some(session) = finished_map.get(&log.session_id) else {
            continue;
        };
        let date = session_date(session);
        if date < range_from || date > range_to {
            continue;
        }
        balance_sets += 1;
        let primaries: Vec<String> = log
            .primary_muscles
            .iter()
            .map(|m| m.trim().to_lowercase())
            .filter(|m| !m.is_empty())
            .collect();
        if primaries.is_empty() {
            unknown_sets += 1;
        } else {
            for muscle in primaries {
                *primary_hits.entry(muscle).or_insert(0) += 1;
            }
        }
        let force = log
            .exercise_id
            .as_deref()
            .and_then(|id| data.exercise_force.get(id).cloned())
            .unwrap_or_else(|| "unknown".to_string());
        *force_counts.entry(force).or_insert(0) += 1;
    }
    let primary_total: i64 = primary_hits.values().sum::<i64>() + unknown_sets;
    let mut by_muscle_group = serde_json::Map::new();
    for (muscle, sets) in &primary_hits {
        let percent = if primary_total > 0 {
            round1((*sets as f64 / primary_total as f64) * 100.0)
        } else {
            0.0
        };
        by_muscle_group.insert(
            muscle.clone(),
            json!({ "sets": sets, "percent": percent }),
        );
    }
    if unknown_sets > 0 {
        let percent = if primary_total > 0 {
            round1((unknown_sets as f64 / primary_total as f64) * 100.0)
        } else {
            0.0
        };
        by_muscle_group.insert(
            "unknown".into(),
            json!({ "sets": unknown_sets, "percent": percent }),
        );
    }
    let mut by_force = serde_json::Map::new();
    for (force, sets) in &force_counts {
        let percent = if balance_sets > 0 {
            round1((*sets as f64 / balance_sets as f64) * 100.0)
        } else {
            0.0
        };
        by_force.insert(
            force.clone(),
            json!({ "sets": sets, "percent": percent }),
        );
    }

    let hints = compute_hints(data, today, profile_complete);
    let planned_minutes_total = round1(planned_total);
    let actual_minutes_total = round1(actual_total);
    let actual_vs_planned_percent = if planned_total > 0.0 {
        Some(round1((actual_total / planned_total) * 100.0))
    } else {
        None
    };

    json!({
        "today": today,
        "range": {
            "days": range_days,
            "from": range_from,
            "to": range_to,
        },
        "adherence": adherence,
        "range_adherence": range_adherence,
        "volume": {
            "sessions_this_week": adherence_week_sessions(data, today),
            "minutes_this_week": adherence.minutes_this_week,
            "sessions_7d": sessions_7d,
            "sessions_30d": sessions_30d,
            "sessions_range": sessions_range,
            "minutes_7d": minutes_7d,
            "minutes_30d": minutes_30d,
            "minutes_range": minutes_range,
            "total_sets_7d": total_sets_7d,
            "total_sets_30d": total_sets_30d,
            "total_sets_range": total_sets_range,
            "weekly": weekly,
            "muscle_volume_7d": muscle_volume_7d,
            "muscle_volume_30d": muscle_volume_30d,
            "muscle_volume_range": muscle_volume_range,
            "muscle_status": muscle_status,
        },
        "variety": {
            "distinct_exercises_14d": distinct_14d,
            "distinct_exercises_30d": distinct_30d,
            "top_repeated": top_repeated_json,
            "stale": stale_json,
        },
        "progression": progression,
        "effort": {
            "avg_rpe_7d": rpe_7d,
            "avg_rpe_30d": rpe_30d,
            "avg_rpe_range": rpe_range,
            "avg_rpe_last_3": avg_rpe_last_3,
            "rpe_trend": trend_from_series(&rpe_series),
            "avg_energy_7d": energy_7d,
            "avg_energy_30d": energy_30d,
            "avg_energy_range": energy_range,
            "avg_energy_last_3": avg_energy_last_3,
            "energy_trend": trend_from_series(&energy_series),
            "discomforts": discomforts,
            "discomfort_count": discomforts.len(),
            "duration": {
                "sessions_compared": compared_sessions,
                "planned_minutes_total": planned_minutes_total,
                "actual_minutes_total": actual_minutes_total,
                "avg_planned_minutes": if compared_sessions > 0 { Some(round1(planned_total / compared_sessions as f64)) } else { None },
                "avg_actual_minutes": if compared_sessions > 0 { Some(round1(actual_total / compared_sessions as f64)) } else { None },
                "actual_vs_planned_percent": actual_vs_planned_percent,
                "quick_complete_sessions_range": quick_complete_range,
            },
        },
        "balance": {
            "window_days": range_days,
            "by_muscle_group": by_muscle_group,
            "by_force": by_force,
        },
        "hints": hints,
        "last_done_by_exercise": last_done,
    })
}

fn adherence_week_sessions(data: &MetricsData, today: NaiveDate) -> i64 {
    let (week_start, week_end) = week_bounds(today);
    finished_sessions(data)
        .into_iter()
        .filter(|session| {
            let date = session_date(session);
            date >= week_start && date <= week_end
        })
        .count() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    fn workout(id: Uuid, date: NaiveDate, status: &str) -> RawWorkout {
        RawWorkout {
            id,
            date: Some(date),
            status: status.to_string(),
            planned_minutes: Some(20),
            estimated_minutes: Some(20),
        }
    }

    fn session(id: Uuid, workout_id: Option<Uuid>, started: DateTime<Utc>) -> RawSession {
        RawSession {
            id,
            workout_id,
            started_at: started,
            ended_at: Some(started),
            duration_seconds: Some(1800),
            rpe: None,
            energy: None,
            discomfort: None,
            quick_complete: false,
        }
    }

    fn at(y: i32, m: u32, d: u32) -> DateTime<Utc> {
        date(y, m, d).and_hms_opt(15, 0, 0).unwrap().and_utc()
    }

    fn log(
        session_id: Uuid,
        name: &str,
        primary: &[&str],
        secondary: &[&str],
        reps: Option<i16>,
        weight: Option<Decimal>,
    ) -> RawSetLog {
        RawSetLog {
            session_id,
            exercise_id: None,
            exercise_name: name.to_string(),
            primary_muscles: primary.iter().map(|s| s.to_string()).collect(),
            secondary_muscles: secondary.iter().map(|s| s.to_string()).collect(),
            reps,
            duration_seconds: None,
            weight,
        }
    }

    fn empty_data() -> MetricsData {
        MetricsData {
            workouts: Vec::new(),
            sessions: Vec::new(),
            set_logs: Vec::new(),
            exercise_force: BTreeMap::new(),
            known_muscles: vec!["chest".into(), "back".into()],
        }
    }

    #[test]
    fn adherence_counts_skipped_in_denominator() {
        let today = date(2026, 10, 4);
        let data = MetricsData {
            workouts: vec![
                workout(Uuid::new_v4(), today, "done"),
                workout(Uuid::new_v4(), add_days(today, -1), "skipped"),
                workout(Uuid::new_v4(), add_days(today, -2), "planned"),
            ],
            ..empty_data()
        };
        let summary = compute_adherence_summary(&data, today);
        assert_eq!(summary.days_7.planned, 3);
        assert_eq!(summary.days_7.completed, 1);
        assert_eq!(summary.days_7.skipped, 1);
        assert_eq!(summary.days_7.percent, 33);
        assert_eq!(summary.current_streak_days, 1);
    }

    #[test]
    fn rest_days_do_not_break_streak_and_skips_do() {
        let today = date(2026, 10, 4);
        let workouts = vec![
            workout(Uuid::new_v4(), add_days(today, -6), "done"),
            // -5..-4 are rest days (no routines)
            workout(Uuid::new_v4(), add_days(today, -3), "done"),
            workout(Uuid::new_v4(), add_days(today, -2), "skipped"),
            workout(Uuid::new_v4(), add_days(today, -1), "done"),
            workout(Uuid::new_v4(), today, "planned"),
        ];
        let (current, best) = compute_streak(&workouts, today);
        assert_eq!(current, 1, "today pending does not break yesterday's done");
        assert_eq!(best, 2, "rest days between done routines are neutral");
    }

    #[test]
    fn skipped_routine_never_creates_muscle_volume() {
        let today = date(2026, 10, 4);
        let session_id = Uuid::new_v4();
        let mut data = empty_data();
        data.sessions.push(session(session_id, None, at(2026, 10, 4)));
        data.set_logs.push(log(
            session_id,
            "Push-up",
            &["chest"],
            &["triceps"],
            Some(10),
            None,
        ));
        let volume = compute_muscle_volume(&data, window_from(today, 7), today);
        assert_eq!(volume["chest"].sets, 1);
        assert_eq!(volume["chest"].primary_sets, 1);
        assert_eq!(volume["triceps"].sets, 1);
        assert_eq!(volume["triceps"].secondary_sets, 1);
    }

    #[test]
    fn quick_complete_sets_count_in_volume() {
        let today = date(2026, 10, 4);
        let session_id = Uuid::new_v4();
        let mut data = empty_data();
        let mut quick = session(session_id, None, at(2026, 10, 4));
        quick.quick_complete = true;
        data.sessions.push(quick);
        data.set_logs.push(log(
            session_id,
            "Squat",
            &["quadriceps"],
            &[],
            Some(12),
            None,
        ));
        let vol = compute_muscle_volume(&data, window_from(today, 7), today);
        assert_eq!(vol["quadriceps"].sets, 1);
        let last = compute_last_done_by_exercise(&data, today);
        assert_eq!(last.len(), 1);
        assert_eq!(last[0].count_30d, 1);
    }

    #[test]
    fn progression_trends_weight_and_compares_previous_session() {
        let today = date(2026, 10, 4);
        let s1 = Uuid::new_v4();
        let s2 = Uuid::new_v4();
        let mut data = empty_data();
        data.sessions.push(session(s1, None, at(2026, 10, 1)));
        data.sessions.push(session(s2, None, at(2026, 10, 3)));
        let mut l1 = log(s1, "Bench", &["chest"], &[], Some(8), Some(Decimal::new(5000, 2)));
        l1.exercise_id = Some("bench".into());
        let mut l2 = log(s2, "Bench", &["chest"], &[], Some(8), Some(Decimal::new(5500, 2)));
        l2.exercise_id = Some("bench".into());
        data.set_logs.push(l1);
        data.set_logs.push(l2);
        let progression = compute_progression(&data, today);
        assert_eq!(progression.len(), 1);
        let p = &progression[0];
        assert_eq!(p.trend, "up");
        assert_eq!(p.trend_metric, "weight");
        assert_eq!(p.weight_delta, Some(Decimal::new(500, 2)));
        assert_eq!(p.previous_session.as_ref().unwrap().session_id, s1);
    }

    #[test]
    fn hints_cover_high_rpe_muscle_gap_and_two_weeks() {
        let today = date(2026, 10, 4);
        let mut data = empty_data();
        // Two full 7-day windows ending today with every due routine done.
        for offset in 0..14 {
            data.workouts
                .push(workout(Uuid::new_v4(), add_days(today, -offset), "done"));
        }
        let s = Uuid::new_v4();
        let mut sess = session(s, None, at(2026, 10, 4));
        sess.rpe = Some(9);
        sess.energy = Some(1);
        sess.discomfort = Some("rodilla".into());
        data.sessions.push(sess);
        let mut chest_log = log(s, "Press", &["chest"], &[], Some(10), None);
        chest_log.exercise_id = Some("press".into());
        data.set_logs.push(chest_log);
        let hints = compute_hints(&data, today, false);
        assert!(hints
            .iter()
            .any(|h| h.contains("Perfil incompleto")));
        assert!(hints
            .iter()
            .any(|h| h.contains("RPE promedio ≥8 en las últimas 3 sesiones")));
        assert!(hints.iter().any(|h| h.contains("Energía promedio ≤2")));
        assert!(hints.iter().any(|h| h.contains("Molestias reportadas")));
        // Need both windows to have due routines done; the 14 daily workouts
        // satisfy both 7-day windows (today is offset 0 and offset 7 is in the
        // previous window).
        assert!(hints
            .iter()
            .any(|h| h.contains("2 semanas completas")));
    }

    #[test]
    fn stats_shape_contains_all_s5_sections() {
        let today = date(2026, 10, 4);
        let stats = compute_stats(&empty_data(), today, 30, true);
        for key in [
            "adherence",
            "range_adherence",
            "volume",
            "variety",
            "progression",
            "effort",
            "balance",
            "hints",
        ] {
            assert!(stats.get(key).is_some(), "missing key {key}");
        }
        assert_eq!(stats["adherence"]["days_7"]["planned"], 0);
        assert_eq!(stats["adherence"]["week_percent"], 0);
    }
    #[tokio::test]
    async fn load_metrics_data_preserves_sql_order_and_catalog_metadata() {
        let Some(url) = std::env::var("DATABASE_URL").ok() else {
            eprintln!("SKIP load_metrics_data_preserves_sql_order_and_catalog_metadata: no DATABASE_URL");
            return;
        };
        let pool = PgPool::connect_lazy(&url).expect("lazy pool from DATABASE_URL");
        let user_id: Uuid = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(format!("metrics-batch-{}@example.com", Uuid::new_v4()))
        .bind("not-a-real-hash")
        .bind("metrics batch test")
        .fetch_one(&pool)
        .await
        .expect("seed user");
        let today = crate::exercise::dates::today_bogota();
        let exercise_id = format!("metrics-ex-{}", Uuid::new_v4());
        sqlx::query(
            "INSERT INTO exercise_catalog (id, name, force, equipment, primary_muscles, secondary_muscles, instructions, source, user_id, active) VALUES ($1,'Press','push',ARRAY[]::text[],ARRAY['Chest'],ARRAY['Triceps'],ARRAY[]::text[],'custom',$2,true)",
        )
        .bind(&exercise_id)
        .bind(user_id)
        .execute(&pool)
        .await
        .expect("seed exercise");

        let newer_workout = Uuid::new_v4();
        let older_workout = Uuid::new_v4();
        let newer_session = Uuid::new_v4();
        let older_session = Uuid::new_v4();
        let older_start = add_days(today, -2)
            .and_hms_opt(12, 0, 0)
            .expect("valid time")
            .and_utc();
        let newer_start = add_days(today, -1)
            .and_hms_opt(12, 0, 0)
            .expect("valid time")
            .and_utc();

        for (id, date, title) in [
            (newer_workout, add_days(today, -1), "Newer"),
            (older_workout, add_days(today, -2), "Older"),
        ] {
            sqlx::query(
                "INSERT INTO workouts (id, user_id, date, title, status, source) VALUES ($1,$2,$3,$4,'planned','manual')",
            )
            .bind(id)
            .bind(user_id)
            .bind(date)
            .bind(title)
            .execute(&pool)
            .await
            .expect("seed metrics workout");
        }
        for (id, workout_id, started) in [
            (newer_session, newer_workout, newer_start),
            (older_session, older_workout, older_start),
        ] {
            sqlx::query(
                "INSERT INTO workout_sessions (id, user_id, workout_id, started_at, ended_at, duration_seconds, quick_complete) VALUES ($1,$2,$3,$4,$5,3600,false)",
            )
            .bind(id)
            .bind(user_id)
            .bind(workout_id)
            .bind(started)
            .bind(started + chrono::Duration::hours(1))
            .execute(&pool)
            .await
            .expect("seed metrics session");
        }
        for (session_id, set_number, weight, created_at) in [
            (newer_session, 2i16, Decimal::new(2150, 2), newer_start + chrono::Duration::minutes(2)),
            (older_session, 1i16, Decimal::new(2050, 2), older_start + chrono::Duration::minutes(1)),
        ] {
            sqlx::query(
                "INSERT INTO set_logs (session_id, exercise_id, exercise_name, primary_muscles, secondary_muscles, phase, set_number, reps, weight, created_at) VALUES ($1,$2,'Press',ARRAY['Chest'],ARRAY['Triceps'],'main',$3,8,$4,$5)",
            )
            .bind(session_id)
            .bind(&exercise_id)
            .bind(set_number)
            .bind(weight)
            .bind(created_at)
            .execute(&pool)
            .await
            .expect("seed metrics set log");
        }

        let data = load_metrics_data(&pool, user_id)
            .await
            .expect("load metrics data");
        assert_eq!(
            data.workouts.iter().map(|workout| workout.id).collect::<Vec<_>>(),
            vec![older_workout, newer_workout]
        );
        assert_eq!(data.workouts[0].date, Some(add_days(today, -2)));
        assert_eq!(
            data.sessions.iter().map(|session| session.id).collect::<Vec<_>>(),
            vec![older_session, newer_session]
        );
        assert_eq!(
            data.set_logs.iter().map(|log| log.session_id).collect::<Vec<_>>(),
            vec![older_session, newer_session]
        );
        assert_eq!(data.set_logs[0].weight, Some(Decimal::new(2050, 2)));
        assert_eq!(data.set_logs[1].weight, Some(Decimal::new(2150, 2)));
        assert_eq!(data.exercise_force.get(&exercise_id).map(String::as_str), Some("push"));
        assert!(data.known_muscles.iter().any(|muscle| muscle == "Chest"));
        assert!(data.known_muscles.iter().any(|muscle| muscle == "Triceps"));

        let _ = sqlx::query("DELETE FROM users WHERE id=$1")
            .bind(user_id)
            .execute(&pool)
            .await;
    }

}
