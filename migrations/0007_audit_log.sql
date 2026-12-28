-- Händelselogg: vem gjorde vad och när. Läses av admin, kan inte ändras.
-- Ingen främmande nyckel till users: posterna ska finnas kvar även om medlemmen tas bort,
-- därför sparas också namnet som det var vid händelsen.
CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,            -- UTC, ISO 8601 (t.ex. 2026-12-28T10:15:00.000Z)
  actor_id   INTEGER,
  actor_name TEXT,
  action     TEXT NOT NULL,            -- t.ex. 'booking.create'; kategori före punkten
  details    TEXT NOT NULL DEFAULT '',
  ip         TEXT                      -- bara för inloggningshändelser
);
CREATE INDEX audit_log_at ON audit_log (at);

-- Poster kan aldrig ändras ...
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'Loggen kan inte ändras');
END;

-- ... och tas bara bort när de är äldre än 45 dagar (den nattliga rensningen).
CREATE TRIGGER audit_log_keep_45_days BEFORE DELETE ON audit_log
WHEN OLD.at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-45 days')
BEGIN
  SELECT RAISE(ABORT, 'Loggposter sparas i 45 dagar');
END;
