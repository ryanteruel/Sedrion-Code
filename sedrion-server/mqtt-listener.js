const mqtt = require('mqtt');
const { insertReading, updateNodeTelemetry, getPendingModeRequests,
  getLastGoodReadingForNode, confirmReading, getSiteCalibrationForNode, getDashboardSettings } = require('./db');
const { createSpikeFilter } = require('./spikefilter');
const { normaliseSettings } = require('./fullness');
const { notifyReading } = require('./ntfy');

const client = mqtt.connect(process.env.MQTT_URL || 'mqtt://localhost:1883');
const DATA_TOPIC = 'sedrion/nodes/data';
const BATTERY_TOPIC = 'sedrion/nodes/battery';
const CMD_TOPIC = 'sedrion/nodes/cmd';

// Which gateway field identifies a node in your `nodes` table?
//   'node_tag' -> "A1", "B2", "C3" (the label set in each node's firmware; the gateway now sends it on BOTH topics)
//   'node_id'  -> "NODE_01"        (built from DEVICE_ID)
const ID_FIELD = 'node_tag';

// The gateway sends snake_case (node_id, tof_mm, ...). Older camelCase names still work.
const pick = (d, ...keys) => {
  for (const k of keys) if (d[k] !== undefined && d[k] !== null) return d[k];
  return null;
};

function getNodeId(d) {
  // No fallback to node_id when identifying by tag: a message from an old gateway that has no tag
  // must be ignored, not stored under a second name (NODE_01) for the same board.
  return ID_FIELD === 'node_tag'
    ? pick(d, 'node_tag', 'nodeTag')
    : pick(d, 'node_id', 'nodeId', 'node_tag', 'nodeTag');
}

client.on('connect', () => {
  console.log('Connected to MQTT broker');
  client.subscribe([DATA_TOPIC, BATTERY_TOPIC], (err) => {
    if (err) console.error('Subscribe error:', err);
    else console.log(`Subscribed to ${DATA_TOPIC} & ${BATTERY_TOPIC}`);
  });
});

client.on('message', async (topic, message) => {
  const raw = message.toString();
  console.log(`Received on ${topic}:`, raw);
  try {
    const d = JSON.parse(raw);
    const nodeId = getNodeId(d);
    if (!nodeId) {
      // Battery messages from the old gateway have no tag yet: skip them quietly until it is reflashed
      if (topic !== BATTERY_TOPIC) console.warn('Dropped: no node tag in message');
      return;
    }
    const deviceId = pick(d, 'device_id', 'senderID', 'deviceId');
    const batteryMv = pick(d, 'battery_mv', 'batteryMV');

    if (topic === DATA_TOPIC) {
      const tofMm = pick(d, 'tof_mm', 'tofMM', 'tof');
      const packetId = pick(d, 'packet_id', 'packetId', 'packetID');
      // Charging nodes send battery-only reports (tof_mm = -1); the battery topic handles those.
      if (pick(d, 'mode') === 'charging') return;
      // Skip failed ToF reads (-1) and malformed packets instead of storing junk
      if (tofMm == null || tofMm < 0 || packetId == null) {
        console.warn('Dropped: invalid ToF or packet id');
        return;
      }
      // Server-side spike filter: implausible readings and unconfirmed big jumps are stored
      // but flagged, so they never become the "latest" reading.
      const check = await checkToF(nodeId, tofMm, packetId);
      const siteId = await insertReading({
        nodeId,
        deviceId,
        packetId,
        tofMm,
        rain: pick(d, 'rain') ?? 0,
        batteryMv,
        rssi: pick(d, 'rssi'),
        mode: pick(d, 'mode'),
        suspect: check.suspect,
      });
      if (check.suspect) {
        console.warn(`[ToF filter] ${nodeId} packet ${packetId}: ${tofMm} mm flagged (${check.reason})`);
      }
      if (siteId && check.confirmPacketId != null) {
        await confirmReading(nodeId, check.confirmPacketId)
          .catch(err => console.error('[ToF filter] confirm failed:', err.message));
      }
      if (siteId && !check.suspect) {
        await notifyReading({
          nodeId,
          siteId,
          tofMm,
          rain: pick(d, 'rain') ?? 0,
          batteryMv,
          mode: pick(d, 'mode') || 'operational',
        });
      }
    } else if (topic === BATTERY_TOPIC) {
      // Use the mode the node actually reported (the gateway sends this on every packet)
      await updateNodeTelemetry({
        nodeId,
        deviceId,
        mode: pick(d, 'mode') || 'operational',
        batteryMv,
        macAddr: pick(d, 'mac'),
      });
    }
  } catch (err) {
    console.error('Failed to parse/process MQTT message:', err);
  }
});

// ---------- ToF spike filter ----------
const spikeFilter = createSpikeFilter();
let settingsCache = { at: 0, emptyMm: 207 };
const calibrationCache = new Map();   // nodeId -> { at, emptyMm }
const CACHE_MS = 60 * 1000;

async function emptyMmForNode(nodeId) {
  const now = Date.now();
  const cached = calibrationCache.get(nodeId);
  if (cached && now - cached.at < CACHE_MS) return cached.emptyMm;
  if (now - settingsCache.at >= CACHE_MS) {
    const raw = await getDashboardSettings().catch(() => ({}));
    settingsCache = { at: now, emptyMm: normaliseSettings(raw).empty_mm };
  }
  const cal = await getSiteCalibrationForNode(nodeId).catch(() => null);
  const emptyMm = cal && cal.empty_mm != null ? Number(cal.empty_mm) : settingsCache.emptyMm;
  calibrationCache.set(nodeId, { at: now, emptyMm });
  return emptyMm;
}

async function checkToF(nodeId, tofMm, packetId) {
  try {
    if (!spikeFilter.hasState(nodeId)) {
      spikeFilter.seed(nodeId, await getLastGoodReadingForNode(nodeId).catch(() => null));
    }
    return spikeFilter.classify(nodeId, Number(tofMm), await emptyMmForNode(nodeId), packetId);
  } catch (err) {
    // Never lose a reading because the filter failed: store it unflagged.
    console.error('[ToF filter] error:', err.message);
    return { suspect: false, reason: null, confirmPacketId: null };
  }
}

client.on('error', (err) => console.error('MQTT error:', err));

// Mode switch command: dashboard -> gateway -> field node.
// The gateway reads "device_id" (or "node_id" like "NODE_03") and "mode".
function publishModeCommand({ nodeId, deviceId, mode }) {
  if (!['operational', 'charging'].includes(mode)) {
    console.error(`publishModeCommand: invalid mode "${mode}"`);
    return;
  }
  // The gateway needs the numeric device id. If only "NODE_03" is known, derive 3 from it.
  let id = Number(deviceId) || 0;
  if (!id && typeof nodeId === 'string') {
    const m = nodeId.match(/^NODE_(\d+)$/i);
    if (m) id = parseInt(m[1], 10);
  }
  if (!id) {
    console.error(`publishModeCommand: cannot work out the device id for "${nodeId}"`);
    return;
  }
  const payload = JSON.stringify({ device_id: id, node_id: nodeId, mode });
  client.publish(CMD_TOPIC, payload, { qos: 1 }, (err) => {
    if (err) console.error('Failed to publish mode command:', err);
    else console.log(`Published to ${CMD_TOPIC}:`, payload);
  });
}

// Relay mode switches made on any dashboard (including Render, which cannot reach this broker).
// Only a server connected to the broker sends them; each is re-sent every 15 s until the node
// reports the new mode or 3 minutes pass.
const MODE_RELAY_MS = 3000;
const MODE_RESEND_MS = 15000;
const lastModeSend = new Map();
let modeRelayRunning = false;
const modeRelay = setInterval(async () => {
  if (!client.connected || modeRelayRunning) return;
  modeRelayRunning = true;
  try {
    const pending = await getPendingModeRequests();
    const now = Date.now();
    for (const p of pending) {
      const key = `${p.node_id}:${p.requested_mode}:${new Date(p.requested_at).getTime()}`;
      if (now - (lastModeSend.get(key) || 0) < MODE_RESEND_MS) continue;
      lastModeSend.set(key, now);
      console.log(`[MODE RELAY] ${p.node_id} -> ${p.requested_mode}`);
      publishModeCommand({ nodeId: p.node_id, deviceId: p.device_id, mode: p.requested_mode });
    }
    for (const [k, t] of lastModeSend) if (now - t > 10 * 60 * 1000) lastModeSend.delete(k);
  } catch (err) {
    if (!/requested_mode/.test(String(err && err.message))) console.error('[MODE RELAY ERROR]', err.message);
  } finally {
    modeRelayRunning = false;
  }
}, MODE_RELAY_MS);
if (typeof modeRelay.unref === 'function') modeRelay.unref();

module.exports = { client, publishModeCommand };
