-- Migration 0024 (round 11, S5): durable second-factor abuse budgets.
-- Additive only: one bounded per-user budget row plus an index supporting
-- bounded MFA challenge issuance/pruning. Existing tables and rows are
-- untouched; successful MFA verification deletes the user's budget row.

CREATE TABLE IF NOT EXISTS mfa_failure_budgets (
    user_id           UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    failures          BIGINT NOT NULL DEFAULT 0 CHECK (failures >= 0),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user_created_at
    ON mfa_challenges (user_id, created_at DESC);
