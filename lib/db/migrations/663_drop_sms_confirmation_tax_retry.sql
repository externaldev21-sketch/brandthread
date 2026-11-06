-- Existing form-only signups are not evidence of phone ownership.
ALTER TABLE drop_sms_waitlist ADD COLUMN IF NOT EXISTS confirmation_requested_at timestamptz;
ALTER TABLE drop_sms_waitlist ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
ALTER TABLE checkout_sessions ADD COLUMN IF NOT EXISTS stripe_tax_recorded_at timestamptz;
