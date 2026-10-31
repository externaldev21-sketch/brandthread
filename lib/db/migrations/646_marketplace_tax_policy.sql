-- Default OFF; applying this migration must never turn collection on.
INSERT INTO feature_flags (key, enabled, description)
VALUES ('marketplaceCollectsTax', false,
  'Platform Stripe Tax liability for Brandthread-facilitated sales; confirm scope and registrations with a tax advisor before enabling.')
ON CONFLICT (key) DO NOTHING;

-- Snapshot liability at pricing time: callbacks must not consult today's flag.
ALTER TABLE checkout_sessions ADD COLUMN IF NOT EXISTS stripe_tax_liability text NOT NULL DEFAULT 'seller';
