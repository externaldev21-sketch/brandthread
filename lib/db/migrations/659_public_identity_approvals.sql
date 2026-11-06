CREATE TABLE IF NOT EXISTS public_identity_approvals (
  owner_id text NOT NULL REFERENCES users(clerk_id) ON DELETE CASCADE,
  surface text NOT NULL,
  identity text NOT NULL,
  approved_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, surface, identity)
);
