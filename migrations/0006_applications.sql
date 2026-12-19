-- v1.5: property owners apply for access, and admin can set photos for popular destinations.
CREATE TABLE applications (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  business_name TEXT NOT NULL,
  category      TEXT NOT NULL,
  county        TEXT NOT NULL,
  town          TEXT NOT NULL,
  phone         TEXT NOT NULL,
  permit_no     TEXT,
  description   TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reason        TEXT,
  reviewed_by   TEXT,
  created_at    INTEGER NOT NULL,
  reviewed_at   INTEGER
);
CREATE INDEX idx_applications_status ON applications(status, created_at DESC);
CREATE INDEX idx_applications_user ON applications(user_id, created_at DESC);

CREATE TABLE destination_images (
  county     TEXT PRIMARY KEY,
  image_url  TEXT NOT NULL,
  caption    TEXT,
  updated_at INTEGER NOT NULL
);

-- Marker styles on plans: 'label' (default), 'gate' (entrance), 'space' (open area such as a hall or garden).
ALTER TABLE units ADD COLUMN style TEXT;
