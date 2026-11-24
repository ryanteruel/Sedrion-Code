const db = require('./db');

const MEASUREMENT_INTERVAL_MS = 10_000;
const ALERT_THRESHOLD_PCT = 80; // matches dashboard's "Needs clearing" threshold
const lastMeasurementAt = new Map();
const wasCritical = new Map();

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

function fillPercent(tofMm) {
  // Same scale as public/app.js: 207 mm empty, 50 mm full unless site settings override it.
  return Math.max(0, Math.min(100, (207 - tofMm) / (207 - 50) * 100));
}

async function notifyReading({ nodeId, siteId, tofMm, rain, batteryMv, mode }) {
  const now = Date.now();
  const pct = fillPercent(Number(tofMm));
  const level = Math.round(pct);
  const critical = pct >= ALERT_THRESHOLD_PCT;
  const previousCritical = wasCritical.get(nodeId) === true;
  wasCritical.set(nodeId, critical);

  if (critical && !previousCritical) {
    try {
      const site = await db.getSiteById(siteId);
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

  if (now - (lastMeasurementAt.get(nodeId) || 0) < MEASUREMENT_INTERVAL_MS) return;
  lastMeasurementAt.set(nodeId, now);

  try {
    const site = await db.getSiteById(siteId);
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
