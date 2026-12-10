-- Per-site alert thresholds (% full). NULL = use the global Settings thresholds.
-- The server also adds these on startup (db.ensureIndexes).
ALTER TABLE sites ADD COLUMN IF NOT EXISTS warn_threshold INTEGER;
ALTER TABLE sites ADD COLUMN IF NOT EXISTS fill_threshold INTEGER;
