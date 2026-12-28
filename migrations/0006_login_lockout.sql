-- Spärr mot lösenordsgissning per konto: räkna misslyckade inloggningar och
-- spärra kontot en stund efter för många. Nollställs vid lyckad inloggning
-- och när användaren väljer nytt lösenord via länk.
ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until  TEXT;
