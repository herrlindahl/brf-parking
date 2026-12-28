-- Utlåning och bokning i hela timmar i stället för hela dagar.
-- start_at/end_at är svensk lokal tid "YYYY-MM-DDTHH:00"; end_at är exklusiv
-- (08:00–18:00 = ledig fram till klockan 18). Gamla heldagsperioden
-- [start_date, end_date] blir [start_date 00:00, dagen efter end_date 00:00).

DROP INDEX offers_spot;
DROP INDEX bookings_offer;
DROP INDEX bookings_user;

ALTER TABLE offers ADD COLUMN start_at TEXT NOT NULL DEFAULT '';
ALTER TABLE offers ADD COLUMN end_at   TEXT NOT NULL DEFAULT '';
UPDATE offers SET start_at = start_date || 'T00:00', end_at = date(end_date, '+1 day') || 'T00:00';
ALTER TABLE offers DROP COLUMN start_date;
ALTER TABLE offers DROP COLUMN end_date;

ALTER TABLE bookings ADD COLUMN start_at TEXT NOT NULL DEFAULT '';
ALTER TABLE bookings ADD COLUMN end_at   TEXT NOT NULL DEFAULT '';
UPDATE bookings SET start_at = start_date || 'T00:00', end_at = date(end_date, '+1 day') || 'T00:00';
ALTER TABLE bookings DROP COLUMN start_date;
ALTER TABLE bookings DROP COLUMN end_date;

CREATE INDEX offers_spot    ON offers(spot_id, end_at);
CREATE INDEX bookings_offer ON bookings(offer_id, end_at);
CREATE INDEX bookings_user  ON bookings(user_id, end_at);
