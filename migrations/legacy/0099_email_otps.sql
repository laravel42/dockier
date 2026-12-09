-- One-time email codes, replacing Supabase Auth's OTP.
--
-- Supabase Auth only ever did two things this product needed: deliver a code by
-- email and verify it. Everything else about a session already lives here -- the
-- tenant-scoped JWT, TOTP second factor, organizations, memberships, roles and
-- permissions -- so the replacement is a table and a Resend call, not an auth
-- framework.
--
-- `email` is the PRIMARY KEY, so an address has at most one live code: asking for
-- a new one replaces the old. The alternative (a row per request) leaves several
-- codes valid at once, which both surprises the user and widens the window for a
-- guess.
CREATE TABLE IF NOT EXISTS email_otps (
  email      TEXT PRIMARY KEY,
  -- bcrypt. A 6-digit code is only 10^6 possibilities, so the hash is not what
  -- protects it -- the 10-minute expiry, the attempt ceiling and single use are.
  -- Hashing means a database copy does not hand over codes that are still live.
  code_hash  TEXT NOT NULL,
  -- 'sign_in' must not create an account; 'sign_up' may. Previously this was the
  -- `shouldCreateUser` flag passed to Supabase, which lived only in the request.
  purpose    TEXT NOT NULL DEFAULT 'sign_in',
  -- Display name and tenant name collected at sign-up. These used to sit in the
  -- Supabase user's `user_metadata` and be read back at verify time; with Supabase
  -- gone there is nowhere else to keep them between the two requests.
  metadata   JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Checked before the hash comparison, so a brute force costs one row update per
  -- try and stops dead at the ceiling.
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Drop-then-add, the idempotent form used by the other migrations here.
ALTER TABLE email_otps DROP CONSTRAINT IF EXISTS email_otps_purpose_check;
ALTER TABLE email_otps
  ADD CONSTRAINT email_otps_purpose_check CHECK (purpose IN ('sign_in', 'sign_up'));

-- Sweeping expired rows is opportunistic, done by the start path rather than a
-- cron: there is no work to schedule, and a code nobody redeemed is dead weight,
-- not state anything needs.
CREATE INDEX IF NOT EXISTS idx_email_otps_expires_at ON email_otps (expires_at);

-- Stated explicitly rather than left to the `ensure_rls` event trigger from 0084,
-- which is removed along with the rest of the Supabase-era RLS setup. No policy:
-- the backend connects as the owner and nothing else reaches this table, so "deny
-- everyone else" is the whole intent. This table holds live credentials.
ALTER TABLE email_otps ENABLE ROW LEVEL SECURITY;
