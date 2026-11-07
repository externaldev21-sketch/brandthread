-- Keep shared store links owned by the same store for 30 days after a rename.
CREATE TABLE IF NOT EXISTS storefront_slug_aliases (
  slug TEXT PRIMARY KEY,
  storefront_id UUID NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS storefront_slug_aliases_store_idx ON storefront_slug_aliases (storefront_id);
CREATE INDEX IF NOT EXISTS storefront_slug_aliases_expiry_idx ON storefront_slug_aliases (expires_at);
