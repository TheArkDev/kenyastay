-- KenyaStay core schema (Cloudflare D1 / SQLite)
-- Money is stored as integer Kenya Shillings (KSh), never floats.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT,
  full_name     TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'traveller' CHECK (role IN ('traveller','business','admin')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE properties (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT REFERENCES users(id),
  name         TEXT NOT NULL,
  category     TEXT NOT NULL,           -- hotel, resort, lodge, guesthouse, apartment, boutique, homestay, bnb, hostel
  county       TEXT NOT NULL,
  town         TEXT NOT NULL,
  address      TEXT,
  lat          REAL,
  lng          REAL,
  description  TEXT NOT NULL,
  amenities    TEXT NOT NULL DEFAULT '[]',   -- JSON array of amenity keys
  policies     TEXT,
  image_url    TEXT,
  images       TEXT NOT NULL DEFAULT '[]',   -- JSON array of URLs
  verified     INTEGER NOT NULL DEFAULT 0,
  featured     INTEGER NOT NULL DEFAULT 0,
  rating_avg   REAL NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended')),
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_properties_county ON properties(county, status);
CREATE INDEX idx_properties_category ON properties(category);

CREATE TABLE room_types (
  id            TEXT PRIMARY KEY,
  property_id   TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  description   TEXT,
  capacity      INTEGER NOT NULL DEFAULT 2,
  units         INTEGER NOT NULL DEFAULT 1,      -- how many physical rooms of this type exist
  base_price    INTEGER NOT NULL,                -- KSh per night
  weekend_price INTEGER,                         -- KSh per night on Fri/Sat nights (optional)
  amenities     TEXT NOT NULL DEFAULT '[]',
  image_url     TEXT
);
CREATE INDEX idx_room_types_property ON room_types(property_id);

CREATE TABLE reservations (
  id                TEXT PRIMARY KEY,
  reference         TEXT NOT NULL UNIQUE,
  user_id           TEXT NOT NULL REFERENCES users(id),
  property_id       TEXT NOT NULL REFERENCES properties(id),
  room_type_id      TEXT NOT NULL REFERENCES room_types(id),
  check_in          TEXT NOT NULL,               -- YYYY-MM-DD
  check_out         TEXT NOT NULL,               -- YYYY-MM-DD (exclusive)
  nights            INTEGER NOT NULL,
  rooms             INTEGER NOT NULL DEFAULT 1,
  guests            INTEGER NOT NULL DEFAULT 1,
  total             INTEGER NOT NULL,
  commission_rate   REAL NOT NULL,
  commission_amount INTEGER NOT NULL,
  status            TEXT NOT NULL CHECK (status IN (
                      'awaiting_payment','confirmed','checked_in','checked_out',
                      'cancelled','expired','refund_pending','refunded','no_show')),
  hold_expires_at   INTEGER,                     -- epoch ms; checkout hold on inventory
  guest_name        TEXT NOT NULL,
  guest_phone       TEXT NOT NULL,
  special_requests  TEXT,
  created_at        INTEGER NOT NULL,
  cancelled_at      INTEGER
);
CREATE INDEX idx_res_user ON reservations(user_id, created_at DESC);
CREATE INDEX idx_res_inventory ON reservations(room_type_id, check_in, check_out, status);

CREATE TABLE payments (
  id                  TEXT PRIMARY KEY,
  reservation_id      TEXT NOT NULL REFERENCES reservations(id),
  method              TEXT NOT NULL DEFAULT 'mpesa',
  phone               TEXT,
  amount              INTEGER NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','success','failed','cancelled')),
  checkout_request_id TEXT UNIQUE,               -- Daraja idempotency key for callbacks
  merchant_request_id TEXT,
  mpesa_receipt       TEXT,
  result_desc         TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX idx_payments_reservation ON payments(reservation_id);

CREATE TABLE reviews (
  id             TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES reservations(id),  -- one verified review per stay
  user_id        TEXT NOT NULL REFERENCES users(id),
  property_id    TEXT NOT NULL REFERENCES properties(id),
  rating         INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment        TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX idx_reviews_property ON reviews(property_id, created_at DESC);

CREATE TABLE favorites (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, property_id)
);

CREATE TABLE audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   TEXT,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  TEXT,
  detail     TEXT,
  created_at INTEGER NOT NULL
);
