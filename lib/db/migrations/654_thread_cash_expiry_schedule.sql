-- Indexed work projection: spent/expired buyers are not replayed every hour.
-- Ledger writes invalidate it in the same transaction, regardless of caller.
CREATE TABLE IF NOT EXISTS thread_cash_expiry_schedule (
  buyer_id text PRIMARY KEY,
  dirty boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 0,
  next_expiry_at timestamptz
);
CREATE INDEX IF NOT EXISTS thread_cash_expiry_schedule_dirty_idx
  ON thread_cash_expiry_schedule (buyer_id) WHERE dirty;
CREATE INDEX IF NOT EXISTS thread_cash_expiry_schedule_due_idx
  ON thread_cash_expiry_schedule (next_expiry_at, buyer_id) WHERE next_expiry_at IS NOT NULL;

CREATE OR REPLACE FUNCTION invalidate_thread_cash_expiry_schedule()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (
    SELECT 1 FROM thread_cash_entries WHERE buyer_id = OLD.buyer_id
  ) THEN
    DELETE FROM thread_cash_expiry_schedule WHERE buyer_id = OLD.buyer_id;
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO thread_cash_expiry_schedule (buyer_id) VALUES (OLD.buyer_id)
    ON CONFLICT (buyer_id) DO UPDATE SET dirty = true,
      revision = thread_cash_expiry_schedule.revision + 1;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO thread_cash_expiry_schedule (buyer_id) VALUES (NEW.buyer_id)
    ON CONFLICT (buyer_id) DO UPDATE SET dirty = true,
      revision = thread_cash_expiry_schedule.revision + 1;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS thread_cash_expiry_schedule_ledger ON thread_cash_entries;
CREATE TRIGGER thread_cash_expiry_schedule_ledger
  AFTER INSERT OR UPDATE OR DELETE ON thread_cash_entries
  FOR EACH ROW EXECUTE FUNCTION invalidate_thread_cash_expiry_schedule();

CREATE OR REPLACE FUNCTION invalidate_thread_cash_expiry_policy()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE thread_cash_expiry_schedule SET dirty = true, revision = revision + 1;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS thread_cash_expiry_schedule_policy ON thread_cash_config;
CREATE TRIGGER thread_cash_expiry_schedule_policy
  AFTER INSERT OR UPDATE OR DELETE ON thread_cash_config
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_thread_cash_expiry_policy();

-- Bootstrap once; rerunning this migration must not dirty settled buyers.
INSERT INTO thread_cash_expiry_schedule (buyer_id)
  SELECT DISTINCT buyer_id FROM thread_cash_entries
  ON CONFLICT (buyer_id) DO NOTHING;
