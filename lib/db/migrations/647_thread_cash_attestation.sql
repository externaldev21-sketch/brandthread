CREATE TABLE IF NOT EXISTS thread_cash_installs (
  id uuid PRIMARY KEY,
  person_id text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  apple_key_id text UNIQUE,
  public_key text,
  sign_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS thread_cash_installs_person_idx ON thread_cash_installs(person_id);
CREATE TABLE IF NOT EXISTS thread_cash_attestation_challenges (
  id uuid PRIMARY KEY,
  person_id text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  action text NOT NULL CHECK (action IN ('register', 'heartbeat', 'claim')),
  install_id uuid NOT NULL,
  payload text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS thread_cash_challenges_expiry_idx ON thread_cash_attestation_challenges(expires_at);
CREATE INDEX IF NOT EXISTS thread_cash_challenges_person_idx ON thread_cash_attestation_challenges(person_id, created_at);
ALTER TABLE thread_cash_heartbeats ADD COLUMN IF NOT EXISTS install_id uuid;
ALTER TABLE thread_cash_heartbeats ADD COLUMN IF NOT EXISTS last_accepted_at timestamptz;
ALTER TABLE thread_cash_heartbeats ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
-- Never grandfather client-reported progress into the new server clock.
-- Idempotent: attested progress always has an install_id.
UPDATE thread_cash_heartbeats SET heartbeat_count = 0, active_seconds = 0
WHERE install_id IS NULL AND (heartbeat_count <> 0 OR active_seconds <> 0);
