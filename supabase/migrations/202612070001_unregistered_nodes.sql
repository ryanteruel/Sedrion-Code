-- Sensors that send readings before they are registered to a site.
-- The server also creates this table automatically if it is missing.
CREATE TABLE IF NOT EXISTS unregistered_nodes (
  node_id TEXT PRIMARY KEY,
  device_id INT,
  last_tof_mm DOUBLE PRECISION,
  battery_mv DOUBLE PRECISION,
  rssi INT,
  packet_count INT NOT NULL DEFAULT 1,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
