ALTER TABLE sites
  ADD COLUMN IF NOT EXISTS heading NUMERIC(5, 2)
    CHECK (heading IS NULL OR (heading >= 0 AND heading < 360));

ALTER TABLE sensor_readings
  ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE maintenance_events
  ADD COLUMN IF NOT EXISTS note TEXT,
  ADD COLUMN IF NOT EXISTS photo_url TEXT,
  ADD COLUMN IF NOT EXISTS tof_mm_before DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS verification_id BIGSERIAL,
  ADD COLUMN IF NOT EXISTS verification_status TEXT,
  ADD COLUMN IF NOT EXISTS verification_checked_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS maintenance_events_verification_id_idx
  ON maintenance_events (verification_id);

CREATE INDEX IF NOT EXISTS sensor_readings_site_time_idx
  ON sensor_readings (site_id, time DESC);

CREATE TABLE IF NOT EXISTS cleaners (
  cleaner_id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS site_cleaner_assignments (
  assignment_id BIGSERIAL PRIMARY KEY,
  site_id BIGINT NOT NULL REFERENCES sites(site_id) ON DELETE CASCADE,
  cleaner_id BIGINT REFERENCES cleaners(cleaner_id) ON DELETE SET NULL,
  cleaner_name TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'assigned',
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS site_activity (
  activity_id BIGSERIAL PRIMARY KEY,
  site_id BIGINT NOT NULL REFERENCES sites(site_id) ON DELETE CASCADE,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('cleared', 'assigned', 'note')),
  actor TEXT NOT NULL,
  cleaner_name TEXT,
  note TEXT,
  photo_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS site_activity_site_time_idx
  ON site_activity (site_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sedrion_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO sedrion_settings (setting_key, setting_value)
VALUES
  ('fill_threshold', '80'::jsonb),
  ('silent_hours', '24'::jsonb),
  ('low_battery_mv', '3150'::jsonb),
  ('email_alerts_enabled', 'false'::jsonb),
  ('sms_alerts_enabled', 'false'::jsonb),
  ('admin_email', 'null'::jsonb),
  ('admin_phone', 'null'::jsonb)
ON CONFLICT (setting_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS sedrion_alert_state (
  alert_key TEXT PRIMARY KEY,
  site_id BIGINT NOT NULL REFERENCES sites(site_id) ON DELETE CASCADE,
  alert_type TEXT NOT NULL,
  last_sent TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
