-- Which method ml/predict.py used for each prediction:
--   'hybrid_rf' = physics estimate corrected by the trained Random Forest
--   'physics'   = physics estimate only (no trained model yet, or nothing filling)
-- NULL = written before this column existed. The server and predict.py also add it if missing.
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS model TEXT;
