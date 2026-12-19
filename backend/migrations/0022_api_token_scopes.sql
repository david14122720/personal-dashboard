-- Migration 0022 (round 10, S7 API token scopes): backfill legacy empty
-- scopes to read+write. Tokens created before scopes were enforced carry the
-- default '[]', which would lock every existing token out once scopes are
-- enforced globally; non-empty stored scopes are left untouched. Additive and
-- idempotent: a second run matches no rows.

UPDATE api_tokens SET scopes = '["read","write"]'::jsonb WHERE scopes IS NULL OR scopes = '[]'::jsonb;
