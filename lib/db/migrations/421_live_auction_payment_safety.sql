ALTER TABLE live_auctions ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'checkout_required';
ALTER TABLE live_auctions ADD COLUMN IF NOT EXISTS offer_number integer NOT NULL DEFAULT 0;
ALTER TABLE live_auction_bids ADD COLUMN IF NOT EXISTS payment_snapshot jsonb;

CREATE TABLE IF NOT EXISTS live_auction_offers (
  auction_id uuid NOT NULL,
  bidder_id text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  offer_number integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  pay_by timestamptz NOT NULL,
  expired_at timestamptz,
  auto_checkout_id uuid,
  notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (auction_id, bidder_id),
  UNIQUE (auction_id, offer_number)
);
CREATE INDEX IF NOT EXISTS live_auction_offers_unpaid_idx
  ON live_auction_offers (bidder_id, expired_at) WHERE status = 'expired';
CREATE INDEX IF NOT EXISTS live_auction_offers_pending_idx
  ON live_auction_offers (status, pay_by);
