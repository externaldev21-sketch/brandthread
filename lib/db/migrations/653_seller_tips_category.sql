-- Setup/retention advice is not an order. Also correct historical Activity rows.
UPDATE notifications_feed
SET category = 'seller_tips'
WHERE category IN ('order', 'orders')
  AND (left(type, 13) = 'seller_nudge_' OR type = 'seller_weekly_summary');
