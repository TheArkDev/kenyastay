-- Room plans: floors with a grid of bookable rooms ("units") and non-bookable markers.
CREATE TABLE floors (
  id          TEXT PRIMARY KEY,
  property_id TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  sort        INTEGER NOT NULL DEFAULT 0,
  grid_cols   INTEGER NOT NULL DEFAULT 6,
  grid_rows   INTEGER NOT NULL DEFAULT 6,
  plan_url    TEXT                       -- optional photo of the floor plan, shown for reference
);
CREATE INDEX idx_floors_property ON floors(property_id, sort);

CREATE TABLE units (
  id           TEXT PRIMARY KEY,
  property_id  TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  floor_id     TEXT NOT NULL REFERENCES floors(id) ON DELETE CASCADE,
  room_type_id TEXT REFERENCES room_types(id),   -- null for markers (stairs, reception...)
  kind         TEXT NOT NULL DEFAULT 'unit' CHECK (kind IN ('unit','mark')),
  label        TEXT NOT NULL,
  gx           INTEGER NOT NULL,
  gy           INTEGER NOT NULL,
  gw           INTEGER NOT NULL DEFAULT 1,
  gh           INTEGER NOT NULL DEFAULT 1,
  active       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_units_property ON units(property_id);
CREATE INDEX idx_units_room_type ON units(room_type_id);

-- One row per unit per night. The primary key is the hard guarantee against double booking a specific room.
CREATE TABLE unit_nights (
  unit_id        TEXT NOT NULL,
  night          TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  PRIMARY KEY (unit_id, night)
);
CREATE INDEX idx_unit_nights_res ON unit_nights(reservation_id);

ALTER TABLE reservations ADD COLUMN unit_ids TEXT;     -- JSON array of unit ids
ALTER TABLE reservations ADD COLUMN unit_labels TEXT;  -- JSON array of labels, for display
