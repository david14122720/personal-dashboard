-- Migration 0025: Exercise module (phase 1 schema)
--
-- ADDITIVE ONLY. Creates the exercise-module tables, enums, constraints,
-- indexes and updated_at triggers. It does not alter or delete any existing
-- table, row, trigger or enum, and it does not touch other modules.
--
-- NAMING NOTE — `sessions` collision
-- ----------------------------------
-- `sessions` already exists since migration 0001 as the auth token-session
-- table. Exercise sessions therefore live in `workout_sessions` (one session
-- per workout, S13). `set_logs` is the per-set immutable history snapshot.
--
-- EQUIPMENT REPRESENTATION (S2)
-- -----------------------------
-- The pinned upstream dataset (yuhonas/free-exercise-db) has a single
-- `equipment` string per exercise with 12 real values: bands, barbell,
-- body only, cable, dumbbell, e-z curl bar, exercise ball, foam roll,
-- kettlebells, machine, medicine ball, other. `body only` means "no equipment
-- required". Catalog, profile and workout equipment are all normalized
-- `TEXT[]` arrays with lowercase trimmed tokens; upstream `body only` maps to
-- the empty array `{}` at import time (other upstream values map to a
-- one-element array). This makes "home only" computable at query time with
-- no static column:
--
--   SELECT ... FROM exercise_catalog c
--   LEFT JOIN exercise_profile p ON p.user_id = $1
--   WHERE c.equipment <@ COALESCE(p.equipment, '{}'::text[]);
--
-- Empty `{}` is a subset of every profile array, so no-equipment exercises
-- are always included. An equipment filter is simply
-- `c.equipment @> ARRAY[$equipment]`.
--
-- SOURCE / OWNERSHIP (S2)
-- -----------------------
-- Global dataset rows: source = 'free-exercise-db', user_id IS NULL.
-- Custom rows:         source = 'custom',          user_id IS NOT NULL.
-- Enforced by a table CHECK; custom rows are user-scoped and removed with
-- their owner, global rows have no owner.
--
-- HISTORY / FK POLICY (S3, S4, S13)
-- ---------------------------------
-- * workout_items -> workouts            ON DELETE CASCADE  (plan items go with
--                                                           the routine)
-- * workout_items.exercise_id -> exercise_catalog
--                                         ON DELETE SET NULL (a deleted custom
--                                         exercise must not corrupt a routine;
--                                         the CHECK requires exercise_id OR
--                                         custom_name, so deleting a referenced
--                                         catalog row without a fallback name
--                                         is refused rather than leaving a hole)
-- * workout_sessions -> users            ON DELETE CASCADE  (owner cleanup)
-- * workout_sessions.workout_id -> workouts
--                                         ON DELETE SET NULL (S13: sessions are
--                                         only created from a workout; nullable
--                                         only so deleting a routine never
--                                         destroys finished history; UNIQUE
--                                         (workout_id) keeps one session per
--                                         linked workout)
-- * set_logs -> workout_sessions         ON DELETE CASCADE  (only an explicit
--                                                           session delete
--                                                           removes its logs)
-- * set_logs.workout_item_id -> workout_items
--                                         ON DELETE SET NULL (routine edits /
--                                         deletes never erase history)
-- * set_logs.exercise_id -> exercise_catalog
--                                         ON DELETE SET NULL (catalog edits /
--                                         deletes never alter snapshots)
-- set_logs carries explicit snapshot columns (exercise_name, primary_muscles,
-- secondary_muscles, phase, set_number, reps, duration_seconds, weight) so
-- history queries never depend on mutable catalog/workout rows. One set_logs
-- row is one performed set; the number of series done is the number of rows
-- (set_number preserves their order). `quick_complete` sessions snapshot the
-- planned items into rows and are explicitly flagged on the session.
--
-- DATES / TIMEZONE
-- ----------------
-- `workouts.date` is a calendar DATE in America/Bogota (the app computes
-- "today" in that zone; no timestamp/tz conversion belongs in this table).
-- Templates may have a NULL date so they do not occupy a calendar day. A
-- partial unique index enforces at most one non-template routine per
-- (user_id, date).
--
-- Apply path: CI applies every migrations/*.sql in lexical order with psql
-- ON_ERROR_STOP, and compose mounts this folder on an empty volume. Production
-- apply remains a manual owner-authorized step, like all migrations here.

BEGIN;

-- ============================================================================
-- Exercise catalog (global dataset + per-user custom exercises)
-- ============================================================================
CREATE TABLE exercise_catalog (
    id                TEXT PRIMARY KEY DEFAULT (gen_random_uuid())::text,
    name              TEXT NOT NULL CHECK (btrim(name) <> ''),
    force             TEXT CHECK (force IS NULL OR force IN ('push', 'pull', 'static')),
    level             TEXT CHECK (level IS NULL OR level IN ('beginner', 'intermediate', 'expert')),
    mechanic          TEXT CHECK (mechanic IS NULL OR mechanic IN ('compound', 'isolation')),
    -- Normalized equipment tokens. Empty array = no equipment required
    -- (upstream `body only`); non-empty = required equipment set.
    equipment         TEXT[] NOT NULL DEFAULT '{}'::text[]
                      CHECK (
                          array_position(equipment, NULL::text) IS NULL
                          AND array_position(equipment, ''::text) IS NULL
                      ),
    primary_muscles   TEXT[] NOT NULL DEFAULT '{}'::text[]
                      CHECK (
                          array_position(primary_muscles, NULL::text) IS NULL
                          AND array_position(primary_muscles, ''::text) IS NULL
                      ),
    secondary_muscles TEXT[] NOT NULL DEFAULT '{}'::text[]
                      CHECK (
                          array_position(secondary_muscles, NULL::text) IS NULL
                          AND array_position(secondary_muscles, ''::text) IS NULL
                      ),
    instructions      TEXT[] NOT NULL DEFAULT '{}'::text[],
    category          TEXT CHECK (category IS NULL OR btrim(category) <> ''),
    -- Remote URLs only; images are never vendored in this repo.
    images            TEXT[] NOT NULL DEFAULT '{}'::text[],
    source            TEXT NOT NULL CHECK (source IN ('free-exercise-db', 'custom')),
    -- Optional Spanish translation columns; import preserves them.
    name_es           TEXT CHECK (name_es IS NULL OR btrim(name_es) <> ''),
    instructions_es   TEXT[] NULL,
    active            BOOLEAN NOT NULL DEFAULT TRUE,
    -- NULL for global dataset rows, NOT NULL for custom rows.
    user_id           UUID REFERENCES users(id) ON DELETE CASCADE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT exercise_catalog_source_ownership_check CHECK (
        (source = 'free-exercise-db' AND user_id IS NULL)
        OR (source = 'custom' AND user_id IS NOT NULL)
    )
);

CREATE INDEX idx_exercise_catalog_custom_user
    ON exercise_catalog (user_id)
    WHERE source = 'custom';

-- GIN indexes back search_catalog muscle/equipment filters.
CREATE INDEX idx_exercise_catalog_primary_muscles
    ON exercise_catalog USING GIN (primary_muscles);
CREATE INDEX idx_exercise_catalog_secondary_muscles
    ON exercise_catalog USING GIN (secondary_muscles);
CREATE INDEX idx_exercise_catalog_equipment
    ON exercise_catalog USING GIN (equipment);

-- ============================================================================
-- Exercise profile (one per user)
-- ============================================================================
CREATE TABLE exercise_profile (
    user_id         UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- Default equipment the user has available (same normalized tokens as
    -- exercise_catalog.equipment; `body only` is not listed — no-equipment
    -- exercises are always home-eligible).
    equipment       TEXT[] NOT NULL DEFAULT '{}'::text[]
                    CHECK (
                        array_position(equipment, NULL::text) IS NULL
                        AND array_position(equipment, ''::text) IS NULL
                    ),
    level           TEXT CHECK (level IS NULL OR level IN ('beginner', 'intermediate', 'expert')),
    goals           TEXT,
    limitations     TEXT,
    days_per_week   SMALLINT CHECK (days_per_week IS NULL OR days_per_week BETWEEN 1 AND 7),
    default_minutes SMALLINT CHECK (default_minutes IS NULL OR default_minutes BETWEEN 1 AND 600),
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- Workouts (one routine per day; templates may be dateless)
-- ============================================================================
CREATE TYPE workout_status AS ENUM ('planned', 'in_progress', 'done', 'skipped');
CREATE TYPE workout_source AS ENUM ('agent', 'manual', 'template');
CREATE TYPE workout_completed_by AS ENUM ('ui', 'agent_on_user_request');
CREATE TYPE workout_phase AS ENUM ('warmup', 'main', 'cooldown');

CREATE TABLE workouts (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Calendar date in America/Bogota. NULL only for templates.
    date              DATE,
    title             TEXT NOT NULL CHECK (btrim(title) <> ''),
    focus             TEXT,
    planned_minutes   SMALLINT CHECK (planned_minutes IS NULL OR planned_minutes BETWEEN 1 AND 600),
    estimated_minutes SMALLINT CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 1 AND 600),
    equipment         TEXT[] NOT NULL DEFAULT '{}'::text[]
                      CHECK (
                          array_position(equipment, NULL::text) IS NULL
                          AND array_position(equipment, ''::text) IS NULL
                      ),
    status            workout_status NOT NULL DEFAULT 'planned',
    source            workout_source NOT NULL DEFAULT 'manual',
    coach_notes       TEXT,
    user_notes        TEXT,
    is_template       BOOLEAN NOT NULL DEFAULT FALSE,
    completed_at      TIMESTAMPTZ,
    completed_by      workout_completed_by,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Real routines live on a day; templates may omit the date so they never
    -- occupy a calendar day.
    CONSTRAINT workouts_template_date_check CHECK (is_template OR date IS NOT NULL),
    -- S4: a done routine only comes from the two explicit completion paths,
    -- both of which record who completed it and when.
    CONSTRAINT workouts_done_completion_check CHECK (
        status <> 'done' OR (completed_at IS NOT NULL AND completed_by IS NOT NULL)
    ),
    CONSTRAINT workouts_completed_by_at_check CHECK (
        completed_by IS NULL OR completed_at IS NOT NULL
    ),
    -- Templates are reusable plans, never completed sessions.
    CONSTRAINT workouts_template_status_check CHECK (
        NOT is_template
        OR (status = 'planned' AND completed_at IS NULL AND completed_by IS NULL)
    )
);

-- One non-template workout per user per calendar day (S3).
CREATE UNIQUE INDEX idx_workouts_user_date_unique
    ON workouts (user_id, date)
    WHERE NOT is_template;

CREATE INDEX idx_workouts_user_templates
    ON workouts (user_id, created_at DESC)
    WHERE is_template;

-- ============================================================================
-- Workout items (routine entries)
-- ============================================================================
CREATE TABLE workout_items (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workout_id       UUID NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
    position         INTEGER NOT NULL CHECK (position >= 0),
    phase            workout_phase NOT NULL DEFAULT 'main',
    -- Either a catalog exercise or a free-form custom name. custom_name may
    -- also be kept as a fallback label when a custom catalog row is removed.
    exercise_id      TEXT REFERENCES exercise_catalog(id) ON DELETE SET NULL,
    custom_name      TEXT CHECK (custom_name IS NULL OR btrim(custom_name) <> ''),
    sets             SMALLINT NOT NULL CHECK (sets BETWEEN 1 AND 50),
    reps             SMALLINT CHECK (reps IS NULL OR reps BETWEEN 1 AND 1000),
    duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 1 AND 36000),
    rest_seconds     INTEGER NOT NULL DEFAULT 0 CHECK (rest_seconds BETWEEN 0 AND 3600),
    target_weight    NUMERIC(8,2) CHECK (
                         target_weight IS NULL
                         OR (target_weight >= 0 AND target_weight <= 10000)
                     ),
    notes            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT workout_items_position_unique UNIQUE (workout_id, position),
    CONSTRAINT workout_items_exercise_or_custom_check CHECK (
        exercise_id IS NOT NULL
        OR (custom_name IS NOT NULL AND btrim(custom_name) <> '')
    ),
    -- At least one prescription metric is required.
    CONSTRAINT workout_items_reps_or_duration_check CHECK (
        reps IS NOT NULL OR duration_seconds IS NOT NULL
    )
);

CREATE INDEX idx_workout_items_exercise_id
    ON workout_items (exercise_id)
    WHERE exercise_id IS NOT NULL;

-- ============================================================================
-- Workout sessions (exercise sessions; `sessions` is auth)
-- ============================================================================
CREATE TABLE workout_sessions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Required when a session is created (S13, service-enforced); nullable
    -- only so a routine delete detaches history instead of destroying it.
    workout_id       UUID REFERENCES workouts(id) ON DELETE SET NULL,
    started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at         TIMESTAMPTZ,
    duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 86400),
    rpe              SMALLINT CHECK (rpe IS NULL OR rpe BETWEEN 1 AND 10),
    energy           SMALLINT CHECK (energy IS NULL OR energy BETWEEN 1 AND 5),
    discomfort       TEXT,
    notes            TEXT,
    quick_complete   BOOLEAN NOT NULL DEFAULT FALSE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- S13: one session per linked workout.
    CONSTRAINT workout_sessions_workout_id_unique UNIQUE (workout_id),
    CONSTRAINT workout_sessions_end_after_start_check CHECK (
        ended_at IS NULL OR ended_at >= started_at
    ),
    CONSTRAINT workout_sessions_quick_complete_ended_check CHECK (
        NOT quick_complete OR ended_at IS NOT NULL
    )
);

CREATE INDEX idx_workout_sessions_user_started
    ON workout_sessions (user_id, started_at DESC);
CREATE INDEX idx_workout_sessions_user_ended
    ON workout_sessions (user_id, ended_at DESC)
    WHERE ended_at IS NOT NULL;

-- ============================================================================
-- Set logs (immutable history snapshot; one row per performed set)
-- ============================================================================
CREATE TABLE set_logs (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id       UUID NOT NULL REFERENCES workout_sessions(id) ON DELETE CASCADE,
    workout_item_id  UUID REFERENCES workout_items(id) ON DELETE SET NULL,
    -- Catalog reference is only a convenience link; the snapshot columns
    -- below are the history source of truth.
    exercise_id      TEXT REFERENCES exercise_catalog(id) ON DELETE SET NULL,
    exercise_name    TEXT NOT NULL CHECK (btrim(exercise_name) <> ''),
    primary_muscles  TEXT[] NOT NULL DEFAULT '{}'::text[]
                     CHECK (
                         array_position(primary_muscles, NULL::text) IS NULL
                         AND array_position(primary_muscles, ''::text) IS NULL
                     ),
    secondary_muscles TEXT[] NOT NULL DEFAULT '{}'::text[]
                      CHECK (
                          array_position(secondary_muscles, NULL::text) IS NULL
                          AND array_position(secondary_muscles, ''::text) IS NULL
                      ),
    phase            workout_phase NOT NULL DEFAULT 'main',
    set_number       SMALLINT NOT NULL DEFAULT 1 CHECK (set_number BETWEEN 1 AND 100),
    reps             SMALLINT CHECK (reps IS NULL OR reps BETWEEN 1 AND 1000),
    duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 1 AND 36000),
    weight           NUMERIC(8,2) CHECK (
                         weight IS NULL
                         OR (weight >= 0 AND weight <= 10000)
                     ),
    notes            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT set_logs_reps_or_duration_check CHECK (
        reps IS NOT NULL OR duration_seconds IS NOT NULL
    )
);

CREATE INDEX idx_set_logs_session_id ON set_logs (session_id);
CREATE INDEX idx_set_logs_workout_item_id
    ON set_logs (workout_item_id)
    WHERE workout_item_id IS NOT NULL;
-- history_by_exercise: look up snapshots by exercise then join sessions.
CREATE INDEX idx_set_logs_exercise_session
    ON set_logs (exercise_id, session_id)
    WHERE exercise_id IS NOT NULL;
-- history_by_muscle: GIN containment over the immutable snapshot arrays.
CREATE INDEX idx_set_logs_primary_muscles
    ON set_logs USING GIN (primary_muscles);
CREATE INDEX idx_set_logs_secondary_muscles
    ON set_logs USING GIN (secondary_muscles);

-- ============================================================================
-- updated_at triggers (function set_updated_at() comes from migration 0001)
-- ============================================================================
CREATE TRIGGER trg_exercise_catalog_updated_at
    BEFORE UPDATE ON exercise_catalog
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_exercise_profile_updated_at
    BEFORE UPDATE ON exercise_profile
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_workouts_updated_at
    BEFORE UPDATE ON workouts
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_workout_items_updated_at
    BEFORE UPDATE ON workout_items
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_workout_sessions_updated_at
    BEFORE UPDATE ON workout_sessions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_set_logs_updated_at
    BEFORE UPDATE ON set_logs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
