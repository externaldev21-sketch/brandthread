ALTER TABLE order_items ADD COLUMN IF NOT EXISTS transit_extension_at timestamptz;
