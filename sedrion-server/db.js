const { Pool } = require('pg');

if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL must be configured in production.');
}

const dbUrl = process.env.DATABASE_URL || '';
const isLocalDb = !dbUrl || /@(localhost|127\.0\.0\.1)(:|\/|$)/i.test(dbUrl);
const useSsl = process.env.DB_SSL === 'true' || (!isLocalDb && process.env.DB_SSL !== 'false');

// Two servers (Render + the gateway laptop) share Supabase's limited connection pool, so keep each
// server's share small and let idle connections close instead of holding slots open.
const pool = new Pool({
  connectionString: dbUrl || undefined,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: Number(process.env.DB_POOL_MAX || 4),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
});

// Supabase can drop idle connections. Without this listener, pg emits an unhandled 'error' and
// the whole server crashes; with it, the bad connection is discarded and the next query reconnects.
pool.on('error', err => {
  console.error('[db] idle connection error (will reconnect):', err.message);
});

async function query(text, params) {
  return pool.query(text, params);
}

// ---------- Users ----------
async function updateUserRole(userId, newRole) {
  const result = await pool.query(
    `UPDATE users SET role = $1 WHERE user_id = $2
     RETURNING user_id, username, email, full_name, contact_number, role, is_active`,
    [newRole, userId]
  );
  return result.rows[0];
}

async function getAllUsers() {
  const result = await pool.query(
    `SELECT u.user_id, u.username, u.email, u.role, u.full_name, u.deployment_area, u.contact_number, u.avatar_url, u.ntfy_topic, u.is_active, u.created_at,
            COUNT(a.id) FILTER (WHERE a.status != 'completed')::int AS active_tasks
     FROM users u
     LEFT JOIN assignments a ON a.assigned_to = u.user_id
     GROUP BY u.user_id
     ORDER BY u.is_active ASC, u.created_at DESC, u.username ASC`
  );
  return result.rows;
}

async function getNtfyTopics() {
  const result = await pool.query(
    `SELECT ntfy_topic FROM users
     WHERE is_active = TRUE AND ntfy_topic IS NOT NULL AND ntfy_topic <> ''`
  );
  return result.rows.map(row => row.ntfy_topic);
}

async function getUserByUsername(username) {
  const clean = String(username || '').trim();
  const result = await pool.query(
    'SELECT * FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)',
    [clean]
  );
  return result.rows[0];
}

async function getUserById(userId) {
  const result = await pool.query(
    'SELECT user_id, username, role, is_active FROM users WHERE user_id = $1',
    [userId]
  );
  return result.rows[0];
}

// Email addresses of every active admin account (account email, or a username that is an email).
async function getAdminAlertEmails() {
  const result = await pool.query(
    `SELECT DISTINCT LOWER(TRIM(COALESCE(NULLIF(email, ''),
              CASE WHEN username LIKE '%@%' THEN username END))) AS email
     FROM users
     WHERE role IN ('admin', 'employee') AND is_active = TRUE`
  );
  return result.rows
    .map(r => r.email)
    .filter(e => e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

async function getUserByEmail(email) {
  const clean = String(email || '').trim();
  if (!clean) return null;
  const result = await pool.query(
    'SELECT * FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1)',
    [clean]
  );
  return result.rows[0];
}

async function createUser({ username, email = null, passwordHash, role = 'cleaner', fullName = null, deploymentArea = 'Unassigned', contactNumber = null, avatarUrl = null, ntfyTopic = null, isActive = true, activationCode = null }) {
  const result = await pool.query(
    `INSERT INTO users (username, email, password_hash, role, full_name, deployment_area, contact_number, avatar_url, ntfy_topic, is_active, activation_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING user_id, username, email, role, full_name, deployment_area, contact_number, avatar_url, ntfy_topic, is_active, created_at`,
    [username, email, passwordHash, role, fullName, deploymentArea, contactNumber, avatarUrl, ntfyTopic, isActive, activationCode]
  );
  return result.rows[0];
}

async function activateUser(userId) {
  const result = await pool.query(
    `UPDATE users SET is_active = TRUE, activation_code = NULL
     WHERE user_id = $1
     RETURNING user_id, username, email, role, full_name, contact_number, ntfy_topic, is_active`,
    [userId]
  );
  return result.rows[0];
}

async function syncCleanerForUser(user) {
  if (!user || user.role !== 'cleaner') return null;
  const email = user.email || (user.username && user.username.includes('@') ? user.username : null);
  const name = (user.full_name || user.username || '').trim();
  if (!name) return null;
  const existing = await pool.query(
    `SELECT * FROM cleaners
     WHERE ($1::text IS NOT NULL AND LOWER(email) = LOWER($1))
        OR LOWER(name) = LOWER($2)
     LIMIT 1`,
    [email, name]
  );
  if (existing.rows[0]) return existing.rows[0];
  return createCleaner({
    name,
    phone: user.contact_number || '',
    email,
  });
}

async function findUserForCleaner(cleaner) {
  if (!cleaner) return null;
  const result = await pool.query(
    `SELECT * FROM users
     WHERE is_active = TRUE
       AND (
         ($1::text IS NOT NULL AND (LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1)))
         OR LOWER(full_name) = LOWER($2)
         OR LOWER(username) = LOWER($2)
       )
     LIMIT 1`,
    [cleaner.email || null, cleaner.name || '']
  );
  return result.rows[0] || null;
}

async function setActivationCode(userId, code) {
  const result = await pool.query(
    `UPDATE users SET activation_code = $1 WHERE user_id = $2 RETURNING user_id, username`,
    [code, userId]
  );
  return result.rows[0];
}

async function updateUserPassword(userId, passwordHash) {
  const result = await pool.query(
    `UPDATE users SET password_hash = $1 WHERE user_id = $2 RETURNING user_id, username`,
    [passwordHash, userId]
  );
  return result.rows[0];
}

async function deleteUser(userId) {
  await pool.query('DELETE FROM assignments WHERE assigned_to = $1 OR assigned_by = $1', [userId]);
  const result = await pool.query(
    `DELETE FROM users WHERE user_id = $1 RETURNING user_id, username`,
    [userId]
  );
  return result.rows[0] || null;
}

// ---------- Sites ----------
async function createSite({ name, lat, lon, elevationRelative = null, heading = null }) {
  const result = await pool.query(
    `INSERT INTO sites (name, lat, lon, elevation_relative, heading)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [name, lat, lon, elevationRelative, heading]
  );
  return result.rows[0];
}

async function getAllSites() {
  const result = await pool.query('SELECT * FROM sites ORDER BY site_id');
  return result.rows;
}

// Everything the dashboard list needs for every site in 4 queries total, instead of
// 6 queries per site via /api/sites/:id. Same shape as that endpoint, minus history/activity.
async function getSitesSummary() {
  const [sites, latest, predictions, nodes] = await Promise.all([
    pool.query('SELECT * FROM sites ORDER BY site_id'),
    pool.query(
      `SELECT r.* FROM sites s
       CROSS JOIN LATERAL (
         SELECT * FROM sensor_readings
         WHERE site_id = s.site_id AND is_test = FALSE AND suspect = FALSE
         ORDER BY time DESC LIMIT 1
       ) r`),
    pool.query(
      `SELECT p.* FROM sites s
       CROSS JOIN LATERAL (
         SELECT * FROM predictions WHERE site_id = s.site_id
         ORDER BY predicted_at DESC LIMIT 1
       ) p`),
    pool.query(
      `SELECT n.*, c.tare_mm, c.tared_at, c.tared_by,
              latest.time AS latest_reading_time, latest.rssi AS latest_rssi,
              latest.battery_mv AS latest_battery_mv, latest.tof_mm AS latest_tof_mm
       FROM nodes n
       LEFT JOIN node_calibrations c ON c.node_id = n.node_id
       LEFT JOIN LATERAL (
         SELECT time, rssi, battery_mv, tof_mm FROM sensor_readings
         WHERE node_id = n.node_id AND is_test = FALSE
         ORDER BY time DESC LIMIT 1
       ) latest ON TRUE
       WHERE n.site_id IS NOT NULL
       ORDER BY n.node_id`),
  ]);
  const bySite = rows => new Map(rows.map(r => [r.site_id, r]));
  const latestBySite = bySite(latest.rows);
  const predictionBySite = bySite(predictions.rows);
  const nodesBySite = new Map();
  for (const n of nodes.rows) {
    if (!nodesBySite.has(n.site_id)) nodesBySite.set(n.site_id, []);
    nodesBySite.get(n.site_id).push(n);
  }
  return sites.rows.map(site => ({
    site,
    latest: latestBySite.get(site.site_id) || null,
    prediction: predictionBySite.get(site.site_id) || null,
    nodes: nodesBySite.get(site.site_id) || [],
  }));
}

async function getSiteById(siteId) {
  const result = await pool.query('SELECT * FROM sites WHERE site_id = $1', [siteId]);
  return result.rows[0];
}

// emptyMm follows full_mm (COALESCE: null leaves it unchanged). clearEmptyMm sets it back to
// NULL so the site falls back to the global empty_mm setting.
// warnThreshold / fillThreshold work the same way: null leaves them unchanged, the clear flags
// set them back to NULL so the site uses the global Settings thresholds.
async function updateSite(siteId, {
  name, lat, lon, fullMm, emptyMm, clearEmptyMm = false,
  warnThreshold, fillThreshold, clearWarnThreshold = false, clearFillThreshold = false,
}) {
  const result = await pool.query(
    `UPDATE sites
     SET name = COALESCE($1, name),
         lat = COALESCE($2, lat),
         lon = COALESCE($3, lon),
         full_mm = COALESCE($4, full_mm),
         empty_mm = CASE WHEN $7::boolean THEN NULL ELSE COALESCE($6, empty_mm) END,
         warn_threshold = CASE WHEN $10::boolean THEN NULL ELSE COALESCE($8, warn_threshold) END,
         fill_threshold = CASE WHEN $11::boolean THEN NULL ELSE COALESCE($9, fill_threshold) END
     WHERE site_id = $5
     RETURNING *`,
    [name ?? null, lat ?? null, lon ?? null, fullMm ?? null, siteId, emptyMm ?? null, clearEmptyMm === true,
      warnThreshold ?? null, fillThreshold ?? null, clearWarnThreshold === true, clearFillThreshold === true]
  );
  return result.rows[0];
}

async function updateSiteHeading(siteId, heading) {
  const result = await pool.query(
    `UPDATE sites SET heading = $1 WHERE site_id = $2 RETURNING *`,
    [heading, siteId]
  );
  return result.rows[0];
}

async function deleteSite(siteId) {
  await pool.query('DELETE FROM sedrion_alert_state WHERE site_id = $1', [siteId]);
  await pool.query(
    `DELETE FROM node_calibrations
     WHERE node_id IN (SELECT node_id FROM nodes WHERE site_id = $1)`,
    [siteId]
  );
  await pool.query('DELETE FROM site_cleaner_assignments WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM site_activity WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM sensor_readings WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM maintenance_events WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM predictions WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM assignments WHERE site_id = $1', [siteId]);
  await pool.query('DELETE FROM nodes WHERE site_id = $1', [siteId]);
  const result = await pool.query(
    `DELETE FROM sites WHERE site_id = $1 RETURNING *`,
    [siteId]
  );
  return result.rows[0];
}
async function updateSiteImage(siteId, imageUrl) {
  const result = await pool.query(
    `UPDATE sites SET image_url = $1 WHERE site_id = $2 RETURNING *`,
    [imageUrl, siteId]
  );
  return result.rows[0];
}

// ---------- Nodes ----------
async function createNode({ nodeId, deviceId = null, siteId, status = 'active' }) {
  const result = await pool.query(
    `INSERT INTO nodes (node_id, device_id, site_id, status, mode)
     VALUES ($1, $2, $3, $4, 'operational')
     ON CONFLICT (node_id) DO UPDATE
       SET device_id = COALESCE(EXCLUDED.device_id, nodes.device_id),
           site_id = EXCLUDED.site_id,
           status = EXCLUDED.status
     RETURNING *`,
    [nodeId, deviceId, siteId, status]
  );
  return result.rows[0];
}

// Indexes the dashboard relies on. Safe to run on every start (IF NOT EXISTS).
// sensor_readings grows by ~17,000 rows per node per day (one reading every 5 s); without the
// node_id index, "latest reading per sensor" scans the whole table and the pages get slower daily.
async function ensureIndexes() {
  await pool.query('CREATE INDEX IF NOT EXISTS sensor_readings_node_time_idx ON sensor_readings (node_id, time DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS sensor_readings_site_time_idx ON sensor_readings (site_id, time DESC)');
  // Mode switches requested from any dashboard (e.g. Render) wait here until the server that is
  // connected to the gateway's MQTT broker relays them, and are cleared once the node reports that mode.
  await pool.query('ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requested_mode TEXT');
  await pool.query('ALTER TABLE nodes ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ');
  // Per-site empty distance (mm). NULL = use the global empty_mm from Settings.
  await pool.query('ALTER TABLE sites ADD COLUMN IF NOT EXISTS empty_mm INTEGER');
  // Per-site alert thresholds (% full). NULL = use the global Settings thresholds.
  await pool.query('ALTER TABLE sites ADD COLUMN IF NOT EXISTS warn_threshold INTEGER');
  await pool.query('ALTER TABLE sites ADD COLUMN IF NOT EXISTS fill_threshold INTEGER');
  // Which method ml/predict.py used: 'hybrid_rf' (Random Forest correction) or 'physics'.
  await pool.query('ALTER TABLE predictions ADD COLUMN IF NOT EXISTS model TEXT');
  // Readings flagged by the server-side spike filter (spikefilter.js). Kept for the record, but not
  // used as the latest reading for fill %, alerts, ntfy or predictions.
  await pool.query('ALTER TABLE sensor_readings ADD COLUMN IF NOT EXISTS suspect BOOLEAN NOT NULL DEFAULT FALSE');
}

// ---------- Detected-but-unregistered sensors ----------
let unregisteredTableReady = null;
function ensureUnregisteredTable() {
  if (!unregisteredTableReady) {
    unregisteredTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS unregistered_nodes (
        node_id TEXT PRIMARY KEY,
        device_id INT,
        last_tof_mm DOUBLE PRECISION,
        battery_mv DOUBLE PRECISION,
        rssi INT,
        packet_count INT NOT NULL DEFAULT 1,
        first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).catch(err => { unregisteredTableReady = null; throw err; });
  }
  return unregisteredTableReady;
}

async function noteUnregisteredNode({ nodeId, deviceId = null, tofMm = null, batteryMv = null, rssi = null }) {
  if (!nodeId) return;
  await ensureUnregisteredTable();
  await pool.query(
    `INSERT INTO unregistered_nodes (node_id, device_id, last_tof_mm, battery_mv, rssi)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (node_id) DO UPDATE SET
       device_id = COALESCE(EXCLUDED.device_id, unregistered_nodes.device_id),
       last_tof_mm = EXCLUDED.last_tof_mm,
       battery_mv = COALESCE(EXCLUDED.battery_mv, unregistered_nodes.battery_mv),
       rssi = EXCLUDED.rssi,
       packet_count = unregistered_nodes.packet_count + 1,
       last_seen = NOW()`,
    [String(nodeId).slice(0, 80), deviceId, tofMm, batteryMv, rssi]
  );
}

async function getUnregisteredNodes() {
  await ensureUnregisteredTable();
  const result = await pool.query(
    `SELECT u.* FROM unregistered_nodes u
     LEFT JOIN nodes n ON n.node_id = u.node_id AND n.site_id IS NOT NULL
     WHERE n.node_id IS NULL AND u.last_seen > NOW() - INTERVAL '24 hours'
     ORDER BY u.last_seen DESC`
  );
  return result.rows;
}

async function forgetUnregisteredNode(nodeId) {
  await ensureUnregisteredTable();
  await pool.query('DELETE FROM unregistered_nodes WHERE node_id = $1', [nodeId]);
}

async function getNodeById(nodeId) {
  const result = await pool.query('SELECT * FROM nodes WHERE node_id = $1', [nodeId]);
  return result.rows[0];
}

async function getAllNodes() {
  const result = await pool.query(
    `SELECT n.*, s.name AS site_name,
            latest.time AS latest_reading_time, latest.rssi AS latest_rssi,
            latest.battery_mv AS latest_battery_mv, latest.tof_mm AS latest_tof_mm
     FROM nodes n
     LEFT JOIN sites s ON n.site_id = s.site_id
     LEFT JOIN LATERAL (
       SELECT time, rssi, battery_mv, tof_mm FROM sensor_readings
       WHERE node_id = n.node_id AND is_test = FALSE
       ORDER BY time DESC LIMIT 1
     ) latest ON TRUE
     ORDER BY n.node_id`
  );
  return result.rows;
}

async function getSiteIdForNode(nodeId) {
  const result = await pool.query('SELECT site_id FROM nodes WHERE node_id = $1', [nodeId]);
  return result.rows[0]?.site_id || null;
}

async function getNodesForSite(siteId) {
  const result = await pool.query(
    `SELECT n.*, c.tare_mm, c.tared_at, c.tared_by,
            latest.time AS latest_reading_time, latest.rssi AS latest_rssi,
            latest.battery_mv AS latest_battery_mv, latest.tof_mm AS latest_tof_mm
     FROM nodes n
     LEFT JOIN node_calibrations c ON c.node_id = n.node_id
     LEFT JOIN LATERAL (
       SELECT time, rssi, battery_mv, tof_mm FROM sensor_readings
       WHERE node_id = n.node_id AND is_test = FALSE
       ORDER BY time DESC LIMIT 1
     ) latest ON TRUE
     WHERE n.site_id = $1 ORDER BY n.node_id`, [siteId]);
  return result.rows;
}

async function tareNode(nodeId, taredBy) {
  const latest = await pool.query(
    `SELECT tof_mm FROM sensor_readings
     WHERE node_id = $1 AND tof_mm >= 0 AND is_test = FALSE AND suspect = FALSE ORDER BY time DESC LIMIT 1`, [nodeId]);
  if (!latest.rows.length) return null;
  const result = await pool.query(
    `INSERT INTO node_calibrations (node_id, tare_mm, tared_at, tared_by)
     VALUES ($1, $2, NOW(), $3)
     ON CONFLICT (node_id) DO UPDATE
       SET tare_mm = EXCLUDED.tare_mm, tared_at = EXCLUDED.tared_at, tared_by = EXCLUDED.tared_by
     RETURNING *`, [nodeId, latest.rows[0].tof_mm, taredBy]);
  return result.rows[0];
}

async function setNodeMode(nodeId, mode) {
  const result = await pool.query(
    `UPDATE nodes SET mode = $1 WHERE node_id = $2 RETURNING *`,
    [mode, nodeId]
  );
  return result.rows[0];
}

// Record a mode switch so whichever server reaches the gateway can relay it.
async function requestNodeMode(nodeId, mode) {
  await pool.query(
    `UPDATE nodes SET requested_mode = $1, requested_at = NOW() WHERE node_id = $2`,
    [mode, nodeId]
  );
}

// Mode switches asked for in the last few minutes that the node has not confirmed yet.
async function getPendingModeRequests(maxAgeSeconds = 180) {
  const result = await pool.query(
    `SELECT node_id, device_id, requested_mode, requested_at FROM nodes
     WHERE requested_mode IS NOT NULL AND requested_at > NOW() - make_interval(secs => $1)`,
    [maxAgeSeconds]
  );
  return result.rows;
}

async function updateNodeTelemetry({ nodeId, deviceId = null, mode, batteryMv, macAddr = null }) {
  await pool.query(
    `UPDATE nodes
     SET mode = COALESCE($1, mode),
         requested_mode = CASE WHEN $1::text IS NOT NULL AND $1::text = requested_mode THEN NULL ELSE requested_mode END,
         battery_mv = COALESCE($2, battery_mv),
         device_id = COALESCE($3, device_id),
         mac_addr = COALESCE($4, mac_addr),
         last_seen = NOW()
     WHERE node_id = $5`,
    [mode, batteryMv ?? null, deviceId, macAddr, nodeId]
  );
}

// ---------- Sensor Readings ----------
async function insertReading({ nodeId, deviceId = null, packetId, tofMm, rain, batteryMv = null, rssi, mode = null, isTest = false, suspect = false }) {
  const siteId = await getSiteIdForNode(nodeId);

  if (!siteId) {
    console.error(`No site registered for node ${nodeId} — reading discarded`);
    // Remember it so the "Add sensor" page can offer it for one-click registration.
    if (!isTest) {
      await noteUnregisteredNode({ nodeId, deviceId, tofMm, batteryMv, rssi })
        .catch(err => console.error('[unregistered node]', err.message));
    }
    return null;
  }

  try {
    await pool.query(
      `INSERT INTO sensor_readings (node_id, site_id, packet_id, tof_mm, rain, battery_mv, rssi, is_test, suspect)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [nodeId, siteId, packetId, tofMm, rain, batteryMv, rssi, isTest, suspect === true]
    );

    if (!isTest) {
      await updateNodeTelemetry({
        nodeId,
        deviceId,
        // Use the mode the node reported; null keeps the stored mode (COALESCE) instead of
        // overwriting a dashboard "charging" switch with "operational" on every reading.
        mode: mode === 'charging' || mode === 'operational' ? mode : null,
        batteryMv,
      });
      if (!suspect) await verifyClearAfterReading(siteId, tofMm);
    }
    console.log(`Inserted reading for node ${nodeId} (site ${siteId}) | Bat: ${batteryMv ?? 'N/A'} mV${suspect ? ' | flagged as suspect ToF' : ''}`);
    return siteId;
  } catch (err) {
    console.error('DB insert error:', err);
    return null;
  }
}

async function getLatestReadingForSite(siteId) {
  const result = await pool.query(
    `SELECT * FROM sensor_readings WHERE site_id = $1 AND is_test = FALSE AND suspect = FALSE ORDER BY time DESC LIMIT 1`,
    [siteId]
  );
  return result.rows[0];
}

// Recent valid distances for "set level from current reading": the last n readings of the site from
// the past `minutes`, suspect ones included (a wrong calibration can make every reading look
// implausible, which is exactly what calibrating fixes). The caller takes the median.
async function getRecentDistancesForSite(siteId, n = 5, minutes = 15) {
  const result = await pool.query(
    `SELECT tof_mm, time, node_id FROM sensor_readings
     WHERE site_id = $1 AND is_test = FALSE AND tof_mm >= 0
       AND time >= NOW() - make_interval(mins => $3)
     ORDER BY time DESC LIMIT $2`,
    [siteId, n, minutes]
  );
  return result.rows;
}

// The last n accepted (non-suspect) readings of a site, newest first. Used by the alert debounce.
async function getRecentGoodReadingsForSite(siteId, n = 3) {
  const result = await pool.query(
    `SELECT * FROM sensor_readings WHERE site_id = $1 AND is_test = FALSE AND suspect = FALSE
     ORDER BY time DESC LIMIT $2`,
    [siteId, n]
  );
  return result.rows;
}

// The node's last accepted ToF reading, used to seed the spike filter after a restart.
async function getLastGoodReadingForNode(nodeId) {
  const result = await pool.query(
    `SELECT tof_mm, time FROM sensor_readings
     WHERE node_id = $1 AND tof_mm >= 0 AND is_test = FALSE AND suspect = FALSE
     ORDER BY time DESC LIMIT 1`,
    [nodeId]
  );
  return result.rows[0] || null;
}

// A held jump was confirmed by the next reading: it was real, so clear its suspect flag.
async function confirmReading(nodeId, packetId) {
  await pool.query(
    `UPDATE sensor_readings SET suspect = FALSE
     WHERE node_id = $1 AND packet_id = $2 AND suspect = TRUE AND time >= NOW() - INTERVAL '15 minutes'`,
    [nodeId, packetId]
  );
}

// Site calibration for a node: its site's empty distance (NULL = use the global setting).
async function getSiteCalibrationForNode(nodeId) {
  const result = await pool.query(
    `SELECT s.site_id, s.empty_mm, s.full_mm FROM nodes n JOIN sites s ON s.site_id = n.site_id
     WHERE n.node_id = $1`,
    [nodeId]
  );
  return result.rows[0] || null;
}

async function getReadingHistoryForSite(siteId, limit = 100, hours = null) {
  const timeFilter = hours == null ? '' : ` AND time >= NOW() - ($3 * INTERVAL '1 hour')`;
  const params = hours == null ? [siteId, limit] : [siteId, limit, hours];
  const result = await pool.query(
    `SELECT * FROM sensor_readings WHERE site_id = $1 AND is_test = FALSE${timeFilter} ORDER BY time DESC LIMIT $2`,
    params
  );
  return result.rows;
}

async function deleteTestReadingsForSite(siteId) {
  const result = await pool.query(
    `DELETE FROM sensor_readings WHERE site_id = $1 AND is_test = TRUE RETURNING packet_id`,
    [siteId]
  );
  return result.rowCount;
}

// ---------- Maintenance & Predictions ----------
async function insertClearEvent({ siteId, clearedBy, note = null, photoUrl = null }) {
  const result = await pool.query(
    `WITH cleared AS (
       INSERT INTO maintenance_events (site_id, cleared_at, operator, note, photo_url, tof_mm_before)
       VALUES (
         $1, NOW(), $2, $3, $4,
         (SELECT tof_mm FROM sensor_readings WHERE site_id = $1 AND tof_mm >= 0 AND is_test = FALSE AND suspect = FALSE ORDER BY time DESC LIMIT 1)
       )
       RETURNING *
     ), activity AS (
       INSERT INTO site_activity (site_id, activity_type, actor, note, photo_url)
       SELECT $1, 'cleared', $2, $3, $4 FROM cleared
     )
     SELECT * FROM cleared`,
    [siteId, clearedBy, note, photoUrl]
  );
  return result.rows[0];
}

async function verifyClearAfterReading(siteId, tofMm) {
  const result = await pool.query(
    `WITH candidate AS (
       SELECT m.verification_id, m.tof_mm_before, s.full_mm,
              COALESCE(
                s.fill_threshold,
                (SELECT (setting_value #>> '{}')::numeric FROM sedrion_settings WHERE setting_key = 'fill_threshold'),
                80
              )::numeric AS fill_threshold,
              -- Site calibration first, then the global Settings value, then the built-in default.
              COALESCE(
                s.empty_mm,
                (SELECT (setting_value #>> '{}')::numeric FROM sedrion_settings WHERE setting_key = 'empty_mm'),
                207
              )::numeric AS empty_mm
       FROM maintenance_events m
       JOIN sites s ON s.site_id = m.site_id
       WHERE m.site_id = $1
         AND m.verification_checked_at IS NULL
         AND m.tof_mm_before IS NOT NULL
       ORDER BY m.cleared_at DESC
       LIMIT 1
       FOR UPDATE OF m
     ), checked AS (
       UPDATE maintenance_events m
       SET verification_checked_at = NOW(),
           verification_status = CASE
             WHEN $2 <= candidate.tof_mm_before
               OR (candidate.empty_mm - $2) / NULLIF(candidate.empty_mm - COALESCE(candidate.full_mm, 50), 0) * 100.0 >= candidate.fill_threshold
             THEN 'needs_review'
             ELSE 'cleared'
           END
       FROM candidate
       WHERE m.verification_id = candidate.verification_id
       RETURNING m.site_id, m.operator, m.verification_status
     ), flagged AS (
       INSERT INTO site_activity (site_id, activity_type, actor, note)
       SELECT site_id, 'note', 'System', 'Level didn''t drop, verify cleaning'
       FROM checked
       WHERE verification_status = 'needs_review'
     )
     SELECT verification_status FROM checked`,
    [siteId, tofMm]
  );
  return result.rows[0]?.verification_status || null;
}

async function getLastClearForSite(siteId) {
  const result = await pool.query(
    `SELECT * FROM maintenance_events WHERE site_id = $1 ORDER BY cleared_at DESC LIMIT 1`,
    [siteId]
  );
  return result.rows[0];
}

async function getSiteClearHistory(siteId, limit = 50) {
  const result = await pool.query(
    `WITH ordered AS (
       SELECT m.verification_id, m.site_id, m.cleared_at, m.operator, m.note, m.photo_url,
              m.tof_mm_before, m.verification_status,
              LEAD(m.cleared_at) OVER (ORDER BY m.cleared_at ASC) AS next_cleared_at
       FROM maintenance_events m
       WHERE m.site_id = $1
     )
     SELECT *,
            EXTRACT(EPOCH FROM (next_cleared_at - cleared_at)) / 3600.0 AS hours_until_next_clear
     FROM ordered
     ORDER BY cleared_at DESC
     LIMIT $2`,
    [siteId, limit]
  );
  return result.rows;
}

async function getSiteActivity(siteId, limit = 100) {
  const result = await pool.query(
    `SELECT * FROM site_activity
     WHERE site_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [siteId, limit]
  );
  return result.rows;
}

async function addSiteNote({ siteId, actor, note }) {
  const result = await pool.query(
    `INSERT INTO site_activity (site_id, activity_type, actor, note)
     VALUES ($1, 'note', $2, $3)
     RETURNING *`,
    [siteId, actor, note]
  );
  return result.rows[0];
}

async function getLatestPredictionForSite(siteId) {
  const result = await pool.query(
    `SELECT * FROM predictions WHERE site_id = $1 ORDER BY predicted_at DESC LIMIT 1`,
    [siteId]
  );
  return result.rows[0];
}

// ---------- Assignments ----------
async function createAssignment({ siteId, assignedTo, assignedBy }) {
  const result = await pool.query(
    `INSERT INTO assignments (site_id, assigned_to, assigned_by)
     VALUES ($1, $2, $3) RETURNING *`,
    [siteId, assignedTo, assignedBy]
  );
  return result.rows[0];
}

// A contact linked to an account (same email, or same name when the contact has no email) is a
// cleaner only while that account's role is 'cleaner'. Contacts linked to an employee or admin
// account are hidden from the cleaner list and can't be assigned; they come back if the role is
// changed back to cleaner. Contacts with no account (typed in by hand) are always listed.
const NOT_LINKED_TO_NON_CLEANER = `NOT EXISTS (
       SELECT 1 FROM users u
       WHERE u.role <> 'cleaner'
         AND (
           (c.email IS NOT NULL AND c.email <> '' AND
             (LOWER(u.email) = LOWER(c.email) OR LOWER(u.username) = LOWER(c.email)))
           OR ((c.email IS NULL OR c.email = '')
             AND (LOWER(u.full_name) = LOWER(c.name) OR LOWER(u.username) = LOWER(c.name)))
         )
     )`;

async function listCleaners() {
  const result = await pool.query(`SELECT c.* FROM cleaners c WHERE ${NOT_LINKED_TO_NON_CLEANER} ORDER BY c.name`);
  return result.rows;
}

async function isAssignableCleaner(cleanerId) {
  const result = await pool.query(
    `SELECT 1 FROM cleaners c WHERE c.cleaner_id = $1 AND ${NOT_LINKED_TO_NON_CLEANER}`,
    [cleanerId]
  );
  return result.rowCount > 0;
}

// Every active cleaner account gets a contact (used on startup so existing accounts are covered).
async function syncAllCleanerAccounts() {
  const result = await pool.query(
    `SELECT user_id, username, email, full_name, contact_number, role FROM users
     WHERE role = 'cleaner' AND is_active = TRUE`
  );
  for (const user of result.rows) await syncCleanerForUser(user);
  return result.rows.length;
}

async function getCleanerById(cleanerId) {
  const result = await pool.query('SELECT * FROM cleaners WHERE cleaner_id = $1', [cleanerId]);
  return result.rows[0];
}

async function createCleaner({ name, phone, email }) {
  const result = await pool.query(
    `INSERT INTO cleaners (name, phone, email)
     VALUES ($1, $2, $3) RETURNING *`,
    [name, phone, email]
  );
  return result.rows[0];
}

async function updateCleaner(cleanerId, { name, phone, email }) {
  const result = await pool.query(
    `UPDATE cleaners SET name = $1, phone = $2, email = $3, updated_at = NOW()
     WHERE cleaner_id = $4 RETURNING *`,
    [name, phone, email, cleanerId]
  );
  return result.rows[0];
}

async function deleteCleaner(cleanerId) {
  await pool.query('DELETE FROM site_cleaner_assignments WHERE cleaner_id = $1', [cleanerId]);
  const result = await pool.query(
    'DELETE FROM cleaners WHERE cleaner_id = $1 RETURNING cleaner_id',
    [cleanerId]
  );
  return result.rowCount > 0;
}

// The same cleaner assigned to the same site within the last `seconds` (e.g. a double click).
async function getRecentAssignment(siteId, cleanerId, seconds = 120) {
  const result = await pool.query(
    `SELECT * FROM site_cleaner_assignments
     WHERE site_id = $1 AND cleaner_id = $2 AND completed_at IS NULL
       AND assigned_at >= NOW() - make_interval(secs => $3)
     ORDER BY assigned_at DESC LIMIT 1`,
    [siteId, cleanerId, seconds]
  );
  return result.rows[0] || null;
}

async function assignCleaner({ siteId, cleanerId, assignedBy }) {
  const result = await pool.query(
    `WITH chosen AS (
       SELECT cleaner_id, name FROM cleaners WHERE cleaner_id = $2
     ), assignment AS (
       INSERT INTO site_cleaner_assignments (site_id, cleaner_id, cleaner_name, assigned_by)
       SELECT $1, cleaner_id, name, $3 FROM chosen
       RETURNING *
     ), activity AS (
       INSERT INTO site_activity (site_id, activity_type, actor, cleaner_name, note)
       SELECT $1, 'assigned', $3, cleaner_name, 'Cleaner assigned' FROM assignment
     )
     SELECT assignment.*, chosen.name AS name
     FROM assignment JOIN chosen USING (cleaner_id)`,
    [siteId, cleanerId, assignedBy]
  );
  return result.rows[0];
}

async function getSiteReports() {
  const result = await pool.query(
    `SELECT s.site_id, s.name,
       (SELECT COUNT(*)::int FROM maintenance_events m
        WHERE m.site_id = s.site_id AND m.cleared_at >= NOW() - INTERVAL '30 days') AS cleanings_30d,
       (SELECT AVG(p.predicted_hours_remaining)::float FROM predictions p
        WHERE p.site_id = s.site_id AND p.predicted_at >= NOW() - INTERVAL '30 days'
          AND p.predicted_hours_remaining IS NOT NULL) AS avg_hours_to_full_30d
     FROM sites s
     ORDER BY s.name`
  );
  return result.rows;
}

async function getDashboardSettings() {
  const result = await pool.query('SELECT setting_key, setting_value FROM sedrion_settings');
  return Object.fromEntries(result.rows.map(row => [row.setting_key, row.setting_value]));
}

async function updateDashboardSettings(settings) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [key, value] of Object.entries(settings)) {
      await client.query(
        `INSERT INTO sedrion_settings (setting_key, setting_value, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (setting_key) DO UPDATE
           SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
        [key, JSON.stringify(value)]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return getDashboardSettings();
}

async function getAlertCandidates() {
  const sites = await getAllSites();
  return Promise.all(sites.map(async site => {
    const [latest, nodes] = await Promise.all([
      getLatestReadingForSite(site.site_id),
      getNodesForSite(site.site_id),
    ]);
    return { site, latest: latest || null, nodes };
  }));
}

async function claimAlert(alertKey, siteId, alertType, cooldownHours = 24) {
  const result = await pool.query(
    `INSERT INTO sedrion_alert_state (alert_key, site_id, alert_type)
     VALUES ($1, $2, $3)
     ON CONFLICT (alert_key) DO UPDATE SET last_sent = NOW()
       WHERE sedrion_alert_state.last_sent < NOW() - ($4 * INTERVAL '1 hour')
     RETURNING alert_key`,
    [alertKey, siteId, alertType, cooldownHours]
  );
  return result.rowCount > 0;
}

async function clearAlertState(alertKey) {
  await pool.query('DELETE FROM sedrion_alert_state WHERE alert_key = $1', [alertKey]);
}

async function getPendingAssignmentsForUser(userId) {
  // Backfill any cleaner-contact assignments matching this user that don't yet have a task row
  await pool.query(
    `INSERT INTO assignments (site_id, assigned_to, assigned_by, assigned_at)
     SELECT DISTINCT ON (sca.site_id) sca.site_id, u.user_id, u.user_id, sca.assigned_at
     FROM site_cleaner_assignments sca
     JOIN cleaners c ON c.cleaner_id = sca.cleaner_id
     JOIN users u ON u.user_id = $1
     WHERE (
       (c.email IS NOT NULL AND (LOWER(c.email) = LOWER(u.email) OR LOWER(c.email) = LOWER(u.username)))
       OR LOWER(c.name) = LOWER(COALESCE(u.full_name, ''))
       OR LOWER(c.name) = LOWER(u.username)
     )
     AND NOT EXISTS (
       SELECT 1 FROM assignments a
       WHERE a.site_id = sca.site_id
         AND a.assigned_to = u.user_id
         AND a.assigned_at >= sca.assigned_at - INTERVAL '1 minute'
     )
     AND NOT EXISTS (
       SELECT 1 FROM maintenance_events m
       WHERE m.site_id = sca.site_id
         AND m.cleared_at >= sca.assigned_at
     )
     ORDER BY sca.site_id, sca.assigned_at DESC`,
    [userId]
  );

  const result = await pool.query(
    `SELECT a.*, s.name AS site_name, s.lat, s.lon
     FROM assignments a
     JOIN sites s ON a.site_id = s.site_id
     WHERE a.assigned_to = $1 AND a.status != 'completed'
     ORDER BY a.assigned_at DESC`,
    [userId]
  );
  return result.rows;
}

// Admins can complete any assignment; everyone else only their own.
async function completeAssignment(assignmentId, userId, isAdmin = false) {
  const result = await pool.query(
    `UPDATE assignments SET status = 'completed', completed_at = NOW()
     WHERE id = $1 AND ($3::boolean OR assigned_to = $2) RETURNING *`,
    [assignmentId, userId, isAdmin]
  );
  return result.rows[0];
}

module.exports = {
  pool, query, getUserById, getAdminAlertEmails, ensureIndexes, noteUnregisteredNode, getUnregisteredNodes, forgetUnregisteredNode, activateUser, setActivationCode, updateUserPassword, deleteUser,
  updateUserRole, getAllUsers, getNtfyTopics, getUserByUsername, getUserByEmail, createUser, syncCleanerForUser, findUserForCleaner,
  createSite, getAllSites, getSitesSummary, getSiteById, updateSite, updateSiteHeading, deleteSite, updateSiteImage,
  createNode, getNodeById, getAllNodes, getSiteIdForNode, getNodesForSite, tareNode,
  setNodeMode, requestNodeMode, getPendingModeRequests, updateNodeTelemetry,
  insertReading, getLatestReadingForSite, getRecentGoodReadingsForSite, getRecentDistancesForSite, getLastGoodReadingForNode, confirmReading, getSiteCalibrationForNode, getReadingHistoryForSite, deleteTestReadingsForSite,
  insertClearEvent, getLastClearForSite, getSiteClearHistory, getSiteActivity, addSiteNote,
  getLatestPredictionForSite,
  createAssignment, getPendingAssignmentsForUser, completeAssignment,
  listCleaners, isAssignableCleaner, getRecentAssignment, syncAllCleanerAccounts, getCleanerById, createCleaner, updateCleaner, deleteCleaner, assignCleaner,
  getSiteReports, getDashboardSettings, updateDashboardSettings,
  getAlertCandidates, claimAlert, clearAlertState,
};
