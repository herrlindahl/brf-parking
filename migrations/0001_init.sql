-- Medlemmar / användare
CREATE TABLE users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone          TEXT,
  apartment      TEXT,
  role           TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  password_hash  TEXT,
  invite_hash    TEXT UNIQUE,
  invite_expires TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Inloggningssessioner (id = SHA-256 av cookie-token)
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Parkeringsplatser, user_id = den som har platsen (NULL = ledig)
CREATE TABLE spots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  number      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX spots_user ON spots(user_id);

-- Parkeringskö, sorteras på position
CREATE TABLE queue (
  user_id  INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Perioder då en platsinnehavare lånar ut sin plats (datum inklusive)
CREATE TABLE offers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  spot_id    INTEGER NOT NULL REFERENCES spots(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  note       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX offers_spot ON offers(spot_id, end_date);

-- Bokningar av utlagda perioder (datum inklusive)
CREATE TABLE bookings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id   INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  phone      TEXT NOT NULL,
  reg_number TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX bookings_offer ON bookings(offer_id, end_date);
CREATE INDEX bookings_user ON bookings(user_id, end_date);
