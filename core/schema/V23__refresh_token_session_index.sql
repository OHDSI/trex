-- /auth/v1's refresh grant reads a session's first sign-in to enforce SESSION_MAX_LIFETIME_HOURS.
CREATE INDEX IF NOT EXISTS idx_refresh_token_session ON trexdb.refresh_token (session_id);
