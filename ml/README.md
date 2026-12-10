# Fill-time predictions (Random Forest hybrid)

The dashboard's "hours left" comes from `predict.py`, which runs separately from the Node server.
For each site it measures how fast the drain is filling (the **physics estimate**) and, once a
model is trained, multiplies it by a **Random Forest** correction learned from your past cycles.

The site page shows which method made the current forecast:
**Random Forest hybrid** or **Physics estimate**. On the dashboard, hover the ⓘ next to the forecast.

## One-time setup

1. Install Python 3.10+ and the packages:
   ```
   npm run ml:install
   ```
2. Make sure `DATABASE_URL` is set. The scripts read `Sedrion-Code/.env` (then `sedrion-server/.env`),
   the same file the Node server uses, or the variable from your shell. For Supabase, end it with
   `?sslmode=require`.

## Train the Random Forest

```
npm run train            (add -- --plots for predicted-vs-actual charts in ml/reports/plots)
```

Training needs **completed fill cycles**:

- readings (test-tagged readings are ignored), and
- a **"Mark as cleared"** event at the end of each cycle, and
- inside each cycle the sensor must actually reach the site's **full distance** (`full_mm`, set with
  **Edit site**). A cycle that was cleared before it got that full is skipped.

Each site's own calibration is used (Edit site: full distance and empty distance; the global empty
distance in Settings when a site has none). With fewer than 4 usable cycles it still trains, so
you can test the pipeline, but skips the accuracy report; don't quote accuracy until it has 4+.

The model is saved to `ml/models/sedrion_hybrid.joblib`. Commit that file (or copy it) to the
machine that runs `predict.py`. If you change the settings at the top of `features.py`, retrain:
`predict.py` refuses an out-of-date model and falls back to the physics estimate.

## Run predictions

```
npm run predict          (once)
npm run predict:loop     (every 5 minutes; keep it running alongside the server)
```

Each run prints the method in use, for example `Model: hybrid (physics x RF, trained on 6 cycles)`
or `Model: physics only (no trained model yet: run npm run train)`, and one line per sensor.
A sensor with no reading in the last 10 minutes is skipped, so a stopped sensor never shows a
fresh-looking forecast.
