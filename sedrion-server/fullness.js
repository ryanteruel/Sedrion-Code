// Shared fullness math so the dashboard, email/SMS alerts, and ntfy all agree.
const DEFAULTS = {
  fill_threshold: 80,
  warn_threshold: 50,
  empty_mm: 207,
  full_mm: 50,
  silent_hours: 24,
  low_battery_mv: 3150,
};

function fullnessPercent(reading, site = {}, defaultEmptyMm = DEFAULTS.empty_mm) {
  const distance = Number(reading && reading.tof_mm);
  if (!reading || !Number.isFinite(distance) || distance < 0) return null;
  const empty = Number(site.empty_mm ?? defaultEmptyMm ?? DEFAULTS.empty_mm);
  const full = Number(site.full_mm ?? DEFAULTS.full_mm);
  if (empty <= full) return null;
  return Math.max(0, Math.min(100, (empty - distance) / (empty - full) * 100));
}

// A site's own thresholds where set (sites.warn_threshold / fill_threshold), otherwise the
// global Settings values. Always returns warn < fill.
function siteThresholds(site = {}, settings = {}) {
  const globalFill = Number(settings.fill_threshold ?? DEFAULTS.fill_threshold);
  const globalWarn = Number(settings.warn_threshold ?? DEFAULTS.warn_threshold);
  const fill = site && site.fill_threshold != null ? Number(site.fill_threshold) : globalFill;
  let warn = site && site.warn_threshold != null ? Number(site.warn_threshold) : globalWarn;
  if (!(warn < fill)) warn = Math.max(0, fill - 10);
  return { fill, warn };
}

// Normalises the raw dashboard_settings row into numbers with defaults.
function normaliseSettings(raw = {}) {
  return {
    fill_threshold: Number(raw.fill_threshold ?? DEFAULTS.fill_threshold),
    warn_threshold: Number(raw.warn_threshold ?? DEFAULTS.warn_threshold),
    empty_mm: Number(raw.empty_mm ?? DEFAULTS.empty_mm),
    silent_hours: Number(raw.silent_hours ?? DEFAULTS.silent_hours),
    low_battery_mv: Number(raw.low_battery_mv ?? DEFAULTS.low_battery_mv),
    email_alerts_enabled: raw.email_alerts_enabled === true,
    sms_alerts_enabled: raw.sms_alerts_enabled === true,
    admin_email: raw.admin_email || process.env.ADMIN_NOTIFICATION_EMAIL || null,
    admin_phone: raw.admin_phone || process.env.ADMIN_NOTIFICATION_PHONE || null,
  };
}

module.exports = { DEFAULTS, fullnessPercent, normaliseSettings, siteThresholds };
