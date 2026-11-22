"""
SEDRION predictor - hybrid model (physics estimate x Random Forest correction), real data only.

Per node:
  1. Find when the site was last cleared (the current cycle starts there).
  2. Measure the fill rate from the recent ToF readings.
  3. physics_hours = (tof_now - FULL_MM) / fill_rate, then multiply by the RF correction.
  If models/sedrion_hybrid.joblib does not exist yet (or was trained with different settings),
  it falls back to physics only and labels the output that way. No simulated data is used anywhere.

One prediction per SITE is written to the predictions table (the soonest-to-fill node wins).

Run once:   python predict.py          Run forever (every 5 min):   python predict.py --loop
Set DATABASE_URL first (end it with ?sslmode=require).
"""
import os
import sys
import time
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
import joblib

import features as F

warnings.filterwarnings("ignore", message="pandas only supports SQLAlchemy")

MODEL_PATH = Path(__file__).resolve().parent / "models" / "sedrion_hybrid.joblib"
LOOP_EVERY_MIN = 5
STALE_MIN = max(10.0, 3 * F.SAMPLE_INTERVAL_S / 60.0)   # newest reading older than this = node offline


# ---------------------------------------------------------------- pure logic (no database)
def predict_hours(recent, cycle_start, model):
    """recent: DataFrame with `time` (tz-aware) and `tof_mm`, sorted, covering at least the last
    LONG_MIN minutes of this cycle. Returns (hours, note) or (None, reason)."""
    if recent.empty:
        return None, "no valid readings"
    t_h = ((recent["time"] - cycle_start).dt.total_seconds() / 3600.0).to_numpy()
    tof_s = F.smooth_tof(recent["tof_mm"].to_numpy())
    i = len(recent) - 1

    if tof_s[i] <= F.FULL_MM:
        return 0.0, "already full"
    r = F.feature_row(t_h, tof_s, i)
    if r is None:
        return None, "not enough recent readings to measure a fill rate yet"
    if np.isnan(r["physics_hours"]):
        return F.MAX_HOURS, f"no fill in progress (rate {r['rate_short']:.1f} mm/h)"

    hours = r["physics_hours"]
    if model is not None:
        X = pd.DataFrame([[r[f] for f in F.FEATURES]], columns=F.FEATURES)
        ratio = float(np.clip(model.predict(X)[0], *F.RATIO_CLIP))
        hours *= ratio
    return float(np.clip(hours, 0.0, F.MAX_HOURS)), f"rate {r['rate_short']:.1f} mm/h, {r['pct_full'] * 100:.0f}% full"


def load_model():
    """Returns (model or None, label)."""
    if not MODEL_PATH.exists():
        return None, "physics only (no trained model yet)"
    bundle = joblib.load(MODEL_PATH)
    if bundle.get("config") != F.config_snapshot():
        print("WARNING: features.py settings changed since the model was trained -> retrain with "
              "train_model.py. Using physics only for now.")
        return None, "physics only (model out of date, retrain)"
    return bundle["model"], "hybrid (physics x RF)"


# ---------------------------------------------------------------- database helpers
def get_site_id(conn, node_id):
    r = pd.read_sql("SELECT site_id FROM nodes WHERE node_id = %(n)s", conn, params={"n": node_id})
    if r.empty or pd.isna(r.iloc[0]["site_id"]):
        return None
    return int(r.iloc[0]["site_id"])


def get_last_clear_time(conn, site_id, now):
    """maintenance_events is keyed by SITE (see db.insertClearEvent)."""
    r = pd.read_sql(
        "SELECT cleared_at FROM maintenance_events WHERE site_id = %(s)s AND cleared_at <= %(now)s "
        "ORDER BY cleared_at DESC LIMIT 1", conn, params={"s": site_id, "now": now})
    return None if r.empty else pd.to_datetime(r.iloc[0]["cleared_at"], utc=True)


def predict_node(conn, node_id, model):
    latest = pd.read_sql(
        "SELECT time FROM sensor_readings WHERE node_id = %(n)s AND tof_mm >= 0 ORDER BY time DESC LIMIT 1",
        conn, params={"n": node_id})
    if latest.empty:
        print(f"{node_id}: no valid readings yet")
        return None, None
    latest_time = pd.to_datetime(latest.iloc[0]["time"], utc=True)

    # A node that stopped reporting must not keep producing fresh-looking predictions.
    age_min = (pd.Timestamp.now(tz="UTC") - latest_time).total_seconds() / 60.0
    if age_min > STALE_MIN:
        print(f"{node_id}: last reading was {age_min:.0f} min ago (node offline?), skipping")
        return None, None

    site_id = get_site_id(conn, node_id)
    if site_id is None:
        print(f"{node_id}: not registered to a site, skipping")
        return None, None

    cycle_start = get_last_clear_time(conn, site_id, latest_time)
    if cycle_start is None:                       # never cleared: assume it started empty at the first reading
        first = pd.read_sql("SELECT MIN(time) AS t FROM sensor_readings WHERE node_id = %(n)s",
                            conn, params={"n": node_id})
        cycle_start = pd.to_datetime(first.iloc[0]["t"], utc=True)
        print(f"{node_id}: no clear event logged, counting from first reading")

    window_start = max(cycle_start, latest_time - pd.Timedelta(minutes=2 * F.LONG_WIN))
    recent = pd.read_sql(
        "SELECT time, tof_mm FROM sensor_readings WHERE node_id = %(n)s AND time >= %(t0)s "
        "AND tof_mm >= 0 ORDER BY time",
        conn, params={"n": node_id, "t0": window_start.to_pydatetime()})
    recent["time"] = pd.to_datetime(recent["time"], utc=True)

    hours, note = predict_hours(recent, cycle_start, model)
    if hours is None:
        print(f"{node_id}: {note}")
        return None, None
    return site_id, (hours, note)


def run_once():
    url = os.environ.get("DATABASE_URL")
    if not url:
        sys.exit("DATABASE_URL is not set. Set it to your database URL (end it with ?sslmode=require).")
    import psycopg2
    conn = psycopg2.connect(url)
    model, label = load_model()

    node_ids = pd.read_sql("SELECT DISTINCT node_id FROM sensor_readings", conn)["node_id"].tolist()
    per_site = {}
    for node_id in node_ids:
        try:
            site_id, res = predict_node(conn, node_id, model)
        except Exception as exc:
            conn.rollback()
            print(f"{node_id}: failed -> {exc}")
            continue
        if res is None:
            continue
        hours, note = res
        print(f"{node_id} (site {site_id}): ~{hours:.2f} h until full  [{label}; {note}]")
        per_site[site_id] = min(hours, per_site.get(site_id, hours))

    cur = conn.cursor()
    for site_id, hours in per_site.items():
        cur.execute("INSERT INTO predictions (site_id, predicted_at, predicted_hours_remaining) "
                    "VALUES (%s, NOW(), %s)", (site_id, hours))
    conn.commit()
    conn.close()


if __name__ == "__main__":
    if "--loop" in sys.argv:
        while True:
            run_once()
            time.sleep(LOOP_EVERY_MIN * 60)
    else:
        run_once()