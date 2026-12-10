const db = require('./db');
const { fullnessPercent, normaliseSettings, siteThresholds } = require('./fullness');

// Routine measurement pushes go to every active user's topic, so keep them infrequent.
// NTFY_MEASUREMENT_MINUTES=0 turns them off (threshold alerts still go out).
const MEASUREMENT_INTERVAL_MS = Math.max(0, Number(process.env.NTFY_MEASUREMENT_MINUTES ?? 30)) * 60 * 1000;
const lastMeasurementAt = new Map();
// Critical push debounce + hysteresis: send after CONFIRM_READINGS consecutive readings at or above
// the fill threshold; re-arm only once fill drops RESET_MARGIN points below it.
const CONFIRM_READINGS = 3;
const RESET_MARGIN = 10;
const criticalState = new Map();   // nodeId -> { count, alerted }

async function sendToAllTopics({ title, message, priority = 'default', tags = '' }) {
  const topics = await db.getNtfyTopics();
  if (!topics.length) return;

  const results = await Promise.allSettled(topics.map(topic => fetch(
    `https://ntfy.sh/${encodeURIComponent(topic)}`,
    {
      method: 'POST',
      headers: {
        Title: title,
        Priority: priority,
        ...(tags ? { Tags: tags } : {}),
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: message,
    }
  )));

  for (const result of results) {
    if (result.status === 'rejected') {
      console.error('[ntfy] Publish failed:', result.reason.message);
    } else if (!result.value.ok) {
      console.error(`[ntfy] Publish failed: HTTP ${result.value.status}`);
    }
  }
}

async function notifyReading({ nodeId, siteId, tofMm, rain, batteryMv, mode }) {
  const now = Date.now();
  // Same calibration and thresholds as the dashboard (site full_mm/empty_mm, site or global fill_threshold).
  const [site, rawSettings] = await Promise.all([
    db.getSiteById(siteId).catch(() => null),
    db.getDashboardSettings().catch(() => ({})),
  ]);
  const settings = normaliseSettings(rawSettings);
  const pct = fullnessPercent({ tof_mm: tofMm }, site || {}, settings.empty_mm);
  if (pct == null) return;
  const level = Math.round(pct);
  const { fill: fillThreshold } = siteThresholds(site || {}, settings);
  const st = criticalState.get(nodeId) || { count: 0, alerted: false };
  st.count = pct >= fillThreshold ? st.count + 1 : 0;
  if (st.alerted && pct < fillThreshold - RESET_MARGIN) st.alerted = false;
  const sendCritical = !st.alerted && st.count >= CONFIRM_READINGS;
  if (sendCritical) st.alerted = true;
  criticalState.set(nodeId, st);

  if (sendCritical) {
    try {
      await sendToAllTopics({
        title: 'Sedrion: drain needs clearing',
        message: `${site?.name || `Site ${siteId}`} — Node ${nodeId} has reached ${level}% full (ToF ${tofMm} mm).`,
        priority: 'high',
        tags: 'warning,water',
      });
    } catch (err) {
      console.error('[ntfy] Alert error:', err.message);
    }
  }

  if (!MEASUREMENT_INTERVAL_MS) return;
  if (now - (lastMeasurementAt.get(nodeId) || 0) < MEASUREMENT_INTERVAL_MS) return;
  lastMeasurementAt.set(nodeId, now);

  try {
    const details = [
      `Node: ${nodeId}`,
      `ToF distance: ${tofMm} mm`,
      `Estimated fill: ${level}%`,
      `Rain: ${rain ?? 0}%`,
      `Battery: ${batteryMv == null ? 'n/a' : `${(Number(batteryMv) / 1000).toFixed(2)} V`}`,
      `Mode: ${mode || 'operational'}`,
      `Updated: ${new Date(now).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}`,
    ].join('\n');
    await sendToAllTopics({
      title: `Sedrion measurement: ${site?.name || `Site ${siteId}`}`,
      message: details,
    });
  } catch (err) {
    console.error('[ntfy] Measurement error:', err.message);
  }
}

module.exports = { notifyReading };
