-- Visningsinställningar per användare (tillgänglighet), följer med mellan enheter
ALTER TABLE users ADD COLUMN text_size TEXT NOT NULL DEFAULT 'normal';      -- normal | large | xlarge
ALTER TABLE users ADD COLUMN theme     TEXT NOT NULL DEFAULT 'system';      -- system | light | dark | high_contrast
ALTER TABLE users ADD COLUMN density   TEXT NOT NULL DEFAULT 'comfortable'; -- comfortable | compact
