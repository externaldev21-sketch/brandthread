-- Collection targeting was introduced with the discount extensions, but the
-- original scope constraint still rejects it. Keep all existing scopes valid.
ALTER TABLE discount_codes
  DROP CONSTRAINT IF EXISTS discount_codes_applies_to_check;

ALTER TABLE discount_codes
  ADD CONSTRAINT discount_codes_applies_to_check
  CHECK (applies_to IN ('entire_store', 'specific_products', 'collections'));
