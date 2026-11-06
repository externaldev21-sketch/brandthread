-- Existing giveaways remain unchanged; required on new giveaways and edits.
ALTER TABLE giveaways ADD COLUMN IF NOT EXISTS prize_retail_value_cents integer;
ALTER TABLE giveaways ADD COLUMN IF NOT EXISTS sponsor_business_address text;
