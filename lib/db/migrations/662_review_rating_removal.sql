ALTER TABLE reviews ADD COLUMN IF NOT EXISTS rating_removed_at timestamptz;
