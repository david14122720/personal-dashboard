-- Migration 0020 (round 10, S3): session idle timeout tracking.
-- Additive only: every existing session starts with last_seen_at = now(),
-- so deploying this migration never logs a live session out by itself.
-- The absolute expiry (SESSION_TTL_HOURS / remember-me 72 h) is unchanged;
-- `last_seen_at` enforces the SESSION_IDLE_MINUTES window on top of it.

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();
