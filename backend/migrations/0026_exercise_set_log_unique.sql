-- Migration 0026: Exercise set_logs idempotent per-set uniqueness
--
-- ADDITIVE ONLY. Supports the S13/session_log_set contract: logging a set is
-- idempotent per (session, workout_item, set_number) — a repeated PUT updates
-- the mutable performance values (reps, duration_seconds, weight) while the
-- immutable exercise/muscle snapshot columns are preserved.
--
-- workout_item_id is nullable by design (deleting a routine item detaches
-- history instead of destroying it), so the index is partial and only covers
-- rows that still reference an item. PostgreSQL treats NULLs as distinct in
-- unique indexes, and the partial predicate keeps the ON CONFLICT inference in
-- runtime SQL unambiguous.

BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS idx_set_logs_session_item_set_unique
    ON set_logs (session_id, workout_item_id, set_number)
    WHERE workout_item_id IS NOT NULL;

COMMIT;
