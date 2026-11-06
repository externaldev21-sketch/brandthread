ALTER TABLE first_order_discounts ADD COLUMN IF NOT EXISTS person_id text;
ALTER TABLE first_order_discounts ADD COLUMN IF NOT EXISTS card_fingerprint_hash text;
CREATE INDEX IF NOT EXISTS first_order_discounts_person_claim_idx
  ON first_order_discounts (person_id) WHERE status IN ('reserved', 'applied');
CREATE INDEX IF NOT EXISTS first_order_discounts_card_claim_idx
  ON first_order_discounts (card_fingerprint_hash) WHERE status IN ('reserved', 'applied');

UPDATE first_order_discounts f SET person_id = COALESCE(
  (SELECT a.login_clerk_id FROM account_profiles a WHERE a.profile_clerk_id = f.buyer_id), f.buyer_id
) WHERE person_id IS NULL;
-- Historical card fingerprints cannot be guessed/backfilled. The flag stays
-- off, and missing verified payment-card identity denies new eligibility.
