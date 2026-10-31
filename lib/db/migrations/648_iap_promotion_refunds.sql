ALTER TABLE iap_promotion_purchases ADD COLUMN IF NOT EXISTS owner_id text;
ALTER TABLE iap_promotion_purchases ADD COLUMN IF NOT EXISTS refunded_at timestamptz;
ALTER TABLE iap_promotion_purchases ADD COLUMN IF NOT EXISTS refund_reason text;
ALTER TABLE iap_promotion_purchases ADD COLUMN IF NOT EXISTS refund_event_id text;
CREATE INDEX IF NOT EXISTS iap_promotion_refunds_owner_idx
  ON iap_promotion_purchases ((coalesce(owner_id, app_user_id)), refunded_at)
  WHERE refunded_at IS NOT NULL;

-- Stale seller/admin/lifecycle writes must not restart a refunded flight or
-- overwrite its external-refund audit fields.
CREATE OR REPLACE FUNCTION preserve_store_promotion_refund() RETURNS trigger AS $$
BEGIN
  IF OLD.refund_status = 'store_refunded' THEN
    NEW.refund_status := OLD.refund_status;
    NEW.refunded_at := OLD.refunded_at;
    IF NEW.status NOT IN ('cancelled', 'completed', 'rejected', 'expired') THEN
      RAISE EXCEPTION 'A store-refunded promotion cannot be restarted';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS preserve_store_refund ON boosts;
CREATE TRIGGER preserve_store_refund BEFORE UPDATE ON boosts
  FOR EACH ROW EXECUTE FUNCTION preserve_store_promotion_refund();
DROP TRIGGER IF EXISTS preserve_store_refund ON ad_campaigns;
CREATE TRIGGER preserve_store_refund BEFORE UPDATE ON ad_campaigns
  FOR EACH ROW EXECUTE FUNCTION preserve_store_promotion_refund();
DROP TRIGGER IF EXISTS preserve_store_refund ON featured_slots;
CREATE TRIGGER preserve_store_refund BEFORE UPDATE ON featured_slots
  FOR EACH ROW EXECUTE FUNCTION preserve_store_promotion_refund();
