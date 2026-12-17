-- Photos and a short description for individual rooms, and photos for room types.
ALTER TABLE units ADD COLUMN images TEXT NOT NULL DEFAULT '[]';
ALTER TABLE units ADD COLUMN description TEXT;
ALTER TABLE room_types ADD COLUMN images TEXT NOT NULL DEFAULT '[]';
