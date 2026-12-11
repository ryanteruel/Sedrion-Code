"""
SEDRION training - hybrid model (physics estimate x Random Forest correction), real data only.

  physics_hours = (tof_now - FULL_MM) / fill_rate
  RF learns     ratio = true_hours_until_full / physics_hours   (usually near 1)
  prediction    = physics_hours * ratio

Data used: sensor_readings (test readings excluded) + maintenance_events ("Mark as cleared" button).
One CYCLE = from one clear to the next. A cycle only counts if the ToF reached that site's full
distance (full_mm, set with "Edit site") in it. Each site's own empty/full calibration is used.

Honest evaluation: whole cycles are held out (never random rows), and the hybrid is compared
against physics-only and a plain RF on raw hours.

Run from the database (reads DATABASE_URL from Sedrion-Code/.env, like the Node server):
       npm run train                    (or: python ml/train_model.py, add --plots for plots)
Run from CSV exports (no database needed):
       python train_model.py --readings sensor_readings.csv --clears maintenance_events.csv [--sites sites.csv] --plots
       sites.csv (optional) needs columns: site_id, full_mm, empty_mm. Without it the defaults are used.
"""
import os
import sys
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
import joblib
from sklearn.ensemble import RandomForestRegressor
from sklearn.model_selection import LeaveOneGroupOut, GroupKFold

import features as F
import sedrion_db

warnings.filterwarnings("ignore", message="pandas only supports SQLAlchemy")

HERE = Path(__file__).resolve().parent
MODELS_DIR = HERE / "models"
REPORTS_DIR = HERE / "reports"
MODEL_PATH = MODELS_DIR / "sedrion_hybrid.joblib"

INCLUDE_FIRST_CYCLE = True   # treat "first reading -> first clear" as a cycle (bucket assumed empty at start)
MIN_CYCLES_FOR_CV = 4        # fewer completed cycles than this: skip the evaluation, just train
BANDS = [0.0, 0.25, 0.5, 0.75, 1.0001]
BAND_LABELS = ["0-25% full", "25-50% full", "50-75% full", "75-100% full"]


def new_rf():
    return RandomForestRegressor(n_estimators=300, min_samples_leaf=5, max_features=0.6,
                                 random_state=0, n_jobs=-1)


# ---------------------------------------------------------------- data
def load_data():
    """Returns (readings, clears, calibration) from the database."""
    conn = sedrion_db.connect()
    # Readings tagged as test data are hidden on the dashboard, so they are left out here too, and so are
    # readings the server's spike filter flagged as suspect (sensor_readings.suspect).
    readings = pd.read_sql(
        "SELECT time, node_id, site_id, tof_mm FROM sensor_readings "
        "WHERE tof_mm >= 0 AND is_test = FALSE AND suspect = FALSE ORDER BY time", conn)
    clears = pd.read_sql("SELECT site_id, cleared_at FROM maintenance_events ORDER BY cleared_at", conn)
    calibration = sedrion_db.site_calibration(conn)
    conn.close()
    return (*_clean(readings, clears), calibration)


def load_csv(readings_path, clears_path, sites_path=None):
    """Same data as load_data(), from exported CSV files.
    readings CSV needs columns: time, node_id, site_id, tof_mm   (sensor_readings table)
    clears   CSV needs columns: site_id, cleared_at              (maintenance_events table)
    sites    CSV (optional):    site_id, full_mm, empty_mm       (each site's calibration)"""
    readings = pd.read_csv(readings_path)
    clears = pd.read_csv(clears_path)
    checks = [("readings", readings, {"time", "node_id", "site_id", "tof_mm"}),
              ("clears", clears, {"site_id", "cleared_at"})]
    sites = pd.read_csv(sites_path) if sites_path else None
    if sites is not None:
        checks.append(("sites", sites, {"site_id", "full_mm", "empty_mm"}))
    for name, df, need in checks:
        missing = need - set(df.columns)
        if missing:
            sys.exit(f"The {name} CSV is missing column(s): {sorted(missing)}. "
                     f"Columns found: {list(df.columns)}")
    if "is_test" in readings.columns:
        readings = readings[~readings["is_test"].astype(str).str.lower().isin(["true", "t", "1"])]
    calibration = {}
    if sites is None:
        print(f"  no --sites CSV: using default calibration (full {F.DEFAULT_FULL_MM} mm, "
              f"empty {F.DEFAULT_EMPTY_MM} mm) for every site")
    else:
        for row in sites.itertuples():
            full = F.DEFAULT_FULL_MM if pd.isna(row.full_mm) else float(row.full_mm)
            empty = F.DEFAULT_EMPTY_MM if pd.isna(row.empty_mm) else float(row.empty_mm)
            calibration[int(row.site_id)] = (full, empty)
    return (*_clean(readings, clears), calibration)


def _clean(readings, clears):
    """Parse times (timestamps with no timezone are treated as UTC) and drop unusable rows."""
    readings = readings.copy()
    clears = clears.copy()
    readings["time"] = pd.to_datetime(readings["time"], utc=True, errors="coerce")
    clears["cleared_at"] = pd.to_datetime(clears["cleared_at"], utc=True, errors="coerce")
    readings["tof_mm"] = pd.to_numeric(readings["tof_mm"], errors="coerce")
    readings["site_id"] = pd.to_numeric(readings["site_id"], errors="coerce")
    clears["site_id"] = pd.to_numeric(clears["site_id"], errors="coerce")
    readings = readings.dropna(subset=["time", "tof_mm", "site_id", "node_id"])
    readings = readings[readings["tof_mm"] >= 0]
    clears = clears.dropna(subset=["cleared_at", "site_id"])
    readings["site_id"] = readings["site_id"].astype(int)
    clears["site_id"] = clears["site_id"].astype(int)
    return readings.sort_values("time").reset_index(drop=True), clears.sort_values("cleared_at").reset_index(drop=True)


def iter_cycles(node_df, clear_times):
    """Yield (start, end, readings) for every COMPLETED cycle of one node."""
    clear_times = sorted(clear_times)
    if not clear_times:
        return
    first = node_df["time"].min()
    starts = list(clear_times)
    if INCLUDE_FIRST_CYCLE and first < clear_times[0]:
        starts.insert(0, first)
    for start in starts:
        ends = [c for c in clear_times if c > start]
        if not ends:
            continue                      # no clear after this start -> cycle not finished yet
        end = ends[0]
        seg = node_df[(node_df["time"] >= start) & (node_df["time"] < end)]
        if len(seg) >= F.MIN_POINTS:
            yield start, end, seg


def build_dataset(readings, clears, calibration):
    frames = []
    for node_id, node_df in readings.groupby("node_id"):
        site_id = node_df["site_id"].iloc[-1]
        full_mm, empty_mm = calibration.get(int(site_id), (F.DEFAULT_FULL_MM, F.DEFAULT_EMPTY_MM))
        clear_times = clears.loc[clears["site_id"] == site_id, "cleared_at"].tolist()
        for start, end, seg in iter_cycles(node_df, clear_times):
            cid = f"{node_id}@{start.strftime('%m-%d %H:%M')}"
            t_full = F.hours_to_full(seg, start, full_mm)
            if t_full is None:
                print(f"  skipped {cid}: ToF never reached site {site_id}'s full distance "
                      f"({full_mm:g} mm) before it was cleared")
                continue
            rows = F.cycle_features(seg, start, full_mm, empty_mm)
            if rows.empty:
                print(f"  skipped {cid}: could not measure a fill rate")
                continue
            rows["true_hours"] = t_full - rows["time_since_clear_hours"]
            rows = rows[(rows["true_hours"] > 0) & rows["physics_hours"].notna()].copy()
            if rows.empty:
                print(f"  skipped {cid}: no rows with debris actually entering")
                continue
            rows["ratio"] = (rows["true_hours"] / rows["physics_hours"]).clip(*F.RATIO_CLIP)
            rows["cycle_id"] = cid
            rows["node_id"] = node_id
            rows["cycle_full_h"] = t_full
            frames.append(rows)
    if not frames:
        return pd.DataFrame()
    return pd.concat(frames, ignore_index=True)


# ---------------------------------------------------------------- evaluation
def cross_validate(df):
    """Hold out whole cycles. Returns one row per test reading with all three predictions."""
    X = df[F.FEATURES]
    groups = df["cycle_id"]
    n_cycles = groups.nunique()
    splitter = LeaveOneGroupOut() if n_cycles <= 20 else GroupKFold(n_splits=5)

    out = []
    for tr, te in splitter.split(X, df["true_hours"], groups):
        hybrid_rf = new_rf().fit(X.iloc[tr], df["ratio"].iloc[tr])
        raw_rf = new_rf().fit(X.iloc[tr], df["true_hours"].iloc[tr])
        test = df.iloc[te].copy()
        ratio = np.clip(hybrid_rf.predict(X.iloc[te]), *F.RATIO_CLIP)
        test["pred_physics"] = test["physics_hours"]
        test["pred_rf_only"] = np.clip(raw_rf.predict(X.iloc[te]), 0, F.MAX_HOURS)
        test["pred_hybrid"] = np.clip(test["physics_hours"] * ratio, 0, F.MAX_HOURS)
        out.append(test)
    return pd.concat(out, ignore_index=True)


WITHIN_MIN = 30   # a prediction "hits" if it is within this many minutes of the real time-to-full


def metrics_table(cv, methods):
    """MAE, RMSE, R2, sMAPE / accuracy % and hit rate for each method, over all held-out rows."""
    y = cv["true_hours"].to_numpy(dtype=float)
    rows = {}
    for name, col in methods.items():
        p = cv[col].to_numpy(dtype=float)
        err = p - y
        mae = float(np.mean(np.abs(err)))
        rmse = float(np.sqrt(np.mean(err ** 2)))
        ss_res = float(np.sum(err ** 2))
        ss_tot = float(np.sum((y - y.mean()) ** 2))
        r2 = 1 - ss_res / ss_tot if ss_tot > 0 else float("nan")
        # sMAPE (symmetric MAPE): |error| / ((|predicted| + |actual|) / 2). Unlike plain MAPE it stays
        # within 0-200% and does not explode when the true time-to-full is near zero (bucket almost full).
        denom = (np.abs(p) + np.abs(y)) / 2
        ok = denom > 1e-9
        smape = float(np.mean(np.abs(err[ok]) / denom[ok]) * 100) if ok.any() else float("nan")
        hit = float(np.mean(np.abs(err) <= WITHIN_MIN / 60) * 100)
        rows[name] = {
            "MAE (h)": round(mae, 3),
            "RMSE (h)": round(rmse, 3),
            "R2": round(r2, 3),
            "sMAPE (%)": round(smape, 1),
            "Accuracy (%) = 100 - sMAPE": round(max(0.0, 100 - smape), 1) if smape == smape else float("nan"),
            f"Within +/-{WITHIN_MIN} min (%)": round(hit, 1),
        }
    return pd.DataFrame(rows).T


def report(cv):
    methods = {"Physics only": "pred_physics", "RF only (raw hours)": "pred_rf_only", "HYBRID": "pred_hybrid"}
    for col in methods.values():
        cv[f"err_{col}"] = (cv[col] - cv["true_hours"]).abs()

    print("\n=== MAE in HOURS on held-out cycles (lower is better) ===")
    summary = pd.DataFrame({name: [cv[f"err_{col}"].mean()] for name, col in methods.items()},
                           index=["All rows"])
    cv["band"] = pd.cut(cv["pct_full"], BANDS, labels=BAND_LABELS, right=False)
    for label in BAND_LABELS:
        sub = cv[cv["band"] == label]
        if len(sub):
            summary.loc[label] = [sub[f"err_{col}"].mean() for col in methods.values()]
    print(summary.round(3).to_string())

    print("\n=== Accuracy metrics on held-out cycles (all rows) ===")
    print(metrics_table(cv, methods).to_string())

    print("\n=== Per cycle (MAE in hours) ===")
    per = cv.groupby("cycle_id").agg(
        full_after_h=("cycle_full_h", "first"),
        rows=("true_hours", "size"),
        physics=("err_pred_physics", "mean"),
        rf_only=("err_pred_rf_only", "mean"),
        hybrid=("err_pred_hybrid", "mean"))
    print(per.round(3).to_string())

    REPORTS_DIR.mkdir(exist_ok=True)
    summary.to_csv(REPORTS_DIR / "cv_summary.csv")
    metrics_table(cv, methods).to_csv(REPORTS_DIR / "cv_metrics.csv")
    per.to_csv(REPORTS_DIR / "cv_per_cycle.csv")
    cv.to_csv(REPORTS_DIR / "cv_rows.csv", index=False)
    print(f"\nSaved tables to {REPORTS_DIR}")

    best = summary.loc["All rows"].idxmin()
    if best != "HYBRID":
        print(f"NOTE: '{best}' beat the hybrid on these cycles. Report that honestly; it is a valid result.")


def save_plots(cv):
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        print("matplotlib not installed, skipping plots (pip install matplotlib)")
        return
    out = REPORTS_DIR / "plots"
    out.mkdir(parents=True, exist_ok=True)
    for cid, g in cv.groupby("cycle_id"):
        g = g.sort_values("time_since_clear_hours")
        fig, ax = plt.subplots(figsize=(6, 4))
        ax.plot(g["time_since_clear_hours"], g["true_hours"], "k-", lw=2, label="actual")
        ax.plot(g["time_since_clear_hours"], g["pred_physics"], "--", label="physics only")
        ax.plot(g["time_since_clear_hours"], g["pred_rf_only"], ":", label="RF only")
        ax.plot(g["time_since_clear_hours"], g["pred_hybrid"], "-", label="hybrid")
        ax.set_xlabel("hours since cleared")
        ax.set_ylabel("hours until full")
        ax.set_title(f"Cycle {cid}")
        ax.legend()
        fig.tight_layout()
        safe = "".join(c if c.isalnum() else "_" for c in cid)
        fig.savefig(out / f"cycle_{safe}.png", dpi=150)
        plt.close(fig)
    print(f"Saved plots to {out}")


# ---------------------------------------------------------------- main
def main():
    print("Loading data...")
    args = sys.argv[1:]
    def arg(flag):
        return args[args.index(flag) + 1] if flag in args and args.index(flag) + 1 < len(args) else None
    if arg("--readings") or arg("--clears"):
        if not (arg("--readings") and arg("--clears")):
            sys.exit("CSV mode needs both:  --readings <file.csv> --clears <file.csv>")
        readings, clears, calibration = load_csv(arg("--readings"), arg("--clears"), arg("--sites"))
    else:
        readings, clears, calibration = load_data()
    print(f"  {len(readings)} readings, {len(clears)} clear events")

    df = build_dataset(readings, clears, calibration)
    if df.empty:
        sys.exit("No usable cycles yet. You need readings plus 'Mark as cleared' events, and the ToF "
                 "must reach the site's full distance (full_mm) inside each cycle.")
    n_cycles = df["cycle_id"].nunique()
    print(f"  usable: {n_cycles} cycles, {len(df)} training rows")

    if n_cycles >= MIN_CYCLES_FOR_CV:
        cv = cross_validate(df)
        report(cv)
        if "--plots" in sys.argv:
            save_plots(cv)
    else:
        print(f"Only {n_cycles} usable cycle(s): skipping evaluation (need {MIN_CYCLES_FOR_CV}+). "
              "Training anyway so you can test the pipeline, but do NOT report any accuracy yet.")

    final = new_rf().fit(df[F.FEATURES], df["ratio"])
    MODELS_DIR.mkdir(exist_ok=True)
    joblib.dump({"model": final, "features": F.FEATURES, "config": F.config_snapshot(),
                 "trained_on": {"cycles": int(n_cycles), "rows": int(len(df))}}, MODEL_PATH)
    print(f"\nSaved final model (trained on ALL cycles) to {MODEL_PATH}")


if __name__ == "__main__":
    main()
