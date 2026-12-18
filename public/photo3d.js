// Prototype : vue 3D photoréaliste d'un vrai bus Ilévia, avec la « 3D Maps » de Google (Maps JavaScript API).
// Le suivi du bus reprend celui de la vue simplifiée : horaires de la course corrigés par le temps réel,
// court arrêt en station puis accélération, roulage et freinage pour arriver à l'heure prévue.
// Google compte les hauteurs depuis le niveau de la mer : l'altitude du sol vient de l'IGN (/api/trip?elev=1).

const DEG = Math.PI / 180;
const LANE = 1.8;            // voie de droite (m)
const REFRESH_MS = 15000;
// Caméra : point visé (devant ou sur le bus), distance au point visé, inclinaison (90 = horizontal)
const VIEWS = {
  driver: { aim: 45, aimAlt: 1.2, range: 45, tilt: 88 },
  chase: { aim: 4, aimAlt: 2.0, range: 34, tilt: 74 },
  drone: { aim: 30, aimAlt: 0, range: 320, tilt: 55 },
};

// ---------- Outils géographiques ----------
const M_LAT = 111_320;
const mLng = (lat) => 111_320 * Math.cos(lat * DEG);
const dist = (a, b) => Math.hypot((b[0] - a[0]) * mLng(a[1]), (b[1] - a[1]) * M_LAT);
const bearingOf = (a, b) => Math.atan2((b[0] - a[0]) * mLng(a[1]), (b[1] - a[1]) * M_LAT) / DEG;
const angleDiff = (a, b) => ((b - a + 540) % 360) - 180;
const offset = ([lng, lat], dx, dy) => [lng + dx / mLng(lat), lat + dy / M_LAT];

function buildPath(trip) {
  const cum = [0];
  for (let i = 1; i < trip.coords.length; i++) cum.push(cum[i - 1] + dist(trip.coords[i - 1], trip.coords[i]));
  // Altitudes manquantes : on recopie la voisine (le relief de Lille varie peu)
  const elev = trip.elev ?? trip.coords.map(() => null);
  let last = elev.find((z) => z != null) ?? 25;
  const z = elev.map((v) => (v == null ? last : (last = v)));
  return { coords: trip.coords, cum, z, stopDist: trip.stopAt.map((i) => cum[i]), length: cum.at(-1) };
}

function pointAt(path, s) {
  const { coords, cum, z } = path;
  s = Math.max(0, Math.min(path.length, s));
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  const a = coords[lo], b = coords[hi];
  const k = cum[hi] > cum[lo] ? (s - cum[lo]) / (cum[hi] - cum[lo]) : 0;
  const p = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  const bearing = bearingOf(a, b);
  const r = (bearing + 90) * DEG;
  return { p: offset(p, Math.sin(r) * LANE, Math.cos(r) * LANE), bearing, ground: z[lo] + (z[hi] - z[lo]) * k };
}

// ---------- Suivi d'un vrai bus ----------
const st = { routeId: null, trip: null, path: null, s: 0, v: 0, live: null, clockOffset: 0, view: 'driver', bearing: null, ground: null };
const serverNow = () => Date.now() + st.clockOffset;

function liveTarget(t) {
  const { stops } = st.trip;
  const sd = st.path.stopDist;
  const n = stops.length;
  if (t <= stops[0].dep) return { s: sd[0], v: 0, k: 0, wait: (stops[0].dep - t) / 1000 };
  if (t >= stops[n - 1].arr) return { s: sd[n - 1], v: 0, k: n - 1, wait: 0, ended: true };
  // Dernier arrêt desservi atteint ; un arrêt supprimé (skip) est traversé sans s'arrêter
  let k = 0;
  for (let j = 1; j < n - 1; j++) if (!stops[j].skip && stops[j].arr <= t) k = j;
  let next = k + 1;
  while (next < n - 1 && stops[next].skip) next++;
  // À l'arrêt jusqu'à l'heure de départ (le serveur donne aux bus un temps d'arrêt avant le départ annoncé)
  if (t < stops[k].dep) return { s: sd[k], v: 0, k, next, wait: (stops[k].dep - t) / 1000 };
  const T = (stops[next].arr - stops[k].dep) / 1000;
  const D = sd[next] - sd[k];
  const tau = (t - stops[k].dep) / 1000;
  if (T <= 1 || D <= 0) return { s: sd[next], v: 0, k: next, next: Math.min(next + 1, n - 1), wait: 0 };
  const w = stops[k].arr < stops[k].dep ? 0 : Math.min(10, 0.15 * T); // arrêt en station, sauf si les horaires en prévoient déjà un
  if (tau < w) return { s: sd[k], v: 0, k, next, wait: w - tau };
  const M = T - w, ta = Math.min(8, M / 3), vmax = D / (M - ta), u = tau - w;
  let s, v;
  if (u < ta) { s = 0.5 * (vmax / ta) * u * u; v = (vmax / ta) * u; }
  else if (u < M - ta) { s = 0.5 * vmax * ta + vmax * (u - ta); v = vmax; }
  else { const r = M - u; s = D - 0.5 * (vmax / ta) * r * r; v = (vmax / ta) * r; }
  return { s: sd[k] + s, v, k, next, wait: 0 };
}

async function loadVehicles(pick) {
  const { vehicles } = await fetch(`/api/vehicles?routes=${encodeURIComponent(st.routeId)}`).then((r) => r.json());
  vehicles.sort((a, b) => (b.realtime - a.realtime) || a.headsign.localeCompare(b.headsign, 'fr'));
  const sel = document.getElementById('busSelect');
  sel.innerHTML = vehicles.length
    ? vehicles.map((v) => `<option value="${v.id}">→ ${v.headsign} · ${v.timeline[1]?.name ?? v.timeline[0].name}</option>`).join('')
    : '<option value="">Aucun bus en circulation</option>';
  if (!vehicles.length) { showMessage('Aucun bus de cette ligne ne roule en ce moment.'); return; }
  if (st.trip && vehicles.some((v) => v.id === st.trip.id)) sel.value = st.trip.id;
  else if (pick || !st.trip) await followTrip(vehicles[0].id);
}

async function followTrip(id) {
  const same = st.trip?.id === id;
  const res = await fetch(`/api/trip?id=${encodeURIComponent(id)}${same ? '' : '&elev=1'}`);
  if (!res.ok) { st.trip = null; return loadVehicles(true); }
  const trip = await res.json();
  st.clockOffset = trip.now - Date.now();
  if (same) trip.elev = null; // tracé inchangé : on garde les altitudes déjà chargées
  const path = same ? st.path : buildPath(trip);
  st.trip = trip;
  document.getElementById('busSelect').value = trip.id;
  if (!same) {
    st.path = path;
    st.s = liveTarget(serverNow()).s;
    st.bearing = null;
    st.ground = null;
    const b = document.getElementById('badge');
    b.textContent = trip.line; b.style.background = trip.color; b.style.color = trip.textColor;
    document.getElementById('direction').textContent = `→ ${trip.headsign}`;
    setBusColor(trip.color);
  }
  showMessage('');
}

function step(dt) {
  const tgt = liveTarget(serverNow());
  st.live = tgt;
  const diff = tgt.s - st.s;
  if (Math.abs(diff) > 400) { st.s = tgt.s; st.v = tgt.v; return; }
  st.s += Math.max(0, tgt.v * dt + diff * Math.min(1, dt * 0.8));
  st.v += (tgt.v - st.v) * Math.min(1, dt * 3);
}

// ---------- Carte 3D Google ----------
let map3d = null;
let busModel = null;

async function initMap() {
  // L'API Google se charge de façon asynchrone : on attend qu'elle soit là
  while (!window.google?.maps?.importLibrary) await new Promise((r) => setTimeout(r, 50));
  const { Map3DElement, Polygon3DElement } = await google.maps.importLibrary('maps3d');
  map3d = new Map3DElement({
    center: { lat: 50.6365, lng: 3.0632, altitude: 300 },
    range: 600, tilt: 60, heading: 0,
    mode: 'HYBRID',
    defaultUIHidden: true,
  });
  map3d.addEventListener('gmp-error', (e) => {
    console.error('3D Maps :', e);
    showMessage('La 3D Google ne se charge pas pour ce compte (voir la console).');
  });
  document.getElementById('map3d').append(map3d);
  // Le bus : son contour (12 × 2,55 m) placé à 3,1 m au-dessus du sol et extrudé jusqu'au sol
  // (un modèle .glb maison s'affichait mal dans la 3D Google)
  busModel = new Polygon3DElement({ altitudeMode: 'RELATIVE_TO_GROUND', extruded: true, fillColor: '#3a7bd5', strokeColor: '#1d2a38', strokeWidth: 1 });
  st.busHidden = true; // ajouté à la carte au premier affichage, avec son contour
}

function busOutline(p, bearing) {
  const r = bearing * DEG;
  const fwd = [Math.sin(r), Math.cos(r)];
  const side = [Math.cos(r), -Math.sin(r)];
  const corner = (f, w) => {
    const q = offset(p, fwd[0] * f + side[0] * w, fwd[1] * f + side[1] * w);
    return { lat: q[1], lng: q[0], altitude: 3.1 };
  };
  return [corner(6, -1.27), corner(6, 1.27), corner(-6, 1.27), corner(-6, -1.27)];
}

function setBusColor(color) {
  if (busModel) busModel.fillColor = color;
}

// Caméra : visée sur un point devant le bus (ou sur le bus), à la bonne altitude au-dessus de la mer
function placeCamera(dt) {
  const view = VIEWS[st.view];
  const bus = pointAt(st.path, st.s);
  const look = pointAt(st.path, st.s + 30);
  const wanted = bearingOf(bus.p, look.p);
  st.bearing = st.bearing == null ? wanted : st.bearing + angleDiff(st.bearing, wanted) * Math.min(1, dt * 4);
  st.ground = st.ground == null ? bus.ground : st.ground + (bus.ground - st.ground) * Math.min(1, dt * 2);
  const r = st.bearing * DEG;
  const aim = offset(bus.p, Math.sin(r) * view.aim, Math.cos(r) * view.aim);
  map3d.center = { lat: aim[1], lng: aim[0], altitude: st.ground + view.aimAlt };
  map3d.range = view.range;
  map3d.tilt = view.tilt;
  map3d.heading = (st.bearing + 360) % 360;

  // Le bus n'est redessiné que s'il a bougé d'au moins 10 cm, et pas en vue conducteur (on est dedans)
  if (busModel) {
    const hidden = st.view === 'driver';
    if (hidden !== st.busHidden) {
      st.busHidden = hidden;
      if (hidden) busModel.remove(); // un contour vide est refusé par Google : on retire le bus de la carte
      else { busModel.path = busOutline(bus.p, st.bearing); map3d.append(busModel); }
    }
    if (!hidden && (!st.busDrawn || dist(st.busDrawn, bus.p) > 0.1)) {
      st.busDrawn = bus.p;
      busModel.path = busOutline(bus.p, st.bearing);
    }
  }
}

// ---------- Tableau de bord ----------
function hud() {
  const { stops } = st.trip;
  const { k, wait, ended, next: nx = k + 1 } = st.live ?? liveTarget(serverNow());
  const set = (id, t) => { document.getElementById(id).textContent = t; };
  if (ended) { set('nextLabel', 'Terminus'); set('nextStop', stops.at(-1).name); set('nextDist', 'course terminée'); }
  else if (wait > 0) { set('nextLabel', 'À l\'arrêt'); set('nextStop', stops[k].name); set('nextDist', `départ dans ${Math.ceil(wait)} s`); }
  else {
    const d = st.path.stopDist[nx] - st.s;
    set('nextLabel', 'Prochain arrêt'); set('nextStop', stops[nx].name);
    set('nextDist', d > 950 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d / 10) * 10} m`);
  }
  const ref = stops[Math.min(k + 1, stops.length - 1)];
  const delay = document.getElementById('delay');
  delay.textContent = !st.trip.realtime ? 'horaire théorique' : Math.abs(ref.delay) < 60 ? 'à l\'heure' : `${ref.delay > 0 ? '+' : ''}${Math.round(ref.delay / 60)} min`;
  delay.className = !st.trip.realtime ? 'delay theo' : ref.delay >= 120 ? 'delay late' : 'delay ok';
  set('speed', Math.round(st.v * 3.6));
}

function showMessage(text) {
  const el = document.getElementById('message');
  el.textContent = text;
  el.hidden = !text;
}
window.addEventListener('gmaps-auth-failure', () => showMessage('Clé refusée par Google : vérifie que « Maps JavaScript API » est autorisée sur la clé 3D.'));

// ---------- Boucle ----------
let last = performance.now();
let hudAt = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (map3d && st.trip && st.path) {
    step(dt);
    placeCamera(dt);
    if (now - hudAt > 250) { hud(); hudAt = now; }
  }
  requestAnimationFrame(frame);
}

// ---------- Démarrage ----------
async function init() {
  const { lines } = await fetch('/api/network').then((r) => r.json());
  const buses = lines.filter((l) => l.mode === 'bus');
  const sel = document.getElementById('lineSelect');
  sel.innerHTML = buses.map((l) => `<option value="${l.id}">${l.name} · ${l.longName}</option>`).join('');
  const wanted = new URLSearchParams(location.search).get('ligne') ?? 'L5';
  st.routeId = (buses.find((l) => l.name.toUpperCase() === wanted.toUpperCase()) ?? buses[0]).id;
  sel.value = st.routeId;
  sel.onchange = () => { st.routeId = sel.value; st.trip = null; loadVehicles(true); };
  document.getElementById('busSelect').onchange = (e) => e.target.value && followTrip(e.target.value);
  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('[data-view]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    st.view = b.dataset.view;
  }));
  const controls = document.getElementById('controls');
  new ResizeObserver(() => document.documentElement.style.setProperty('--controls-h', `${controls.offsetHeight}px`)).observe(controls);

  await initMap();
  await loadVehicles(true);
  setInterval(async () => { if (st.trip) await followTrip(st.trip.id); await loadVehicles(false); }, REFRESH_MS);
  requestAnimationFrame(frame);
}

if (location.hostname === 'localhost') Object.assign(window, { st3d: st, getMap3d: () => map3d });
init();
