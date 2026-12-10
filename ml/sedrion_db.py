"""
Database helpers shared by train_model.py and predict.py.

- DATABASE_URL is read from the environment, or from the same .env files the Node server
  uses (Sedrion-Code/.env, then sedrion-server/.env), so one setting works for both.
- Site calibration matches the dashboard exactly (sedrion-server/fullness.js):
      full_mm  = sites.full_mm,  else 50
      empty_mm = sites.empty_mm, else the global empty_mm in Settings, else 207
"""
import os
import sys
from pathlib import Path

import features as F

ROOT = Path(__file__).resolve().parent.parent


def load_env():
    """Fill os.environ from the first .env file found. Values already set are kept."""
    for path in (ROOT / ".env", ROOT / "sedrion-server" / ".env"):
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip().removeprefix("export ").strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            os.environ.setdefault(key, value)
        return


def connect():
    load_env()
    url = os.environ.get("DATABASE_URL")
    if not url:
        sys.exit("DATABASE_URL is not set. Put it in Sedrion-Code/.env (same as the Node server) "
                 "or set it in your shell. End it with ?sslmode=require for Supabase.")
    import psycopg2
    return psycopg2.connect(url)


# to_jsonb(s) reads empty_mm without failing on databases where the column hasn't been added yet.
CALIBRATION_SQL = f"""
    SELECT s.site_id,
           COALESCE(s.full_mm, {F.DEFAULT_FULL_MM})::float AS full_mm,
           COALESCE(
             (to_jsonb(s) ->> 'empty_mm')::numeric,
             (SELECT (setting_value #>> '{{}}')::numeric FROM sedrion_settings WHERE setting_key = 'empty_mm'),
             {F.DEFAULT_EMPTY_MM}
           )::float AS empty_mm
    FROM sites s
"""


def site_calibration(conn):
    """{site_id: (full_mm, empty_mm)} for every site."""
    cur = conn.cursor()
    cur.execute(CALIBRATION_SQL)
    rows = cur.fetchall()
    cur.close()
    return {int(site_id): (float(full), float(empty)) for site_id, full, empty in rows}
