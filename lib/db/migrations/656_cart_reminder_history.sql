CREATE TABLE IF NOT EXISTS cart_reminder_history (
  user_id text NOT NULL REFERENCES users(clerk_id) ON DELETE CASCADE,
  product_id text NOT NULL,
  reminder_count integer NOT NULL DEFAULT 1 CHECK (reminder_count BETWEEN 1 AND 2),
  last_reminded_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, product_id)
);

-- Preserve the current cart's already-sent reminder when introducing the
-- durable cap. Earlier, replaced cart rows have no recoverable send history.
INSERT INTO cart_reminder_history (user_id, product_id, reminder_count, last_reminded_at)
SELECT c.user_id, pv.product_id::text, 1, MAX(c.notified_abandoned_at)
FROM cart_items c JOIN product_variants pv ON pv.id::text = c.variant_id
JOIN users u ON u.clerk_id = c.user_id
WHERE c.notified_abandoned_at IS NOT NULL
GROUP BY c.user_id, pv.product_id
ON CONFLICT (user_id, product_id) DO NOTHING;
