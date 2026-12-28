-- När senaste "glömt lösenord"-mejl skickades (spärr mot upprepade utskick)
ALTER TABLE users ADD COLUMN reset_sent_at TEXT;
