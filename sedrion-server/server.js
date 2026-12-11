const path = require('path');
const fs = require('fs');
for (const envPath of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
    break;
  }
}

const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const db = require('./db');
const storage = require('./storage');
const { fullnessPercent, normaliseSettings, siteThresholds } = require('./fullness');
const auth = require('./auth');
const mailer = require('./mailer');
const sms = require('./sms');
const { ensureBroker } = require('./start-broker');
ensureBroker();   // starts Mosquitto before the listener tries to connect
const { publishModeCommand } = require('./mqtt-listener');

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be configured in production.');
}
if (isProduction) app.set('trust proxy', 1);

const LOGIN_PAGE = '/login.html';
const DASHBOARD_FILE = 'dashboard.html';
const crypto = require('crypto');
const multer = require('multer');

const uploadDir = storage.uploadDir;
const uploadTmpDir = path.join(__dirname, '.upload-tmp');   // outside public/, never served
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(uploadTmpDir, { recursive: true });

const upload = multer({
  dest: uploadTmpDir,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max per photo
});


app.use(session({
  // Sessions live in Postgres so a Render restart doesn't log everyone out (and MemoryStore leaks).
  store: new PgSession({ pool: db.pool, tableName: 'user_sessions', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'dev-only-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 1000 * 60 * 60 * 8,
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
  }
}));
app.use(express.json());

app.get('/', (req, res) => {
  if (req.session.user) {
    res.sendFile(path.join(__dirname, 'public', DASHBOARD_FILE));
  } else {
    res.redirect(LOGIN_PAGE);
  }
});
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

const PORT = process.env.PORT || 3000;

function mapsLink(site) {
  return `https://www.google.com/maps/dir/?api=1&destination=${site.lat},${site.lon}`;
}

// Alerts go to every active admin and employee account's email, plus the optional extra address in Settings.
async function alertEmailRecipients(settings) {
  const emails = await db.getAdminAlertEmails();
  const extra = String(settings.admin_email || '').trim().toLowerCase();
  if (extra) emails.push(extra);
  return [...new Set(emails)];
}

async function sendAdminAlert(settings, site, message, subject) {
  const channels = [];
  if (settings.email_alerts_enabled) {
    const recipients = await alertEmailRecipients(settings);
    if (!recipients.length || !mailer.isConfigured()) {
      throw new Error('Email alerts are enabled but no admin account has an email, or SMTP is not configured.');
    }
    channels.push(mailer.sendAlertEmail({
      to: recipients,
      subject,
      message,
      mapsLink: mapsLink(site),
    }));
  }
  if (settings.sms_alerts_enabled) {
    if (!settings.admin_phone || !sms.isConfigured()) {
      throw new Error('SMS alerts are enabled but the admin phone or Twilio is not configured.');
    }
    channels.push(sms.sendSms(settings.admin_phone, `${message} ${mapsLink(site)}`));
  }
  if (channels.length) await Promise.all(channels);
}

async function evaluateAlerts() {
  const settings = normaliseSettings(await db.getDashboardSettings());
  if (!settings.email_alerts_enabled && !settings.sms_alerts_enabled) return;

  // One failing site (e.g. an SMTP hiccup) must not stop the remaining sites from being checked.
  for (const candidate of await db.getAlertCandidates()) {
    try {
      await evaluateSiteAlerts(settings, candidate);
    } catch (err) {
      console.error(`[ALERT CHECK ERROR] site ${candidate.site && candidate.site.site_id}:`, err.message || err);
    }
  }
}

// Fill alerts need FILL_CONFIRM_READINGS consecutive accepted readings at or above the threshold
// (debounce), and reset only once fill drops FILL_RESET_MARGIN points below it (hysteresis).
const FILL_CONFIRM_READINGS = 3;
const FILL_RESET_MARGIN = 10;

async function evaluateSiteAlerts(settings, { site, latest, nodes }) {
  const readingPercent = fullnessPercent(latest, site, settings.empty_mm);
  const { fill: fillThreshold } = siteThresholds(site, settings);
  const latestIsFresh = latest && Date.now() - new Date(latest.time).getTime() <= settings.silent_hours * 3600000;
  const fillKey = `${site.site_id}:fill`;
  let fillConfirmed = false;
  if (latestIsFresh && readingPercent != null && readingPercent >= fillThreshold) {
    const recent = await db.getRecentGoodReadingsForSite(site.site_id, FILL_CONFIRM_READINGS);
    fillConfirmed = recent.length >= FILL_CONFIRM_READINGS && recent.every(r => {
      const pct = fullnessPercent(r, site, settings.empty_mm);
      return pct != null && pct >= fillThreshold;
    });
  }
  if (fillConfirmed) {
    if (await db.claimAlert(fillKey, site.site_id, 'fill', 24)) {
      try {
        await sendAdminAlert(
          settings,
          site,
          `${site.name} is ${Math.round(readingPercent)}% full and needs attention.`,
          `Sedrion alert: ${site.name} needs clearing`
        );
      } catch (err) {
        await db.clearAlertState(fillKey);
        throw err;
      }
    }
  } else if (latestIsFresh && readingPercent != null && readingPercent < fillThreshold - FILL_RESET_MARGIN) {
    await db.clearAlertState(fillKey);
  }

  for (const node of nodes) {
    const seenAtCandidates = [
      node.last_seen,
      node.latest_reading_time,
      latest && latest.node_id === node.node_id ? latest.time : null,
    ].filter(Boolean);
    const seenAt = seenAtCandidates.sort((a, b) => new Date(b) - new Date(a))[0] || null;
    const silentKey = `${site.site_id}:silent:${node.node_id}`;
    const lowBatteryKey = `${site.site_id}:battery:${node.node_id}`;
    const age = seenAt ? Date.now() - new Date(seenAt).getTime() : null;
    if (age != null && age > settings.silent_hours * 3600000) {
      if (await db.claimAlert(silentKey, site.site_id, 'silent', 24)) {
        try {
          await sendAdminAlert(settings, site, `Sensor ${node.node_id} at ${site.name} has been silent for more than ${settings.silent_hours} hours.`, `Sedrion alert: Sensor offline at ${site.name}`);
        } catch (err) {
          await db.clearAlertState(silentKey);
          throw err;
        }
      }
    } else {
      await db.clearAlertState(silentKey);
    }

    const batteryLow = age != null && age <= settings.silent_hours * 3600000 &&
      node.battery_mv != null && Number(node.battery_mv) < settings.low_battery_mv;
    if (batteryLow) {
      if (await db.claimAlert(lowBatteryKey, site.site_id, 'low_battery', 24)) {
        try {
          await sendAdminAlert(settings, site, `Sensor ${node.node_id} at ${site.name} has low battery (${Math.round(node.battery_mv)} mV).`, `Sedrion alert: Low sensor battery at ${site.name}`);
        } catch (err) {
          await db.clearAlertState(lowBatteryKey);
          throw err;
        }
      }
    } else {
      await db.clearAlertState(lowBatteryKey);
    }
  }
}

async function start() {
  // ---------- Startup checks ----------
  // Same promise as the call at the top, so the broker is only started once.
  await ensureBroker();

  // Fail early with a clear message if PostgreSQL is not running.
  if (typeof db.query === 'function') {
    try {
      await db.query('SELECT 1');
    } catch (e) {
      console.error('Cannot reach PostgreSQL. Is the PostgreSQL service running?', e.message);
      process.exit(1);
    }
  }

  // ---------- Auth ----------
  // Reset codes are short-lived (10 min) so an in-memory map is acceptable; a restart only means
  // the user requests a new code.
  const resetCodes = new Map();
  const RESET_MAX_ATTEMPTS = 5;
  const RESET_RESEND_COOLDOWN_MS = 60 * 1000;

  function generateSixDigitCode() {
    return crypto.randomInt(100000, 1000000).toString();
  }

  function codesMatch(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  app.post('/api/register', async (req, res) => {
    const { first_name, last_name, username, email, password } = req.body;
    if (!first_name || !last_name || !username || !email || !password) {
      return res.status(400).json({ error: 'All fields are required.' });
    }
    // Self-registration always creates a cleaner. Admins promote accounts from the Accounts page,
    // so nobody can request admin rights through the sign-up form.
    const cleanRole = 'cleaner';
    if (String(password).length < auth.MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Password must be at least ${auth.MIN_PASSWORD_LENGTH} characters.` });
    }
    const cleanUsername = String(username).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(cleanUsername)) {
      return res.status(400).json({
        error: 'Username must be 3–40 characters and start with a letter or number (a-z, 0-9, ., -, _ only).',
      });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    try {
      const existingUsername = await db.getUserByUsername(cleanUsername);
      if (existingUsername) {
        if (existingUsername.is_active === false) {
          return res.status(409).json({
            error: 'An account with this username is already pending admin approval.',
            code: 'ACCOUNT_PENDING_APPROVAL',
          });
        }
        return res.status(409).json({
          error: 'That username is already taken. Please choose another.',
        });
      }

      const existingEmail = await db.getUserByEmail(cleanEmail);
      if (existingEmail) {
        if (existingEmail.is_active === false) {
          return res.status(409).json({
            error: 'An account with this email is already pending admin approval.',
            code: 'ACCOUNT_PENDING_APPROVAL',
          });
        }
        return res.status(409).json({
          error: 'An account with this email already exists. Please sign in.',
        });
      }

      const fullName = `${String(first_name).trim()} ${String(last_name).trim()}`;
      const nameSlug = String(first_name).trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'volunteer';
      const randomHex = crypto.randomBytes(3).toString('hex');
      const finalNtfyTopic = `sedrion-muntinlupa-${nameSlug}-${randomHex}`;

      const user = await auth.registerUser(cleanUsername, password, cleanRole, {
        email: cleanEmail,
        fullName,
        deploymentArea: 'Unassigned',
        contactNumber: null,
        avatarUrl: null,
        ntfyTopic: finalNtfyTopic,
        isActive: false,
        activationCode: null,
      });

      res.status(201).json({
        pendingApproval: true,
        username: user.username,
        email: user.email,
        message: 'Account created! An administrator must accept your account before you can sign in.',
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({
          error: 'That username or email is already registered.',
        });
      }
      res.status(400).json({ error: err.message || 'Registration failed.' });
    }
  });

  // Brute-force protection: 10 failed logins for one account, or 50 from one IP address (school
  // Wi-Fi puts many people behind one IP), within 15 minutes locks that account/IP out for the
  // rest of the window. A successful login clears the account counter.
  const LOGIN_MAX_FAILS = 10;
  const LOGIN_MAX_FAILS_PER_IP = 50;
  const LOGIN_WINDOW_MS = 15 * 60 * 1000;
  const loginFails = new Map();

  function loginFailKeys(req, username) {
    return [`u:${String(username || '').trim().toLowerCase()}`, `ip:${req.ip}`];
  }
  function loginLockedFor(keys) {
    const now = Date.now();
    let wait = 0;
    for (const key of keys) {
      const entry = loginFails.get(key);
      if (!entry) continue;
      if (now - entry.first > LOGIN_WINDOW_MS) { loginFails.delete(key); continue; }
      const limit = key.startsWith('ip:') ? LOGIN_MAX_FAILS_PER_IP : LOGIN_MAX_FAILS;
      if (entry.count >= limit) wait = Math.max(wait, entry.first + LOGIN_WINDOW_MS - now);
    }
    return wait;
  }
  function recordLoginFail(keys) {
    const now = Date.now();
    for (const key of keys) {
      const entry = loginFails.get(key);
      if (!entry || now - entry.first > LOGIN_WINDOW_MS) loginFails.set(key, { count: 1, first: now });
      else entry.count += 1;
    }
  }
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of loginFails) if (now - entry.first > LOGIN_WINDOW_MS) loginFails.delete(key);
  }, 10 * 60 * 1000).unref();

  // Tiny public endpoint for uptime monitors (cron-job.org / UptimeRobot) to keep the free
  // Render instance awake. No login, no database work.
  app.get('/healthz', (req, res) => res.type('text').send('ok'));

  app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    const keys = loginFailKeys(req, username);
    const waitMs = loginLockedFor(keys);
    if (waitMs > 0) {
      const minutes = Math.ceil(waitMs / 60000);
      res.set('Retry-After', String(Math.ceil(waitMs / 1000)));
      return res.status(429).json({ error: `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or use Forgot password.` });
    }
    try {
      const user = await auth.verifyLogin(username, password);
      if (!user) {
        recordLoginFail(keys);
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      loginFails.delete(keys[0]);
      // New session id on login (prevents session fixation).
      req.session.regenerate(regenErr => {
        if (regenErr) return res.status(500).json({ error: 'Login failed' });
        req.session.user = user;
        res.json(user);
      });
    } catch (err) {
      if (err.code === 'ACCOUNT_PENDING_APPROVAL' || err.code === 'ACCOUNT_NOT_ACTIVATED') {
        return res.status(403).json({
          error: 'Your account is waiting for admin approval. An administrator must accept it before you can sign in.',
          code: 'ACCOUNT_PENDING_APPROVAL',
          email: err.user?.username,
        });
      }
      res.status(500).json({ error: 'Login failed' });
    }
  });

  // Email #3: Forgot Password -> Sends 6-digit code -> Entering code logs user in
  app.post('/api/forgot-password', async (req, res) => {
    const cleanEmail = (req.body.email || '').trim().toLowerCase();
    if (!cleanEmail) return res.status(400).json({ error: 'Please enter your email address.' });

    try {
      const user = await db.getUserByUsername(cleanEmail);
      if (!user) {
        return res.status(404).json({ error: 'No account found with that email address.' });
      }
      if (user.is_active === false) {
        return res.status(403).json({ error: 'Your account is waiting for admin approval.' });
      }

      if (!mailer.isRecoveryConfigured()) {
        return res.status(503).json({
          error: 'Email delivery is not configured on the server yet. An admin must add SMTP_USER and SMTP_PASS in Render Environment.',
        });
      }

      const previous = resetCodes.get(cleanEmail);
      if (previous && Date.now() - previous.sentAt < RESET_RESEND_COOLDOWN_MS) {
        return res.status(429).json({ error: 'A code was just sent. Please wait a minute before requesting another.' });
      }

      const code = generateSixDigitCode();
      resetCodes.set(cleanEmail, {
        attempts: 0,
        sentAt: Date.now(),
        userId: user.user_id,
        username: user.username,
        role: user.role,
        code,
        expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
      });

      const firstName = (user.full_name || 'Employee').split(' ')[0];
      await mailer.sendForgotPasswordEmail({
        to: user.email || cleanEmail,
        firstName,
        username: user.username,
        code,
      });

      res.json({ success: true, email: cleanEmail });
    } catch (err) {
      console.error('[FORGOT PASSWORD ERROR]', err);
      resetCodes.delete(cleanEmail);
      if (err.code === 'EAUTH' || err.responseCode === 535) {
        return res.status(500).json({
          error: 'Gmail rejected SMTP_USER / SMTP_PASS. Make sure SMTP_PASS is a 16-character Google App Password (not your regular Gmail password).',
        });
      }
      if (err.code === 'ETIMEDOUT' || err.code === 'ECONNECTION' || err.code === 'ESOCKET') {
        return res.status(500).json({
          error: 'Could not connect to Gmail SMTP from the server (connection timed out).',
        });
      }
      res.status(500).json({ error: `Failed to send recovery email: ${err.message || 'Unknown error'}` });
    }
  });

  app.post('/api/forgot-password/verify', async (req, res) => {
    const cleanEmail = (req.body.email || '').trim().toLowerCase();
    const code = (req.body.code || '').trim();
    const newPassword = req.body.new_password || '';

    if (!cleanEmail || !code) {
      return res.status(400).json({ error: 'Email and 6-digit code are required.' });
    }

    if (newPassword.trim().length < auth.MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a new password of at least ${auth.MIN_PASSWORD_LENGTH} characters.` });
    }

    const entry = resetCodes.get(cleanEmail);
    if (!entry) {
      return res.status(400).json({ error: 'Invalid or expired code. Please request a new one.' });
    }
    if (Date.now() > entry.expiresAt) {
      resetCodes.delete(cleanEmail);
      return res.status(400).json({ error: 'Code expired. Please request a new one.' });
    }
    if (!codesMatch(entry.code, code)) {
      entry.attempts += 1;
      if (entry.attempts >= RESET_MAX_ATTEMPTS) {
        resetCodes.delete(cleanEmail);
        return res.status(400).json({ error: 'Too many wrong codes. Please request a new one.' });
      }
      return res.status(400).json({ error: `Invalid 6-digit code. ${RESET_MAX_ATTEMPTS - entry.attempts} tries left.` });
    }

    try {
      await auth.updatePassword(entry.userId, newPassword.trim());
      resetCodes.delete(cleanEmail);

      const fresh = await db.getUserById(entry.userId);
      if (!fresh || fresh.is_active === false) {
        return res.status(403).json({ error: 'Password updated, but this account cannot sign in right now.' });
      }
      const sessionUser = { user_id: fresh.user_id, username: fresh.username, role: fresh.role };
      req.session.regenerate(regenErr => {
        if (regenErr) return res.status(500).json({ error: 'Password updated. Please sign in.' });
        req.session.user = sessionUser;
        res.json({ success: true, user: sessionUser });
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to verify code.' });
    }
  });

  app.post('/api/logout', (req, res) => {
    req.session.destroy(() => {
      res.json({ success: true });
    });
  });

  app.get('/api/me', auth.requireLogin, (req, res) => {
    res.json(req.session.user);
  });

  // ---------- Admin: manage user accounts & roles ----------
  app.get('/api/users', auth.requireAdmin, async (req, res) => {
    try {
      const users = await db.getAllUsers();
      res.json(users);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load user accounts.' });
    }
  });

  app.post('/api/users/:userId/approve', auth.requireAdmin, async (req, res) => {
    try {
      const updated = await db.activateUser(req.params.userId);
      if (!updated) return res.status(404).json({ error: 'Account not found.' });
      if (updated.role === 'cleaner') {
        db.syncCleanerForUser(updated).catch(syncErr => console.error('[CLEANER SYNC ERROR]', syncErr.message));
      }
      const recipientEmail = updated.email || (updated.username && updated.username.includes('@') ? updated.username : null);
      if (recipientEmail) {
        const firstName = (updated.full_name || 'Volunteer').split(' ')[0];
        mailer.sendWelcomeEmail({
          to: recipientEmail,
          firstName,
          fullName: updated.full_name || firstName,
          ntfyTopic: updated.ntfy_topic,
        }).catch(mailErr => console.error('[WELCOME EMAIL ERROR]', mailErr.message));
      }
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to approve account.' });
    }
  });

  app.patch('/api/users/:userId/role', auth.requireAdmin, async (req, res) => {
    const { role } = req.body;
    if (!['admin', 'employee', 'cleaner'].includes(role)) {
      return res.status(400).json({ error: 'role must be admin, employee, or cleaner' });
    }
    if (Number(req.params.userId) === Number(req.session.user.user_id) && role !== 'admin') {
      return res.status(400).json({ error: 'You cannot change your own admin role.' });
    }
    try {
      const updated = await db.updateUserRole(req.params.userId, role);
      if (!updated) return res.status(404).json({ error: 'Account not found.' });
      // Becoming a cleaner adds a cleaner contact; any other role hides it from the cleaner list
      // (db.listCleaners filters by role), so the change shows up straight away.
      if (updated.role === 'cleaner' && updated.is_active !== false) {
        await db.syncCleanerForUser(updated).catch(syncErr => console.error('[CLEANER SYNC ERROR]', syncErr.message));
      }
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update account role.' });
    }
  });

  app.delete('/api/users/:userId', auth.requireAdmin, async (req, res) => {
    if (Number(req.params.userId) === Number(req.session.user.user_id)) {
      return res.status(400).json({ error: 'You cannot remove your own account.' });
    }
    try {
      const deleted = await db.deleteUser(req.params.userId);
      if (!deleted) return res.status(404).json({ error: 'Account not found.' });
      res.json({ success: true, deleted });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to remove account.' });
    }
  });

  app.get('/api/cleaners', auth.requireRole('admin', 'employee'), async (req, res) => {
    try {
      res.json(await db.listCleaners());
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load cleaner contacts.' });
    }
  });

  app.post('/api/cleaners', auth.requireAdmin, async (req, res) => {
    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase() || null;
    if (!name || (!phone && !email)) return res.status(400).json({ error: 'Name and at least a phone number or email are required.' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    try {
      res.status(201).json(await db.createCleaner({ name, phone, email }));
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to add cleaner contact.' });
    }
  });

  app.patch('/api/cleaners/:cleanerId', auth.requireAdmin, async (req, res) => {
    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase() || null;
    if (!name || (!phone && !email)) return res.status(400).json({ error: 'Name and at least a phone number or email are required.' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    try {
      const cleaner = await db.updateCleaner(req.params.cleanerId, { name, phone, email });
      if (!cleaner) return res.status(404).json({ error: 'Cleaner not found.' });
      res.json(cleaner);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update cleaner contact.' });
    }
  });

  app.delete('/api/cleaners/:cleanerId', auth.requireAdmin, async (req, res) => {
    try {
      const deleted = await db.deleteCleaner(req.params.cleanerId);
      if (!deleted) return res.status(404).json({ error: 'Cleaner not found.' });
      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to remove cleaner contact.' });
    }
  });

  app.get('/api/thresholds', auth.requireLogin, async (req, res) => {
    try {
      const settings = await db.getDashboardSettings();
      res.json({
        fill_threshold: Number(settings.fill_threshold ?? 80),
        warn_threshold: Number(settings.warn_threshold ?? 50),
        empty_mm: Number(settings.empty_mm ?? 207),
        silent_hours: Number(settings.silent_hours ?? 24),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load thresholds.' });
    }
  });

  app.get('/api/settings', auth.requireAdmin, async (req, res) => {
    try {
      const settings = await db.getDashboardSettings();
      res.json({
        fill_threshold: Number(settings.fill_threshold ?? 80),
        warn_threshold: Number(settings.warn_threshold ?? 50),
        empty_mm: Number(settings.empty_mm ?? 207),
        silent_hours: Number(settings.silent_hours ?? 24),
        low_battery_mv: Number(settings.low_battery_mv ?? 3150),
        email_alerts_enabled: settings.email_alerts_enabled === true,
        sms_alerts_enabled: settings.sms_alerts_enabled === true,
        admin_email: settings.admin_email || '',
        admin_phone: settings.admin_phone || '',
        admin_recipients: await db.getAdminAlertEmails(),
        email_configured: mailer.isConfigured(),
        sms_configured: sms.isConfigured(),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load settings.' });
    }
  });

  app.put('/api/settings', auth.requireAdmin, async (req, res) => {
    const fillThreshold = Number(req.body.fill_threshold);
    const warnThreshold = req.body.warn_threshold == null ? 50 : Number(req.body.warn_threshold);
    const emptyMm = req.body.empty_mm == null ? 207 : Number(req.body.empty_mm);
    const silentHours = Number(req.body.silent_hours);
    const lowBatteryMv = Number(req.body.low_battery_mv);
    const email = String(req.body.admin_email || '').trim().toLowerCase();
    const phone = String(req.body.admin_phone || '').trim();
    const emailEnabled = req.body.email_alerts_enabled === true;
    const smsEnabled = req.body.sms_alerts_enabled === true;
    if (!Number.isInteger(fillThreshold) || fillThreshold < 50 || fillThreshold > 100) {
      return res.status(400).json({ error: 'Fullness alert threshold must be between 50 and 100%.' });
    }
    if (!Number.isInteger(warnThreshold) || warnThreshold < 10 || warnThreshold >= fillThreshold) {
      return res.status(400).json({ error: 'Getting full threshold must be between 10% and below the fullness alert threshold.' });
    }
    if (!Number.isInteger(emptyMm) || emptyMm < 100 || emptyMm > 2000) {
      return res.status(400).json({ error: 'Empty drain distance must be between 100 and 2000 mm.' });
    }
    if (!Number.isInteger(silentHours) || silentHours < 1 || silentHours > 720) {
      return res.status(400).json({ error: 'Silent sensor alert must be between 1 and 720 hours.' });
    }
    if (!Number.isInteger(lowBatteryMv) || lowBatteryMv < 1000 || lowBatteryMv > 6000) {
      return res.status(400).json({ error: 'Low-battery threshold must be between 1000 and 6000 mV.' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid extra recipient email address.' });
    }
    if (emailEnabled && !mailer.isConfigured()) {
      return res.status(400).json({ error: 'Configure SMTP_USER and SMTP_PASS before enabling email alerts.' });
    }
    let adminRecipients;
    try {
      adminRecipients = await db.getAdminAlertEmails();
    } catch (err) {
      console.error(err);
      return res.status(500).json({ error: 'Failed to save settings.' });
    }
    if (emailEnabled && !adminRecipients.length && !email) {
      return res.status(400).json({ error: 'No admin account has an email address. Add one in Accounts, or enter an extra recipient.' });
    }
    if (smsEnabled && !/^\+[1-9]\d{7,14}$/.test(phone)) {
      return res.status(400).json({ error: 'Enter the admin phone in international format (for example, +639...).' });
    }
    if (smsEnabled && !sms.isConfigured()) {
      return res.status(400).json({ error: 'Configure Twilio credentials before enabling SMS alerts.' });
    }
    try {
      const settings = await db.updateDashboardSettings({
        fill_threshold: fillThreshold,
        warn_threshold: warnThreshold,
        empty_mm: emptyMm,
        silent_hours: silentHours,
        low_battery_mv: lowBatteryMv,
        email_alerts_enabled: emailEnabled,
        sms_alerts_enabled: smsEnabled,
        admin_email: email || null,
        admin_phone: phone || null,
      });
      res.json({
        ...settings,
        admin_recipients: adminRecipients,
        email_configured: mailer.isConfigured(),
        sms_configured: sms.isConfigured(),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save settings.' });
    }
  });

  app.get('/api/reports', auth.requireAdmin, async (req, res) => {
    try {
      const rows = await db.getSiteReports();
      if (req.query.format === 'csv') {
        const quote = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
        const csv = [
          ['Site', 'Cleanings in last 30 days', 'Average estimated hours to full'],
          ...rows.map(row => [row.name, row.cleanings_30d, row.avg_hours_to_full_30d]),
        ].map(row => row.map(quote).join(',')).join('\r\n');
        res.type('text/csv').attachment('sedrion-reports.csv').send(csv);
        return;
      }
      res.json(rows);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to generate reports.' });
    }
  });

  // ---------- Sites ----------
  app.get('/api/sites', auth.requireLogin, async (req, res) => {
    try {
      const sites = await db.getAllSites();
      res.json(sites);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch sites' });
    }
  });

  // One request for the whole dashboard list (replaces one /api/sites/:id call per site).
  // Registered before /api/sites/:siteId so "summary" is not read as a site id.
  app.get('/api/sites/summary', auth.requireLogin, async (req, res) => {
    try {
      res.json(await db.getSitesSummary());
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch sites' });
    }
  });

  app.post('/api/sites', auth.requireAdmin, async (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const lat = Number(req.body.lat);
    const lon = Number(req.body.lon);
    if (!name || name.length > 120) {
      return res.status(400).json({ error: 'Site name is required (max 120 characters).' });
    }
    if (req.body.lat == null || req.body.lon == null || req.body.lat === '' || req.body.lon === '' ||
        !Number.isFinite(lat) || !Number.isFinite(lon) ||
        lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return res.status(400).json({ error: 'Latitude must be -90 to 90 and longitude -180 to 180.' });
    }
    try {
      const site = await db.createSite({ name, lat, lon, elevationRelative: null });
      res.json(site);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to create site' });
    }
  });

  // ---------- Site detail ----------
  app.patch('/api/sites/:siteId', auth.requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.siteId, 10);
      if (isNaN(id)) return res.status(400).json({ error: 'Invalid site id' });
      const name = req.body.name != null ? String(req.body.name).trim() : null;
      const lat = req.body.lat != null ? Number(req.body.lat) : null;
      const lon = req.body.lon != null ? Number(req.body.lon) : null;
      const fullMm = req.body.full_mm != null && req.body.full_mm !== '' ? Number(req.body.full_mm) : null;
      if (name !== null && !name) return res.status(400).json({ error: 'Site name cannot be empty.' });
      if (lat !== null && !Number.isFinite(lat)) return res.status(400).json({ error: 'Invalid latitude.' });
      if (lon !== null && !Number.isFinite(lon)) return res.status(400).json({ error: 'Invalid longitude.' });
      if ((lat !== null && (lat < -90 || lat > 90)) || (lon !== null && (lon < -180 || lon > 180))) {
        return res.status(400).json({ error: 'Location is out of range.' });
      }
      if (fullMm !== null && (!Number.isFinite(fullMm) || fullMm < 0 || fullMm > 1000)) {
        return res.status(400).json({ error: 'Full distance must be between 0 and 1000 mm.' });
      }

      // empty_mm: omitted = unchanged; null or blank = clear (use the global Settings value);
      // otherwise a whole number of mm from 100 to 2000 that is greater than the site's full_mm.
      const hasEmpty = Object.prototype.hasOwnProperty.call(req.body, 'empty_mm');
      const clearEmptyMm = hasEmpty && (req.body.empty_mm == null || String(req.body.empty_mm).trim() === '');
      let emptyMm = null;
      if (hasEmpty && !clearEmptyMm) {
        emptyMm = Number(req.body.empty_mm);
        if (!Number.isInteger(emptyMm) || emptyMm < 100 || emptyMm > 2000) {
          return res.status(400).json({ error: 'Empty distance must be a whole number from 100 to 2000 mm.' });
        }
        const current = await db.getSiteById(id);
        if (!current) return res.status(404).json({ error: 'Site not found' });
        // Compare with the full distance this same request sets, if any, else the saved one.
        const effectiveFull = fullMm !== null ? fullMm : Number(current.full_mm ?? 50);
        if (emptyMm <= effectiveFull) {
          return res.status(400).json({ error: `Empty distance must be greater than the full distance (${effectiveFull} mm).` });
        }
      }

      // warn_threshold / fill_threshold (% full): omitted = unchanged; null or blank = clear (use the
      // global Settings value); otherwise a whole number from 10 to 100, with warn below fill.
      const thresholdField = key => {
        if (!Object.prototype.hasOwnProperty.call(req.body, key)) return { set: false };
        const raw = req.body[key];
        if (raw == null || String(raw).trim() === '') return { set: true, clear: true, value: null };
        return { set: true, clear: false, value: Number(raw) };
      };
      const warnField = thresholdField('warn_threshold');
      const fillField = thresholdField('fill_threshold');
      for (const [field, label] of [[warnField, 'Getting full'], [fillField, 'Needs clearing']]) {
        if (field.set && !field.clear && (!Number.isInteger(field.value) || field.value < 10 || field.value > 100)) {
          return res.status(400).json({ error: `${label} threshold must be a whole number from 10 to 100%.` });
        }
      }
      if (warnField.set || fillField.set) {
        const [current, rawSettings] = await Promise.all([db.getSiteById(id), db.getDashboardSettings()]);
        if (!current) return res.status(404).json({ error: 'Site not found' });
        const next = {
          warn_threshold: warnField.set ? warnField.value : current.warn_threshold,
          fill_threshold: fillField.set ? fillField.value : current.fill_threshold,
        };
        const settings = normaliseSettings(rawSettings);
        const effWarn = next.warn_threshold != null ? Number(next.warn_threshold) : settings.warn_threshold;
        const effFill = next.fill_threshold != null ? Number(next.fill_threshold) : settings.fill_threshold;
        if (effWarn >= effFill) {
          return res.status(400).json({ error: `Getting full (${effWarn}%) must be below Needs clearing (${effFill}%).` });
        }
      }

      const updated = await db.updateSite(id, {
        name, lat, lon, fullMm, emptyMm, clearEmptyMm,
        warnThreshold: warnField.set && !warnField.clear ? warnField.value : null,
        fillThreshold: fillField.set && !fillField.clear ? fillField.value : null,
        clearWarnThreshold: Boolean(warnField.clear),
        clearFillThreshold: Boolean(fillField.clear),
      });
      if (!updated) return res.status(404).json({ error: 'Site not found' });
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update site' });
    }
  });

  // "Set empty level / full level from current reading": saves the median of the site's last few
  // readings (past 15 minutes) as sites.empty_mm or sites.full_mm. Median, so one spike can't set it.
  app.post('/api/sites/:siteId/calibrate', auth.requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.siteId, 10);
      if (isNaN(id)) return res.status(400).json({ error: 'Invalid site id' });
      const level = req.body && req.body.level;
      if (level !== 'empty' && level !== 'full') {
        return res.status(400).json({ error: "level must be 'empty' or 'full'." });
      }
      const site = await db.getSiteById(id);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      const rows = await db.getRecentDistancesForSite(id, 5, 15);
      if (rows.length < 3) {
        return res.status(409).json({ error: 'Need at least 3 sensor readings from the last 15 minutes. Make sure the sensor is on and sending, then try again.' });
      }
      const values = rows.map(r => Number(r.tof_mm)).sort((a, b) => a - b);
      const median = Math.round(values[Math.floor(values.length / 2)]);
      const spread = values[values.length - 1] - values[0];
      const settings = normaliseSettings(await db.getDashboardSettings());
      let updated;
      if (level === 'empty') {
        const full = Number(site.full_mm ?? 50);
        if (median < 100 || median > 2000) {
          return res.status(400).json({ error: `Current reading is ${median} mm; an empty distance must be from 100 to 2000 mm.` });
        }
        if (median <= full) {
          return res.status(400).json({ error: `Current reading (${median} mm) is not farther than the full distance (${full} mm). Is the bucket empty?` });
        }
        updated = await db.updateSite(id, { emptyMm: median });
      } else {
        const empty = Number(site.empty_mm ?? settings.empty_mm);
        if (median < 0 || median > 1000) {
          return res.status(400).json({ error: `Current reading is ${median} mm; a full distance must be from 0 to 1000 mm.` });
        }
        if (median >= empty) {
          return res.status(400).json({ error: `Current reading (${median} mm) is not closer than the empty distance (${empty} mm). Is the bucket full?` });
        }
        updated = await db.updateSite(id, { fullMm: median });
      }
      await db.addSiteNote({
        siteId: id,
        actor: req.session.user.username || 'Admin',
        note: `Sensor calibration: ${level} level set to ${median} mm from the current reading (${rows.length} readings, spread ${spread} mm).`,
      }).catch(() => {});
      res.json({ site: updated, level, value_mm: median, readings: rows.length, spread_mm: spread });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to calibrate site' });
    }
  });

  app.get('/api/sites/:siteId', auth.requireLogin, async (req, res) => {
    try {
      const id = parseInt(req.params.siteId, 10);
      if (isNaN(id)) return res.status(400).json({ error: 'Invalid site id' });
      const site = await db.getSiteById(id);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      const [latest, prediction, lastClear, clearHistory, nodes, activity] = await Promise.all([
        db.getLatestReadingForSite(id),
        db.getLatestPredictionForSite(id),
        db.getLastClearForSite(id),
        db.getSiteClearHistory(id),
        db.getNodesForSite(id),
        db.getSiteActivity(id),
      ]);
      res.json({ site, latest: latest || null, prediction: prediction || null, lastClear: lastClear || null, clearHistory, nodes, activity });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch site' });
    }
  });

  app.get('/api/sites/:siteId/readings', auth.requireLogin, async (req, res) => {
    try {
      const id = parseInt(req.params.siteId, 10);
      if (isNaN(id)) return res.status(400).json({ error: 'Invalid site id' });
      const hoursParam = req.query.hours;
      const hours = hoursParam == null ? null : Number(hoursParam);
      if (hours != null && ![24, 168, 720].includes(hours)) {
        return res.status(400).json({ error: 'hours must be 24, 168, or 720' });
      }
      const requestedLimit = parseInt(req.query.limit, 10) || 100;
      const limit = Math.min(requestedLimit, hours == null ? 1000 : 10000);
      const rows = (await db.getReadingHistoryForSite(id, limit, hours)).reverse();
      if (req.query.format === 'csv') {
        const [site, rawSettings] = await Promise.all([db.getSiteById(id), db.getDashboardSettings()]);
        const defaultEmpty = Number(rawSettings.empty_mm ?? 207);
        const quote = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
        const csv = [
          ['Time', 'Node ID', 'Distance (mm)', 'Fullness (%)', 'Rain', 'Battery (mV)', 'RSSI (dBm)'],
          ...rows.map(row => {
            const pctVal = site ? fullnessPercent(row, site, defaultEmpty) : null;
            return [
              new Date(row.time).toISOString(),
              row.node_id,
              row.tof_mm,
              pctVal == null ? '' : Math.round(pctVal),
              row.rain ? 'Yes' : 'No',
              row.battery_mv ?? '',
              row.rssi ?? '',
            ];
          }),
        ].map(r => r.map(quote).join(',')).join('\r\n');
        res.type('text/csv').attachment(`site-${id}-readings.csv`).send(csv);
        return;
      }
      res.json(rows);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch readings' });
    }
  });

  app.get('/api/sites/:siteId/streetview', auth.requireLogin, async (req, res) => {
    try {
      const site = await db.getSiteById(req.params.siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      const key = process.env.GOOGLE_MAPS_API_KEY;
      const location = `${site.lat},${site.lon}`;
      const heading = Number(site.heading ?? 0);
      // Always offer a link that opens the full Street View in Google Maps (new tab).
      const openUrl = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${Number(site.lat)},${Number(site.lon)}&heading=${heading}`;

      if (!key) {
        // No API key: use Google's keyless Street View embed. It can't tell us in advance whether
        // imagery exists here, so the page explains what a blank/grey frame means.
        const embedUrl = `https://www.google.com/maps?layer=c&cbll=${Number(site.lat)},${Number(site.lon)}&cbp=12,${heading},0,0,0&output=svembed`;
        return res.json({ available: true, keyless: true, embedUrl, openUrl, heading });
      }

      const metadataUrl = new URL('https://maps.googleapis.com/maps/api/streetview/metadata');
      metadataUrl.searchParams.set('location', location);
      metadataUrl.searchParams.set('key', key);
      const response = await fetch(metadataUrl);
      if (!response.ok) throw new Error(`Street View metadata returned ${response.status}`);
      const metadata = await response.json();
      if (metadata.status !== 'OK') {
        return res.json({ available: false, status: metadata.status, openUrl, message: 'Google has no Street View imagery at this exact spot. Try "Open in Google Maps" to look around nearby.' });
      }

      const embedUrl = new URL('https://www.google.com/maps/embed/v1/streetview');
      embedUrl.searchParams.set('key', key);
      embedUrl.searchParams.set('location', location);
      embedUrl.searchParams.set('heading', String(site.heading ?? 0));
      embedUrl.searchParams.set('fov', '80');
      res.json({ available: true, keyless: false, embedUrl: embedUrl.toString(), openUrl, heading, panoId: metadata.pano_id });
    } catch (err) {
      console.error('[STREET VIEW ERROR]', err);
      res.status(502).json({ error: 'Could not check Street View availability.' });
    }
  });

  app.patch('/api/sites/:siteId/heading', auth.requireAdmin, async (req, res) => {
    const heading = req.body.heading == null || req.body.heading === '' ? null : Number(req.body.heading);
    if (heading !== null && (!Number.isFinite(heading) || heading < 0 || heading >= 360)) {
      return res.status(400).json({ error: 'Heading must be between 0 and 359.99 degrees.' });
    }
    try {
      const updated = await db.updateSiteHeading(req.params.siteId, heading);
      if (!updated) return res.status(404).json({ error: 'Site not found' });
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update Street View direction.' });
    }
  });

  app.post('/api/sites/:siteId/test-readings/clear', auth.requireAdmin, async (req, res) => {
    try {
      const site = await db.getSiteById(req.params.siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      const deleted = await db.deleteTestReadingsForSite(site.site_id);
      res.json({ deleted });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to clear tagged test readings.' });
    }
  });

  // Employees are dashboard viewers: they can read everything but not log notes or clearings.
  app.post('/api/sites/:siteId/activity', auth.requireRole('admin', 'employee', 'cleaner'), async (req, res) => {
    const note = String(req.body.note || '').trim();
    if (!note) return res.status(400).json({ error: 'A note is required.' });
    try {
      const activity = await db.addSiteNote({
        siteId: req.params.siteId,
        actor: req.session.user.username,
        note: note.slice(0, 2000),
      });
      res.json(activity);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to add site note.' });
    }
  });

  // ---------- Mark cleared ----------
  app.post('/api/sites/:siteId/clear', auth.requireRole('admin', 'cleaner'), upload.single('photo'), async (req, res) => {
    let photoUrl = null;
    try {
      const note = String(req.body.note || '').trim().slice(0, 2000) || null;
      if (req.file) {
        photoUrl = await storage.savePhoto(req.file, `clear_${crypto.randomUUID()}`);
      }
      const event = await db.insertClearEvent({
        siteId: req.params.siteId,
        clearedBy: req.session.user.username,
        note,
        photoUrl,
      });
      res.json(event);
    } catch (err) {
      if (req.file) storage.removeTemp(req.file.path);
      if (err.status === 400) return res.status(400).json({ error: err.message });
      if (photoUrl) storage.deletePhoto(photoUrl).catch(() => {});
      console.error(err);
      res.status(500).json({ error: 'Failed to log clear event' });
    }
  });

  // ---------- Assign a cleaner ----------
  app.post('/api/sites/:siteId/assign', auth.requireRole('admin', 'employee'), async (req, res) => {
    const { assignedTo } = req.body;
    if (!assignedTo) return res.status(400).json({ error: 'assignedTo (user_id) required' });
    try {
      const assignment = await db.createAssignment({
        siteId: req.params.siteId,
        assignedTo,
        assignedBy: req.session.user.user_id
      });
      res.json(assignment);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to create assignment' });
    }
  });

  // Site+cleaner pairs whose assignment request is in progress (stops simultaneous double clicks).
  const assignLocks = new Set();
  app.post('/api/sites/:siteId/cleaner-assignments', auth.requireRole('admin', 'employee'), async (req, res) => {
    const cleanerId = Number(req.body.cleanerId);
    if (!Number.isInteger(cleanerId) || cleanerId < 1) {
      return res.status(400).json({ error: 'Choose a cleaner from the contacts list.' });
    }
    try {
      const site = await db.getSiteById(req.params.siteId);
      if (!site) return res.status(404).json({ error: 'Site not found.' });
      const cleaner = await db.getCleanerById(cleanerId);
      if (!cleaner) return res.status(404).json({ error: 'Cleaner not found.' });
      if (!(await db.isAssignableCleaner(cleanerId))) {
        return res.status(400).json({ error: `${cleaner.name}'s account is no longer a cleaner, so they can't be assigned.` });
      }
      // Ignore repeat clicks: the same cleaner on the same site within 2 minutes is not
      // assigned (or notified) again. The lock also stops two clicks arriving at once.
      const lockKey = `${site.site_id}:${cleanerId}`;
      if (assignLocks.has(lockKey)) {
        return res.status(409).json({ error: `${cleaner.name} is already being assigned to this site.` });
      }
      assignLocks.add(lockKey);
      try {
      const recent = await db.getRecentAssignment(site.site_id, cleanerId, 120);
      if (recent) {
        return res.status(200).json({ assignment: recent, duplicate: true, delivery: 'duplicate', notificationError: null });
      }
      const assignment = await db.assignCleaner({
        siteId: site.site_id,
        cleanerId,
        assignedBy: req.session.user.username,
      });
      const matchedUser = await db.findUserForCleaner(cleaner);
      if (matchedUser) {
        await db.createAssignment({
          siteId: site.site_id,
          assignedTo: matchedUser.user_id,
          assignedBy: req.session.user.user_id,
        });
      }
      const latest = await db.getLatestReadingForSite(site.site_id);
      const settings = normaliseSettings(await db.getDashboardSettings());
      const readingFresh = latest && Date.now() - new Date(latest.time).getTime() <= settings.silent_hours * 3600000;
      const fullness = readingFresh ? fullnessPercent(latest, site, settings.empty_mm) : null;
      const thresholds = siteThresholds(site, settings);
      const urgency = fullness == null ? 'No current sensor reading'
        : fullness >= thresholds.fill ? 'Needs clearing'
          : fullness >= thresholds.warn ? 'Getting full'
            : 'Normal';
      const locationLink = mapsLink(site);
      let delivery = 'unavailable';
      let notificationError = null;
      try {
        if (cleaner.email && mailer.isConfigured()) {
          await mailer.sendDispatchEmail({
            to: cleaner.email,
            cleanerName: cleaner.name,
            siteName: site.name,
            urgency,
            mapsLink: locationLink,
          });
          delivery = 'email';
        } else if (cleaner.phone && sms.isConfigured()) {
          await sms.sendSms(
            cleaner.phone,
            `Sedrion: ${site.name} assigned to you. Status: ${urgency}. Map: ${locationLink}`
          );
          delivery = 'sms';
        }
      } catch (notifyErr) {
        console.error('[ASSIGNMENT NOTIFICATION ERROR]', notifyErr);
        delivery = 'failed';
        notificationError = 'Assignment was saved, but its notification could not be sent.';
      }
      if (delivery === 'unavailable') {
        console.warn(`[ASSIGNMENT NOTIFICATION SKIPPED] No configured delivery channel for cleaner ${cleaner.cleaner_id}`);
      }
      res.status(201).json({ assignment, delivery, notificationError });
      } finally {
        assignLocks.delete(lockKey);
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to assign cleaner.' });
    }
  });

  // ---------- Cleaner: view/complete their assignments ----------
  app.get('/api/my-assignments', auth.requireLogin, async (req, res) => {
    try {
      res.json(await db.getPendingAssignmentsForUser(req.session.user.user_id));
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load assignments.' });
    }
  });

  app.post('/api/assignments/:id/complete', auth.requireRole('admin', 'cleaner'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid assignment id' });
    try {
      const user = req.session.user;
      const updated = await db.completeAssignment(id, user.user_id, user.role === 'admin');
      if (!updated) return res.status(404).json({ error: 'Assignment not found or not assigned to you.' });
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to complete assignment.' });
    }
  });

  // ---------- Nodes & Mode Switching ----------
  app.get('/api/nodes', auth.requireLogin, async (req, res) => {
    try {
      const nodes = await db.getAllNodes();
      res.json(nodes);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch nodes' });
    }
  });

  app.post('/api/sites/:siteId/nodes', auth.requireAdmin, async (req, res) => {
    const { siteId } = req.params;
    const { node_id, device_id, status, move } = req.body;
    const cleanNodeId = String(node_id || '').trim();

    if (!cleanNodeId) {
      return res.status(400).json({ error: 'Sensor label is required (for example A1).' });
    }
    if (cleanNodeId.length > 80) {
      return res.status(400).json({ error: 'Sensor label must be 80 characters or fewer.' });
    }

    try {
      const site = await db.getSiteById(siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      // Registering an ID that already exists would silently move it to this site. Ask first.
      const existing = await db.getNodeById(cleanNodeId);
      if (existing && existing.site_id != null && String(existing.site_id) !== String(site.site_id) && move !== true) {
        const currentSite = await db.getSiteById(existing.site_id);
        return res.status(409).json({
          error: `Sensor ${cleanNodeId} is already installed at ${currentSite ? currentSite.name : 'another site'}.`,
          code: 'NODE_EXISTS',
          current_site: currentSite ? { site_id: currentSite.site_id, name: currentSite.name } : null,
        });
      }

      const node = await db.createNode({
        nodeId: cleanNodeId,
        deviceId: device_id ? parseInt(device_id, 10) : null,
        siteId,
        status: status || 'active'
      });
      await db.forgetUnregisteredNode(cleanNodeId).catch(() => {});
      res.json(node);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to register sensor.' });
    }
  });

  // Sensors that are sending readings but haven't been registered to a site yet (last 24 h).
  app.get('/api/nodes/unregistered', auth.requireAdmin, async (req, res) => {
    try {
      res.json(await db.getUnregisteredNodes());
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load detected sensors.' });
    }
  });

  app.get('/api/sites/:siteId/nodes', auth.requireLogin, async (req, res) => {
    try {
      const nodes = await db.getNodesForSite(req.params.siteId);
      res.json(nodes);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch nodes' });
    }
  });

  app.post('/api/nodes/:nodeId/tare', auth.requireAdmin, async (req, res) => {
    try {
      const node = await db.getNodeById(req.params.nodeId);
      if (!node) return res.status(404).json({ error: 'Node not found' });
      const calibration = await db.tareNode(node.node_id, req.session.user.username);
      if (!calibration) return res.status(409).json({ error: 'No valid reading is available to tare.' });
      res.json(calibration);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to tare node' });
    }
  });

  app.delete('/api/sites/:siteId', auth.requireAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.siteId, 10);
      if (isNaN(id)) return res.status(400).json({ error: 'Invalid site id' });
      const site = await db.getSiteById(id);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      if (String(req.body.confirmName || '').trim() !== site.name) {
        return res.status(400).json({ error: 'Type the exact site name to confirm deletion.' });
      }
      const deleted = await db.deleteSite(id);
      if (!deleted) return res.status(404).json({ error: 'Site not found' });
      res.json({ success: true, deleted });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to delete site' });
    }
  });

  app.post('/api/sites/:siteId/photo', auth.requireAdmin, upload.single('photo'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No photo uploaded' });
      const site = await db.getSiteById(req.params.siteId);
      if (!site) {
        storage.removeTemp(req.file.path);
        return res.status(404).json({ error: 'Site not found' });
      }
      // Checks the file's real type (JPEG/PNG/WebP) and ignores the uploaded file name/extension.
      const imageUrl = await storage.savePhoto(req.file, `site_${site.site_id}_${Date.now()}`);
      const updated = await db.updateSiteImage(site.site_id, imageUrl);
      if (site.image_url && site.image_url !== imageUrl) {
        storage.deletePhoto(site.image_url).catch(e => console.error('[storage]', e.message));
      }
      res.json(updated);
    } catch (err) {
      if (req.file) storage.removeTemp(req.file.path);
      if (err.status === 400) return res.status(400).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: 'Failed to upload photo' });
    }
  });

  app.delete('/api/sites/:siteId/photo', auth.requireAdmin, async (req, res) => {
    try {
      const site = await db.getSiteById(req.params.siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      if (site.image_url) await storage.deletePhoto(site.image_url);

      const updated = await db.updateSiteImage(req.params.siteId, null);
      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to delete photo' });
    }
  });

  // Admin: Switch node between 'operational' (LoRa mesh) and 'charging' (ESP-NOW)
  app.post('/api/nodes/:nodeId/mode', auth.requireAdmin, async (req, res) => {
    const { mode } = req.body;
    if (!['operational', 'charging'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be operational or charging' });
    }

    try {
      const existing = await db.getNodeById(req.params.nodeId);
      if (!existing) return res.status(404).json({ error: 'Node not found' });

      const updated = await db.setNodeMode(existing.node_id, mode);
      // Saved so the server connected to the gateway's broker relays it, even if this one is not (e.g. Render).
      await db.requestNodeMode(existing.node_id, mode);
      publishModeCommand({
        nodeId: existing.node_id,
        deviceId: existing.device_id,
        mode,
      });

      res.json(updated);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to switch node mode' });
    }
  });

  // How often email/SMS alert conditions are checked (fill level, silent sensor, low battery).
  // Default 30 s; override with ALERT_CHECK_SECONDS. A run is skipped if the previous one is still going.
  const alertCheckMs = Math.max(10, Number(process.env.ALERT_CHECK_SECONDS || 30)) * 1000;
  let alertCheckRunning = false;
  const alertInterval = setInterval(async () => {
    if (alertCheckRunning) return;
    alertCheckRunning = true;
    try {
      await evaluateAlerts();
    } catch (err) {
      console.error('[ALERT CHECK ERROR]', err);
    } finally {
      alertCheckRunning = false;
    }
  }, alertCheckMs);
  if (typeof alertInterval.unref === 'function') alertInterval.unref();
  evaluateAlerts().catch(err => console.error('[ALERT CHECK ERROR]', err));
  db.ensureIndexes()
    .then(() => console.log('[db] indexes ready'))
    .then(() => db.syncAllCleanerAccounts())
    .then(n => console.log(`[db] cleaner contacts synced for ${n} cleaner account(s)`))
    .catch(err => console.error('[db] could not create indexes:', err.message));
  app.listen(PORT, () => console.log(`Sedrion server running on http://localhost:${PORT}`));
}

start().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
