const $ = id => document.getElementById(id);
window.sedrionSilentHours = 24;
window.sedrionThresholds = {
  fill_threshold: 80,
  warn_threshold: 50,
  empty_mm: 207,
  silent_hours: 24,
};

async function loadThresholds() {
  try {
    const t = await j('/api/thresholds');
    window.sedrionThresholds = {
      fill_threshold: Number(t.fill_threshold ?? 80),
      warn_threshold: Number(t.warn_threshold ?? 50),
      empty_mm: Number(t.empty_mm ?? 207),
      silent_hours: Number(t.silent_hours ?? 24),
    };
    window.sedrionSilentHours = window.sedrionThresholds.silent_hours;
    return window.sedrionThresholds;
  } catch {
    return window.sedrionThresholds;
  }
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

async function j(u, body, method) {
  const m = method || (body !== undefined ? 'POST' : 'GET');
  const o = { method: m, headers: {} };
  if (body !== null && body !== undefined) {
    o.headers['Content-Type'] = 'application/json';
    o.body = JSON.stringify(body);
  }
  const retryDelays = [800, 1600, 3200];
  let lastError;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    let r;
    try {
      r = await fetch(u, o);
    } catch (error) {
      lastError = error;
      if (m !== 'GET' || attempt === retryDelays.length) {
        throw new Error('Could not connect to Sedrion. Check your connection and try again.');
      }
      await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
      continue;
    }

    if (r.status === 401 && !u.includes('login')) {
      location.href = '/login.html';
      throw new Error('Signed out');
    }
    if ([502, 503, 504].includes(r.status) && m === 'GET' && attempt < retryDelays.length) {
      await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
      continue;
    }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      if ([502, 503, 504].includes(r.status)) {
        throw new Error('The server is taking longer than usual to wake up. Please retry in a moment.');
      }
      throw new Error(d.error || r.statusText);
    }
    return d;
  }
  throw new Error(lastError
    ? 'The server is taking longer than usual to wake up. Please retry in a moment.'
    : 'Could not load data. Please retry.');
}

const pct = (t, s) => {
  const e = Number(s?.empty_mm ?? window.sedrionThresholds?.empty_mm ?? 207);
  const f = Number(s?.full_mm ?? 50);
  if (e <= f) return 0;
  return Math.max(0, Math.min(100, (e - t) / (e - f) * 100));
};

const tone = p => {
  const fill = Number(window.sedrionThresholds?.fill_threshold ?? 80);
  const warn = Number(window.sedrionThresholds?.warn_threshold ?? 50);
  return p == null
    ? { k: '', w: 'No reading', c: '#8a9aa8' }
    : p >= fill
      ? { k: 'bad', w: 'Needs clearing', c: 'var(--bad)' }
      : p >= warn
        ? { k: 'warn', w: 'Getting full', c: 'var(--warn)' }
        : { k: 'ok', w: 'Normal', c: 'var(--ok)' };
};

const left = h => h == null
  ? 'Needs more readings to predict'
  : h < 48
    ? h.toFixed(1) + ' hours left'
    : (h / 24).toFixed(1) + ' days left';

function relativeTime(value) {
  if (!value) return 'Unknown';
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return 'Unknown';
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const intervals = [
    ['year', 31536000],
    ['month', 2592000],
    ['week', 604800],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60]
  ];
  for (const [unit, size] of intervals) {
    if (Math.abs(seconds) >= size) return formatter.format(Math.round(seconds / size), unit);
  }
  return formatter.format(seconds, 'second');
}

function isStale(value, maxAgeHours = window.sedrionSilentHours) {
  if (!value) return true;
  const timestamp = new Date(value).getTime();
  return !Number.isFinite(timestamp) || Date.now() - timestamp > maxAgeHours * 60 * 60 * 1000;
}

function toast(m) {
  const t = $('toast');
  t.textContent = m;
  t.classList.add('on');
  setTimeout(() => t.classList.remove('on'), 2600);
}

async function logout() {
  await j('/api/logout', null);
  location.href = '/login.html';
}

async function who() {
  const u = await j('/api/me');
  $('who').textContent = u.username + ' (' + u.role + ')';
  return u;
}