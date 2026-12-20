-- Migration 0027: Exercise body data, measurements, visual media and weight snapshots
--
-- ADDITIVE ONLY. Extends the exercise module from migrations 0025/0026 without
-- dropping, renaming or rewriting existing rows, triggers or constraints:
--
--   1. exercise_profile gains optional body-profile columns:
--        height_cm, birth_date, sex_for_formula (male|female, NULL = not set;
--        used ONLY by the BMR formula), activity_level (sedentary..very_high,
--        nullable with NO default: an unset value is reported as a missing
--        field instead of guessing a lifestyle factor), target_weight_kg and
--        bmr_override_kcal (manual BMR that wins over the Mifflin formula).
--   2. body_measurement: one user-scoped row per calendar day (UNIQUE
--      (user_id, date), upsert by date). Units are metric (kg, cm). The current
--      weight is the latest measurement ordered by date.
--   3. exercise_media: several URLs per exercise (never vendored image/dataset
--      copies). `user_id IS NULL` marks curated/imported global media visible to
--      every authenticated user; non-NULL marks user-owned manual media. The
--      unique key uses PG15+ `NULLS NOT DISTINCT` so an idempotent import can
--      safely upsert global rows and a user cannot duplicate a manual URL.
--   4. workout_sessions.weight_kg: snapshot of the user's current body weight
--      stored when a session is finished / quick-completed. Existing sessions
--      keep NULL (no historical value is invented).
--
-- All personal body rows cascade from `users(id)`; deleting a catalog exercise
-- removes its media rows. Existing profile rows keep their prior fields and the
-- new columns default to NULL.

BEGIN;

-- ============================================================================
-- Body profile columns (nullable; unset means "report as missing")
-- ============================================================================
ALTER TABLE exercise_profile
    ADD COLUMN height_cm NUMERIC(5,2)
        CHECK (height_cm IS NULL OR (height_cm >= 50 AND height_cm <= 250)),
    ADD COLUMN birth_date DATE
        CHECK (birth_date IS NULL OR (birth_date >= DATE '1900-01-01' AND birth_date <= DATE '2100-12-31')),
    -- Used ONLY by the BMR formula; never required for any other calculation.
    ADD COLUMN sex_for_formula TEXT
        CHECK (sex_for_formula IS NULL OR sex_for_formula IN ('male', 'female')),
    -- Deliberately nullable with no default: an absent activity level is a
    -- missing field for TDEE rather than an invented "sedentary" assumption.
    ADD COLUMN activity_level TEXT
        CHECK (activity_level IS NULL OR activity_level IN ('sedentary', 'light', 'moderate', 'high', 'very_high')),
    ADD COLUMN target_weight_kg NUMERIC(5,2)
        CHECK (target_weight_kg IS NULL OR (target_weight_kg >= 20 AND target_weight_kg <= 500)),
    ADD COLUMN bmr_override_kcal INTEGER
        CHECK (bmr_override_kcal IS NULL OR (bmr_override_kcal >= 500 AND bmr_override_kcal <= 10000));

-- ============================================================================
-- Body measurements (one row per user per day; upsert by date)
-- ============================================================================
CREATE TABLE body_measurement (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date         DATE NOT NULL
                 CHECK (date >= DATE '1900-01-01' AND date <= DATE '2100-12-31'),
    weight_kg    NUMERIC(5,2) NOT NULL
                 CHECK (weight_kg >= 20 AND weight_kg <= 500),
    body_fat_pct NUMERIC(5,2)
                 CHECK (body_fat_pct IS NULL OR (body_fat_pct >= 1 AND body_fat_pct <= 80)),
    waist_cm     NUMERIC(5,2)
                 CHECK (waist_cm IS NULL OR (waist_cm >= 30 AND waist_cm <= 300)),
    notes        TEXT,
    source       TEXT NOT NULL DEFAULT 'manual'
                 CHECK (source IN ('manual', 'agent', 'import')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT body_measurement_user_date_unique UNIQUE (user_id, date)
);

-- UNIQUE (user_id, date) already backs history windows ordered by date.

-- ============================================================================
-- Exercise visual media (URLs only; never image/dataset copies)
-- ============================================================================
CREATE TABLE exercise_media (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    exercise_id      TEXT NOT NULL REFERENCES exercise_catalog(id) ON DELETE CASCADE,
    -- NULL = curated/imported global media visible to all users;
    -- NOT NULL = user-owned manual media visible only to that user.
    user_id          UUID REFERENCES users(id) ON DELETE CASCADE,
    type             TEXT NOT NULL
                     CHECK (type IN ('image', 'gif', 'video', 'youtube')),
    url              TEXT NOT NULL CHECK (btrim(url) <> ''),
    position         INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
    source           TEXT NOT NULL DEFAULT 'manual' CHECK (btrim(source) <> ''),
    license          TEXT,
    attribution_text TEXT,
    match_confidence TEXT NOT NULL DEFAULT 'manual'
                     CHECK (match_confidence IN ('exact', 'high', 'manual')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- PG15+: idempotent import/upsert guard that treats the global NULL owner
    -- as one identity (no duplicate global rows, and no duplicate manual row
    -- for the same owner/type/URL).
    CONSTRAINT exercise_media_identity_unique
        UNIQUE NULLS NOT DISTINCT (exercise_id, user_id, type, url)
);

CREATE INDEX idx_exercise_media_exercise_order
    ON exercise_media (exercise_id, position, id);
CREATE INDEX idx_exercise_media_user
    ON exercise_media (user_id)
    WHERE user_id IS NOT NULL;

-- ============================================================================
-- Session body-weight snapshot (current weight at completion)
-- ============================================================================
ALTER TABLE workout_sessions
    ADD COLUMN weight_kg NUMERIC(5,2)
        CHECK (weight_kg IS NULL OR (weight_kg >= 20 AND weight_kg <= 500));

-- ============================================================================
-- updated_at triggers (function set_updated_at() comes from migration 0001)
-- ============================================================================
CREATE TRIGGER trg_body_measurement_updated_at
    BEFORE UPDATE ON body_measurement
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_exercise_media_updated_at
    BEFORE UPDATE ON exercise_media
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
