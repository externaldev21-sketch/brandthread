-- No email, name, DOB or auth subject is retained in this denylist.
CREATE TABLE IF NOT EXISTS underage_email_blocks (
  email_hash text PRIMARY KEY,
  blocked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS underage_email_blocks_expiry_idx
  ON underage_email_blocks (blocked_at);
-- Operational retry queue only; removed after Clerk and local erasure succeed.
CREATE TABLE IF NOT EXISTS underage_erasure_jobs (
  clerk_id text PRIMARY KEY,
  queued_at timestamptz NOT NULL DEFAULT now()
);
