-- Egenskaper för parkeringsplatser
ALTER TABLE spots ADD COLUMN accessible INTEGER NOT NULL DEFAULT 0; -- handikappplats
ALTER TABLE spots ADD COLUMN charger    INTEGER NOT NULL DEFAULT 0; -- laddplats
