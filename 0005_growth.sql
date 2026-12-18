-- v1.4: per-room price adjustments, M-Pesa disbursements (refunds and owner payouts), push/SMS/email,
-- calendar sync (iCal), corporate bookings.

-- A room can cost more or less than its room type (for example +500 for a sea view). KSh per night.
ALTER TABLE units ADD COLUMN price_delta INTEGER NOT NULL DEFAULT 0;

-- Contact preferences.
ALTER TABLE users ADD COLUMN notify_sms INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN notify_push INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN payout_phone TEXT;

CREATE TABLE device_tokens (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform   TEXT NOT NULL DEFAULT 'android',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_device_tokens_user ON device_tokens(user_id);

-- Money sent out through M-Pesa B2C: guest refunds and owner payouts.
CREATE TABLE disbursements (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('refund','payout')),
  ref_id          TEXT NOT NULL,              -- reservation id (refund) or payout id (payout)
  phone           TEXT NOT NULL,
  amount          INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','success','failed')),
  originator_id   TEXT UNIQUE,                -- our id sent to Daraja, comes back in the result
  conversation_id TEXT,
  receipt         TEXT,
  result_desc     TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_disb_ref ON disbursements(kind, ref_id);

CREATE TABLE payouts (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  amount     INTEGER NOT NULL,                -- KSh sent to the owner (after commission)
  bookings   INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
  note       TEXT,
  created_at INTEGER NOT NULL,
  paid_at    INTEGER
);
CREATE INDEX idx_payouts_owner ON payouts(owner_id, created_at DESC);

ALTER TABLE reservations ADD COLUMN payout_id TEXT;
-- 'app' for normal bookings, 'ical' for dates blocked by a connected calendar (Booking.com, Airbnb...)
ALTER TABLE reservations ADD COLUMN source TEXT NOT NULL DEFAULT 'app';
ALTER TABLE reservations ADD COLUMN feed_id TEXT;
ALTER TABLE reservations ADD COLUMN external_uid TEXT;
CREATE INDEX idx_res_feed ON reservations(feed_id);

-- Calendar sync.
ALTER TABLE room_types ADD COLUMN ical_token TEXT;
ALTER TABLE units ADD COLUMN ical_token TEXT;
CREATE TABLE ical_feeds (
  id           TEXT PRIMARY KEY,
  property_id  TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  room_type_id TEXT NOT NULL REFERENCES room_types(id) ON DELETE CASCADE,
  unit_id      TEXT REFERENCES units(id) ON DELETE CASCADE,   -- required when the room type uses a plan
  name         TEXT NOT NULL,
  url          TEXT NOT NULL,
  last_sync    INTEGER,
  last_error   TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_ical_feeds_property ON ical_feeds(property_id);

-- A system account that owns calendar-sync blocks, so they count as bookings in every availability check.
INSERT OR IGNORE INTO users (id, email, phone, full_name, password_hash, salt, role, created_at)
VALUES ('system-channel', 'channel@kenyastay.invalid', NULL, 'Channel calendar', '!', 'AAAA', 'traveller', 0);

-- Corporate accounts and group / long-stay requests for quote.
CREATE TABLE companies (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  kra_pin       TEXT,
  billing_email TEXT NOT NULL,
  phone         TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_companies_user ON companies(user_id);

CREATE TABLE quote_requests (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL REFERENCES companies(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  property_id  TEXT NOT NULL REFERENCES properties(id),
  check_in     TEXT NOT NULL,
  check_out    TEXT NOT NULL,
  rooms        INTEGER NOT NULL,
  guests       INTEGER NOT NULL,
  notes        TEXT,
  status       TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','quoted','accepted','declined','withdrawn')),
  quote_amount INTEGER,
  quote_note   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_quotes_property ON quote_requests(property_id, status);
CREATE INDEX idx_quotes_company ON quote_requests(company_id, created_at DESC);
