CREATE TABLE IF NOT EXISTS delivery_notification_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  user_id text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_notification_intents_recipient_event_unique
  ON delivery_notification_intents(event_key, user_id);
CREATE INDEX IF NOT EXISTS delivery_notification_intents_pending_idx
  ON delivery_notification_intents(next_attempt_at) WHERE completed_at IS NULL;
