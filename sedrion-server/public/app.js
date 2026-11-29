const $ = id => document.getElementById(id);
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
  const r = await fetch(u, o);
  if (r.status === 401 && !u.includes('login')) {
    location.href = '/login.html';
    throw new Error('Signed out');
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}

const pct = (t, s) => {
  const e = 207, f = s.full_mm ?? 50;
  return Math.max(0, Math.min(100, (e - t) / (e - f) * 100));
};

const tone = p => p == null
  ? { k: '', w: 'No reading', c: '#8a9aa8' }
  : p >= 80
    ? { k: 'bad', w: 'Needs clearing', c: 'var(--bad)' }
    : p >= 50
      ? { k: 'warn', w: 'Filling', c: 'var(--warn)' }
      : { k: 'ok', w: 'Normal', c: 'var(--ok)' };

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

function isStale(value, maxAgeHours = 24) {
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