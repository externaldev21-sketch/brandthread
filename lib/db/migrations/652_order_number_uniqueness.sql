-- Refuse to silently renumber historical orders. Checked development and
-- production before authoring: both had zero orders/duplicate groups.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM orders WHERE order_number IS NOT NULL
    GROUP BY order_number HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate orders.order_number values exist; resolve historical duplicates before applying the unique index';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS orders_order_number_unique ON orders (order_number);
-- The unique index also serves lookups; do not maintain a redundant copy.
DROP INDEX IF EXISTS orders_order_number_idx;
