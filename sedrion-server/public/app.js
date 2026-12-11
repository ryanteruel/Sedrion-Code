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

// A site's own thresholds where set, else the global Settings ones (same rule as fullness.js).
const siteTh = s => {
  const fill = Number(s?.fill_threshold ?? window.sedrionThresholds?.fill_threshold ?? 80);
  let warn = Number(s?.warn_threshold ?? window.sedrionThresholds?.warn_threshold ?? 50);
  if (!(warn < fill)) warn = Math.max(0, fill - 10);
  return { fill, warn };
};

const tone = (p, s) => {
  const { fill, warn } = siteTh(s);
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

// Which method ml/predict.py used (predictions.model). Empty for predictions made before it was recorded.
function predictionMethodName(prediction) {
  const model = prediction && prediction.model;
  if (model === 'hybrid_rf') return 'Random Forest hybrid';
  if (model === 'physics') return 'Physics estimate';
  return '';
}
// The method is no longer shown after the forecast text (it stays in the dashboard tooltip).
const predictionMethodText = () => '';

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
// ---------- Shared map helpers (Leaflet) ----------
// Street / Satellite switch. Satellite uses Esri World Imagery (free, no API key) with road
// and place labels on top, which makes drains, gutters and grates much easier to spot.
function addBaseLayers(map, initial = 'street') {
  const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  });
  const imagery = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
  });
  const labels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    maxNativeZoom: 18,
    pane: 'overlayPane',
  });
  const satellite = L.layerGroup([imagery, labels]);
  const layers = { Street: street, Satellite: satellite };
  let saved = initial;
  try { saved = localStorage.getItem('sedrion-map-layer') || initial; } catch { /* storage unavailable */ }
  (saved === 'satellite' ? satellite : street).addTo(map);
  L.control.layers(layers, null, { position: 'topright', collapsed: false }).addTo(map);
  map.on('baselayerchange', e => {
    try { localStorage.setItem('sedrion-map-layer', e.name === 'Satellite' ? 'satellite' : 'street'); } catch { /* ignore */ }
  });
  L.control.scale({ imperial: false }).addTo(map);
  return layers;
}

// "Show my location" button. onFound(lat, lon, accuracyMeters) is optional.
function addLocateButton(map, onFound, title = 'Show my location') {
  const Control = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const box = L.DomUtil.create('div', 'leaflet-bar');
      const btn = L.DomUtil.create('a', 'map-locate-btn', box);
      btn.href = '#';
      btn.title = title;
      btn.setAttribute('role', 'button');
      btn.setAttribute('aria-label', title);
      btn.innerHTML = '&#9678;';
      L.DomEvent.disableClickPropagation(box);
      L.DomEvent.on(btn, 'click', e => {
        L.DomEvent.preventDefault(e);
        locateUser(map, onFound);
      });
      return box;
    },
  });
  map.addControl(new Control());
}

let userLocationLayer = null;
function locateUser(map, onFound) {
  if (!navigator.geolocation) {
    toast('This browser cannot share its location.');
    return;
  }
  toast('Finding your location…');
  navigator.geolocation.getCurrentPosition(pos => {
    const { latitude: lat, longitude: lon, accuracy } = pos.coords;
    if (userLocationLayer) userLocationLayer.remove();
    userLocationLayer = L.layerGroup([
      L.circle([lat, lon], { radius: accuracy, color: '#3182ce', weight: 1, fillOpacity: .12, interactive: false }),
      L.circleMarker([lat, lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#3182ce', fillOpacity: 1 })
        .bindTooltip('You are here'),
    ]).addTo(map);
    map.setView([lat, lon], Math.max(map.getZoom(), 17));
    if (onFound) onFound(lat, lon, accuracy);
  }, err => {
    toast(err.code === 1
      ? 'Location permission was denied. Allow location access for this site in your browser.'
      : 'Could not get your location. Try again outdoors or with Wi-Fi on.');
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
}
