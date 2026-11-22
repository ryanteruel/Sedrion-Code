CREATE TABLE IF NOT EXISTS node_calibrations (
  node_id TEXT PRIMARY KEY,
  tare_mm INTEGER NOT NULL CHECK (tare_mm >= 0),
  tared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  tared_by TEXT
);
