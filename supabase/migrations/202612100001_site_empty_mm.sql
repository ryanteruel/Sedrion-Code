-- Per-site "empty distance": the ToF reading (mm) when that site's bucket is empty.
-- NULL means the site uses the global empty_mm from Settings (sedrion_settings).
-- The server also adds this column automatically on startup if it is missing.
ALTER TABLE sites ADD COLUMN IF NOT EXISTS empty_mm INTEGER;
