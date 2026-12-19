-- Migration 0021 (round 10, S5/S6): durable security audit log and login lockout.
-- Additive only: creates a new table and its indexes. No existing table or row
-- is altered; persistence failures are logged and never break auth flows.

CREATE TABLE IF NOT EXISTS security_events (
    id          BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    event       TEXT NOT NULL,
    user_id     UUID NULL REFERENCES users(id) ON DELETE SET NULL,
    account_ref TEXT NULL,
    ip          TEXT NULL,
    user_agent  TEXT NULL,
    success     BOOLEAN NOT NULL DEFAULT TRUE,
    detail      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_security_events_occurred_at
    ON security_events (occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_events_event_account_ref_occurred_at
    ON security_events (event, account_ref, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_events_event_ip_occurred_at
    ON security_events (event, ip, occurred_at DESC);
