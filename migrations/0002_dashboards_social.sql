-- Hotel dashboard, admin dashboard, offers, notifications and messaging.

ALTER TABLE reviews ADD COLUMN reply TEXT;
ALTER TABLE reviews ADD COLUMN reply_at INTEGER;

ALTER TABLE reservations ADD COLUMN offer_id TEXT;
ALTER TABLE reservations ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reservations ADD COLUMN refund_note TEXT;
ALTER TABLE reservations ADD COLUMN refunded_at INTEGER;

-- Special offers: a percentage off stays whose check-in falls inside [valid_from, valid_to].
CREATE TABLE offers (
  id               TEXT PRIMARY KEY,
  property_id      TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  title            TEXT NOT NULL,
  description      TEXT,
  discount_percent INTEGER NOT NULL CHECK (discount_percent BETWEEN 1 AND 70),
  valid_from       TEXT NOT NULL,
  valid_to         TEXT NOT NULL,
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_offers_property ON offers(property_id, active, valid_to);

CREATE TABLE notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  data       TEXT,
  read_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_notifications_user ON notifications(user_id, created_at DESC);

-- One conversation per (property, guest).
CREATE TABLE threads (
  id              TEXT PRIMARY KEY,
  property_id     TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL,
  UNIQUE (property_id, user_id)
);
CREATE INDEX idx_threads_user ON threads(user_id, last_message_at DESC);
CREATE INDEX idx_threads_property ON threads(property_id, last_message_at DESC);

CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender_id   TEXT NOT NULL REFERENCES users(id),
  sender_role TEXT NOT NULL CHECK (sender_role IN ('guest','hotel')),
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  read_at     INTEGER
);
CREATE INDEX idx_messages_thread ON messages(thread_id, created_at);
