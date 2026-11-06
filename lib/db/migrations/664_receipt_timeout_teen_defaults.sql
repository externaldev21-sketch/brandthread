ALTER TABLE orders ADD COLUMN IF NOT EXISTS payout_timeout_at timestamptz;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS receipt_timeout_at timestamptz;

-- Apply defaults once; re-running must not undo a later explicit privacy choice.
UPDATE users SET is_private = true,
  privacy_settings = COALESCE(privacy_settings, '{}'::jsonb)
    || '{"whoCanSeePosts":"friends","teenDefaultsApplied":true}'::jsonb
WHERE age_band = '13_17'
  AND COALESCE(privacy_settings->>'teenDefaultsApplied', 'false') <> 'true';
