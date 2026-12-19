-- Verification documents (business permit, ID, certificate of incorporation, KRA PIN).
-- The files live in R2 under private/ and are only ever opened through short-lived admin links.
CREATE TABLE verification_docs (
  id         TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('application','company')),
  owner_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  r2_key     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_vdocs_owner ON verification_docs(owner_kind, owner_id);
