"""
SEDRION shared feature code.

train_model.py and predict.py BOTH import this file, so the features are computed
exactly the same way when training and when predicting live. Do not copy this logic.

Hybrid model in one line:
    physics_hours = (tof_now - FULL_MM) / fill_rate          (how fast it is filling NOW)
    prediction    = physics_hours * RF(features)             (RF learns the correction)
"""
import numpy as np
import pandas as pd

# ================= SET THESE TO MATCH YOUR RIG, THEN DO NOT CHANGE THEM =================
EMPTY_MM  = 500      # ToF reading when the bucket / drain is empty
FULL_MM   = 100      # ToF reading that counts as FULL (the number written in your notebook)
SAMPLE_INTERVAL_S = 5   # seconds between readings (CYCLE_MS in the node firmware). 300 = every 5 min
SHORT_MIN = 3        # wanted short fill-rate window in minutes (about 10% of a typical cycle)
LONG_MIN  = 10       # wanted long fill-rate window in minutes  (about 40% of a typical cycle)
MIN_RATE  = 5.0      # mm/hour. Below this we say "no fill in progress"
MAX_HOURS = 168.0    # no prediction is ever larger than this (1 week)
# ========================================================================================
# If you change anything above, retrain: predict.py refuses to use a model trained with
# different settings.

# A window must hold enough readings to fit a line, so it is stretched when readings are slow:
# at 5 s readings the windows stay 3 / 10 min; at 5 min readings they become 30 / 90 min.
SHORT_READINGS = 6
LONG_READINGS  = 18
SHORT_WIN = max(SHORT_MIN, SHORT_READINGS * SAMPLE_INTERVAL_S / 60.0)   # effective, minutes
LONG_WIN  = max(LONG_MIN,  LONG_READINGS * SAMPLE_INTERVAL_S / 60.0)    # effective, minutes

MEDIAN_N     = 5 if SAMPLE_INTERVAL_S <= 60 else 3   # median filter (fewer points when readings are slow)
MIN_POINTS   = 4            # least readings needed inside a window to fit a rate
EVAL_EVERY_S = max(30, SAMPLE_INTERVAL_S)   # training rows: at most one per reading (neighbours are near-duplicates)
RATIO_CLIP   = (0.2, 5.0)   # true_hours / physics_hours is clipped to this range

FEATURES = ["rate_short", "rate_long", "rate_accel", "pct_full", "time_since_clear_hours"]


def config_snapshot():
    return {
        "EMPTY_MM": EMPTY_MM, "FULL_MM": FULL_MM, "SAMPLE_INTERVAL_S": SAMPLE_INTERVAL_S,
        "SHORT_WIN": SHORT_WIN, "LONG_WIN": LONG_WIN,
        "MIN_RATE": MIN_RATE, "MAX_HOURS": MAX_HOURS, "MEDIAN_N": MEDIAN_N,
        "MIN_POINTS": MIN_POINTS, "FEATURES": list(FEATURES),
    }


def smooth_tof(tof):
    """Causal median filter (only looks at the past) so live and training match."""
    return pd.Series(np.asarray(tof, dtype=float)).rolling(MEDIAN_N, min_periods=1).median().to_numpy()


def _fill_rate(t_h, y, i, window_h):
    """Fill rate in mm/hour at reading i (positive = filling, i.e. the ToF distance is shrinking).
    Straight-line fit over the last `window_h` hours. NaN if there is not enough data yet."""
    lo = int(np.searchsorted(t_h, t_h[i] - window_h, side="left"))
    seg_t, seg_y = t_h[lo:i + 1], y[lo:i + 1]
    if len(seg_t) < MIN_POINTS or (seg_t[-1] - seg_t[0]) < 0.5 * window_h:
        return np.nan
    slope = np.polyfit(seg_t - seg_t[0], seg_y, 1)[0]
    return -float(slope)


def feature_row(t_h, tof_s, i):
    """Features at reading i of ONE cycle.
    t_h   : hours since the cycle started (sorted numpy array)
    tof_s : smoothed ToF readings in mm (same length)
    Returns a dict, or None if there is not enough history to measure a fill rate yet."""
    rate_short = _fill_rate(t_h, tof_s, i, SHORT_WIN / 60.0)
    if np.isnan(rate_short):
        return None
    rate_long = _fill_rate(t_h, tof_s, i, LONG_WIN / 60.0)
    if np.isnan(rate_long):                       # early in the cycle: no long history yet
        rate_long, accel = rate_short, 1.0
    else:
        rate_long = max(rate_long, 0.0)
        # "is the debris flow speeding up?"  (starting from ~0 counts as speeding up)
        accel = float(np.clip(rate_short / max(rate_long, MIN_RATE), 0.0, 5.0))

    remaining = max(tof_s[i] - FULL_MM, 0.0)
    pct_full = float(np.clip((EMPTY_MM - tof_s[i]) / (EMPTY_MM - FULL_MM), 0.0, 1.0))

    if rate_short >= MIN_RATE:
        physics_hours = min(remaining / rate_short, MAX_HOURS)
    else:
        physics_hours = np.nan                    # nothing is entering right now

    return {
        "rate_short": rate_short,
        "rate_long": rate_long,
        "rate_accel": accel,
        "pct_full": pct_full,
        "time_since_clear_hours": float(t_h[i]),
        "remaining_mm": float(remaining),
        "tof_smooth": float(tof_s[i]),
        "physics_hours": physics_hours,
    }


def cycle_features(df, cycle_start):
    """Feature rows for one cycle. df needs columns `time` (tz-aware) and `tof_mm`.
    One row per EVAL_EVERY_S seconds, starting once a fill rate can be measured."""
    df = df.sort_values("time").reset_index(drop=True)
    if df.empty:
        return pd.DataFrame()
    t_h = ((df["time"] - cycle_start).dt.total_seconds() / 3600.0).to_numpy()
    tof_s = smooth_tof(df["tof_mm"].to_numpy())
    rows, idxs, last_t = [], [], -1e9
    for i in range(len(df)):
        if (t_h[i] - last_t) * 3600.0 < EVAL_EVERY_S:
            continue
        r = feature_row(t_h, tof_s, i)
        if r is None:
            continue
        rows.append(r)
        idxs.append(i)
        last_t = t_h[i]
    out = pd.DataFrame(rows)
    if not out.empty:
        out["time"] = df["time"].iloc[idxs].reset_index(drop=True)
    return out


def hours_to_full(df, cycle_start):
    """Hours from cycle start until the smoothed ToF first reaches FULL_MM. None if it never does."""
    df = df.sort_values("time").reset_index(drop=True)
    if df.empty:
        return None
    tof_s = smooth_tof(df["tof_mm"].to_numpy())
    hit = np.flatnonzero(tof_s <= FULL_MM)
    if len(hit) == 0:
        return None
    return float((df["time"].iloc[hit[0]] - cycle_start).total_seconds() / 3600.0)
