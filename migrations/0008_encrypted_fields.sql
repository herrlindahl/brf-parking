-- Telefonnummer och lägenhet lagras krypterade (se src/fields.ts).
-- apartment_key är en HMAC av den normaliserade lägenheten, så att medlemmar i samma
-- lägenhet kan matchas utan att lägenheten syns i klartext. Befintliga värden krypteras
-- av appen vid första anropet efter utrullning.
ALTER TABLE users ADD COLUMN apartment_key TEXT;
CREATE INDEX users_apartment_key ON users (apartment_key);
