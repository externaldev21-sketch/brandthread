ALTER TABLE seller_recoveries ALTER COLUMN stripe_dispute_id DROP NOT NULL;
ALTER TABLE seller_recoveries ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'chargeback';
ALTER TABLE seller_recoveries ADD COLUMN IF NOT EXISTS drop_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS seller_recoveries_drop_unique ON seller_recoveries(drop_id);
