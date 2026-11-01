-- New pools only. Do not rewrite any existing seller's stored choice.
ALTER TABLE mystery_box_pools ALTER COLUMN show_odds SET DEFAULT true;
