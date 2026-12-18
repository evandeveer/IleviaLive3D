// Prototype : vue 3D en première personne d'un bus Ilévia qui roule sur le vrai tracé de sa ligne.
// Carte : MapLibre + tuiles OpenFreeMap (bâtiments OpenStreetMap extrudés, sans texture).
// Deux modes :
//  - « En direct » : on suit un vrai bus en circulation, d'après ses horaires corrigés par le temps réel Ilévia ;
//  - « Simulation » : un bus fictif parcourt la ligne (utile la nuit, quand rien ne roule).
import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';
import { setupEnvironment, applyLighting, loadTrees, showShelters, startVehicles, drawVehicles, currentVehicles } from '/env3d.js';
import { createTunnel } from '/tunnel3d.js';
import { createPhotoView } from '/photo.js';
import { createVehicleLayer } from '/vehicles3d.js';
import { createDashboard } from '/dashboard.js';
import { roadFraction } from '/motion.js';

const STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const CRUISE = 40 / 3.6;     // vitesse de croisière en ville (m/s)
const TURN_SPEED = 18 / 3.6; // vitesse dans les virages serrés
const ACCEL = 1.0;           // m/s²
const BRAKE = 1.3;           // m/s²
const DWELL = 12;            // arrêt aux stations (s)
const LANE_OFFSET = 1.8;     // la caméra roule sur la voie de droite, pas sur l'axe de la rue (m)

// Réglages des trois vues : hauteur de caméra, distance derrière le bus, point visé devant
const VIEWS = {
  driver: { alt: 2.6, back: -2, ahead: 30, targetAlt: 2.0 },
  chase: { alt: 9, back: 26, ahead: 25, targetAlt: 1.5 },
  drone: { alt: 120, back: 160, ahead: 60, targetAlt: 0 },
};

// Métro : vues dans le tunnel (Three.js) ; back < 0 = caméra à l'avant de la rame
const TUNNEL_VIEWS = {
  driver: { back: -12, alt: 2.4, ahead: 45 },
  chase: { back: 38, alt: 4.4, ahead: 10 },
};
const METRO_CRUISE = 60 / 3.6;
const METRO_DWELL = 15;

const LIVE_REFRESH_MS = 15000; // horaires de la course et liste des bus réinterrogés toutes les 15 s

const sim = {
  mode: 'live',     // 'live' (vrai bus) ou 'sim' (bus fictif)
  routeId: null,
  color: '#888',
  trip: null,       // course suivie en direct (voir /api/trip)
  vehicles: [],     // bus de la ligne en circulation
  clockOffset: 0,   // écart d'horloge navigateur / serveur (ms)
  live: null,       // dernier état calculé : { k, wait, ended }
  route: null,      // { line, directions }
  dir: 0,
  path: null,       // { coords, cum, stopDist, stops, length }
  s: 0,             // distance parcourue (m)
  v: 0,             // vitesse (m/s)
  dwell: 0,         // temps d'arrêt restant (s)
  nextStop: 1,
  playing: true,
  speedFactor: 1,
  view: 'driver',
  smoothBearing: null,
  orbit: { yaw: 0, lift: 0, zoom: 1 }, // vue Derrière : angle autour du véhicule (°), hauteur (-0,6…1,5), distance (×)
};

// ---------- Géométrie (mètres, en projection locale autour de Lille) ----------
const M_LAT = 111_320;
const mLng = (lat) => 111_320 * Math.cos((lat * Math.PI) / 180);
const dist = (a, b) => Math.hypot((b[0] - a[0]) * mLng(a[1]), (b[1] - a[1]) * M_LAT);
const bearingOf = (a, b) => (Math.atan2((b[0] - a[0]) * mLng(a[1]), (b[1] - a[1]) * M_LAT) * 180) / Math.PI;
const angleDiff = (a, b) => ((b - a + 540) % 360) - 180;

// Décale un point de `dx` mètres vers l'est et `dy` vers le nord
const offset = ([lng, lat], dx, dy) => [lng + dx / mLng(lat), lat + dy / M_LAT];

function buildPath(direction, metro = false) {
  const { coords, stopAt, stops, kinds } = direction;
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dist(coords[i - 1], coords[i]));
  const path = { coords, cum, stops, stopDist: stopAt.map((i) => cum[i]), length: cum.at(-1), metro, lane: metro ? 0 : LANE_OFFSET };
  // Altitude du sol au-dessus de la mer (IGN) ; points manquants : on recopie le voisin
  let lastZ = direction.elev?.find((z) => z != null) ?? 25;
  path.ground = coords.map((_, i) => { const z = direction.elev?.[i]; return z == null ? lastZ : (lastZ = z); });
  if (metro && kinds) path.alt = altitudeProfile(cum, kinds);
  return path;
}

// Hauteur de la voie (m) en chaque point : tunnel -9, viaduc +8, sol 0, raccordés par des rampes à 5 %
function altitudeProfile(cum, rawKinds) {
  const SLOPE = 0.05;
  const kinds = smoothKinds(cum, rawKinds);
  const alt = kinds.map((k) => (k === 'tunnel' ? -9 : k === 'bridge' ? 8 : 0));
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < alt.length; i++) {
      const d = (cum[i] - cum[i - 1]) * SLOPE;
      if (kinds[i] !== kinds[i - 1] || Math.abs(alt[i] - alt[i - 1]) > d) {
        alt[i] = Math.max(Math.min(alt[i], alt[i - 1] + d), alt[i - 1] - d);
      }
    }
    for (let i = alt.length - 2; i >= 0; i--) {
      const d = (cum[i + 1] - cum[i]) * SLOPE;
      alt[i] = Math.max(Math.min(alt[i], alt[i + 1] + d), alt[i + 1] - d);
    }
  }
  return alt;
}

// OpenStreetMap marque « tunnel » le moindre passage sous un pont routier et « bridge » le moindre ouvrage :
// un tunnel de moins de 200 m ou un pont de moins de 80 m prend le niveau des tronçons qui l'entourent.
function smoothKinds(cum, kinds) {
  const out = [...kinds];
  const runs = [];
  for (let i = 0; i < out.length;) {
    let j = i;
    while (j + 1 < out.length && out[j + 1] === out[i]) j++;
    runs.push({ kind: out[i], from: i, to: j, len: cum[j] - cum[i] });
    i = j + 1;
  }
  runs.forEach((r, k) => {
    const short = (r.kind === 'tunnel' && r.len < 200) || (r.kind === 'bridge' && r.len < 80);
    if (!short) return;
    const around = runs[k - 1]?.kind ?? runs[k + 1]?.kind;
    if (!around || around === r.kind) return;
    for (let i = r.from; i <= r.to; i++) out[i] = around;
  });
  return out;
}

// Altitude du sol (au-dessus de la mer) à la distance s
function groundAt(path, s) {
  const { cum, ground } = path;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  const k = cum[hi] > cum[lo] ? Math.min(1, Math.max(0, (s - cum[lo]) / (cum[hi] - cum[lo]))) : 0;
  return ground[lo] + (ground[hi] - ground[lo]) * k;
}

// Hauteur de la voie à la distance s
function altAt(path, s) {
  if (!path.alt) return 0;
  const { cum, alt } = path;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  const k = cum[hi] > cum[lo] ? Math.min(1, Math.max(0, (s - cum[lo]) / (cum[hi] - cum[lo]))) : 0;
  return alt[lo] + (alt[hi] - alt[lo]) * k;
}

// Point et cap à la distance s le long du tracé
function pointAt(path, s) {
  const { coords, cum } = path;
  s = Math.max(0, Math.min(path.length, s));
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  const a = coords[lo], b = coords[hi];
  const k = cum[hi] > cum[lo] ? (s - cum[lo]) / (cum[hi] - cum[lo]) : 0;
  return { p: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], bearing: bearingOf(a, b) };
}

// Point décalé sur la voie de droite
function lanePoint(path, s) {
  const { p, bearing } = pointAt(path, s);
  const r = ((bearing + 90) * Math.PI) / 180;
  const lane = path.lane ?? LANE_OFFSET;
  return { p: offset(p, Math.sin(r) * lane, Math.cos(r) * lane), bearing };
}

// ---------- Carte ----------
const map = new maplibregl.Map({
  container: 'map',
  style: STYLE,
  center: [3.063, 50.637],
  zoom: 17,
  pitch: 75,
  maxPitch: 95,
  maxZoom: 24,
  canvasContextAttributes: { antialias: true },
  attributionControl: { compact: true },
});
if (location.hostname === 'localhost') window.map3d = map; // pour le débogage en local

// Mentions OpenStreetMap / OpenMapTiles obligatoires (licence), mais repliées en une petite icône ⓘ :
// le texte n'apparaît qu'au clic. MapLibre les déplie au chargement et au redimensionnement : on les replie.
// MapLibre les redéplie à plusieurs moments : on les garde repliées, sauf si l'utilisateur touche l'icône.
map.once('style.load', () => {
  const attrib = document.querySelector('.maplibregl-ctrl-attrib');
  if (!attrib) return;
  let userOpened = false;
  attrib.addEventListener('click', () => { userOpened = attrib.classList.contains('maplibregl-compact-show'); });
  const fold = () => { if (!userOpened && attrib.classList.contains('maplibregl-compact-show')) attrib.classList.remove('maplibregl-compact-show'); };
  new MutationObserver(fold).observe(attrib, { attributes: true, attributeFilter: ['class'] });
  fold();
});
map.dragRotate.disable();
map.scrollZoom.disable();
map.dragPan.disable();
map.touchZoomRotate.disable();
map.keyboard.disable();
map.doubleClickZoom.disable();

map.on('style.load', () => {
  const style = map.getStyle();
  for (const layer of style.layers) {
    // Environnement simplifié : on retire les points d'intérêt et on uniformise les bâtiments
    if (layer.type === 'symbol' && /poi|transit|aeroway|shield/.test(layer.id)) map.setLayoutProperty(layer.id, 'visibility', 'none');
    if (layer.type === 'fill-extrusion') {
      map.setPaintProperty(layer.id, 'fill-extrusion-opacity', 1);
      map.setLayerZoomRange(layer.id, 13, 24);
    }
  }
  // Routes à l'échelle, arbres, abribus, autres bus (voir env3d.js)
  setupEnvironment(map);

  // Tracé de la ligne, arrêts et le bus (une boîte 3D aux couleurs de la ligne)
  map.addSource('route', { type: 'geojson', data: emptyFC() });
  map.addSource('stops', { type: 'geojson', data: emptyFC() });
  map.addSource('bus', { type: 'geojson', data: emptyFC() });
  const firstExtrusion = map.getStyle().layers.find((l) => l.type === 'fill-extrusion')?.id;
  map.addLayer({
    id: 'route-line', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    // Repère au sol d'environ 1,2 m de large, à l'échelle réelle quel que soit le zoom (px = m × 2^z / 49 570 à Lille)
    paint: {
      'line-color': ['get', 'color'], 'line-opacity': 0.55,
      'line-width': ['interpolate', ['exponential', 2], ['zoom'], 12, 1.5, 17, 4, 24, 1.2 * 2 ** 24 / 49570],
    },
  }, firstExtrusion);
  map.addLayer({
    id: 'stops-pole', type: 'fill-extrusion', source: 'stops',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-height': 3, 'fill-extrusion-opacity': 1 },
  });
  map.addLayer({
    id: 'stops-label', type: 'symbol', source: 'stops',
    filter: ['==', ['geometry-type'], 'Point'],
    layout: {
      'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': 14,
      'text-offset': [0, -1.2], 'text-anchor': 'bottom', 'text-allow-overlap': true,
    },
    paint: { 'text-color': '#1c1f26', 'text-halo-color': '#ffffff', 'text-halo-width': 2 },
  });
  map.addSource('metro-struct', { type: 'geojson', data: emptyFC() });
  map.addLayer({
    id: 'metro-struct', type: 'fill-extrusion', source: 'metro-struct',
    paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-height': ['get', 'height'], 'fill-extrusion-opacity': 1 },
  });
  map.addLayer({
    id: 'bus-body', type: 'fill-extrusion', source: 'bus',
    paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-height': ['get', 'height'], 'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-opacity': 1 },
  });

  // Bus en 3D (modèle Three.js dessiné dans la carte)
  map.addLayer(vehicleLayer.layer);

  // Ciel et lumière d'après la position réelle du soleil, recalculés chaque minute
  updateLighting();
  setInterval(updateLighting, 60_000);
  init();
});

const emptyFC = () => ({ type: 'FeatureCollection', features: [] });
const vehicleLayer = createVehicleLayer(maplibregl);

// Lumière : automatique (heure réelle) ou forcée pour essayer jour / crépuscule / nuit
const LIGHT_MODES = [
  { label: '☀ Heure réelle', elevation: null },
  { label: '☀ Jour', elevation: 40 },
  { label: '🌇 Crépuscule', elevation: -2 },
  { label: '🌙 Nuit', elevation: -20 },
];
let lightMode = 0;
function updateLighting() {
  const { elevation } = applyLighting(map, new Date(), LIGHT_MODES[lightMode].elevation);
  // Étiquettes d'arrêts lisibles de nuit comme de jour
  const night = elevation < -2;
  map.setPaintProperty('stops-label', 'text-color', night ? '#f2f2f2' : '#1c1f26');
  map.setPaintProperty('stops-label', 'text-halo-color', night ? '#1c1f26' : '#ffffff');
}

// Rectangle orienté centré sur un point : `along` m dans le sens du cap, de `l0` à `l1` m sur le côté (droite > 0)
function orientedBox(p, bearing, along, l0, l1, f = 0) {
  const r = (bearing * Math.PI) / 180;
  const fwd = [Math.sin(r), Math.cos(r)];
  const side = [Math.cos(r), -Math.sin(r)];
  const corner = (a, b) => offset(p, fwd[0] * (f + a) + side[0] * b, fwd[1] * (f + a) + side[1] * b);
  const h = along / 2;
  return [[corner(h, l0), corner(h, l1), corner(-h, l1), corner(-h, l0), corner(h, l0)]];
}
const busPolygon = (p, bearing, length = 12) => orientedBox(p, bearing, length, -1.27, 1.27);

// Quadrilatère entre deux points du tracé, de `l0` à `l1` m sur le côté
function stripQuad(a, b, l0, l1) {
  const r = ((bearingOf(a, b) + 90) * Math.PI) / 180;
  const sx = Math.sin(r), sy = Math.cos(r);
  return [[offset(a, sx * l0, sy * l0), offset(b, sx * l0, sy * l0), offset(b, sx * l1, sy * l1), offset(a, sx * l1, sy * l1), offset(a, sx * l0, sy * l0)]];
}

// ---------- Métro en surface : viaducs, piles, voies au sol et stations aériennes ----------
function metroStructures(path) {
  const f = [];
  const add = (coords, base, height, color) => f.push({ type: 'Feature', properties: { base, height, color }, geometry: { type: 'Polygon', coordinates: coords } });
  const { coords, alt } = path;
  for (let i = 1; i < coords.length; i++) {
    const a = (alt[i - 1] + alt[i]) / 2;
    if (a < -0.3) continue; // en tunnel : rien en surface
    if (a > 1.5) {
      add(stripQuad(coords[i - 1], coords[i], -6.2, 2.6), a - 1.1, a, '#d3d0ca');      // tablier
      add(stripQuad(coords[i - 1], coords[i], -6.2, -5.95), a, a + 1.1, '#bdb9b2');   // garde-corps
      add(stripQuad(coords[i - 1], coords[i], 2.35, 2.6), a, a + 1.1, '#bdb9b2');
    } else {
      add(stripQuad(coords[i - 1], coords[i], -6.2, 2.6), 0, Math.max(0.12, a), '#a9a59d'); // plateforme au sol
    }
  }
  // Piles du viaduc tous les 30 m
  for (let d = 15; d < path.length; d += 30) {
    const h = altAt(path, d);
    if (h < 2.5) continue;
    const { p, bearing } = pointAt(path, d);
    add(orientedBox(p, bearing, 1.8, -2.7, -0.9), 0, h - 1.1, '#b7b3ac');
  }
  // Stations en surface ou sur viaduc : deux quais et un auvent
  path.stopDist.forEach((d) => {
    const h = altAt(path, d);
    if (h < -0.3) return;
    const { p, bearing } = pointAt(path, d);
    add(orientedBox(p, bearing, 52, 2.6, 6.6), Math.max(0, h - 1.1), h + 1.0, '#c4c1bb');
    add(orientedBox(p, bearing, 52, -10.2, -6.2), Math.max(0, h - 1.1), h + 1.0, '#c4c1bb');
    add(orientedBox(p, bearing, 54, -10.4, 6.8), h + 4.2, h + 4.5, '#6d7681');
  });
  return { type: 'FeatureCollection', features: f };
}

// ---------- Chargement d'une ligne ----------
async function init() {
  const { lines } = await fetch('/api/network').then((r) => r.json());
  const select = document.getElementById('lineSelect');
  const metros = lines.filter((l) => l.mode === 'metro');
  const buses = lines.filter((l) => l.mode === 'bus');
  sim.metroRoutes = new Set(metros.map((l) => l.id));
  if (new URLSearchParams(location.search).has('bus')) sim.mode = 'live';
  const opt = (l) => `<option value="${l.id}">${l.name} · ${l.longName}</option>`;
  select.innerHTML = `<optgroup label="Métro">${metros.map(opt).join('')}</optgroup><optgroup label="Bus">${buses.map(opt).join('')}</optgroup>`;
  const wanted = new URLSearchParams(location.search).get('ligne') ?? 'L4';
  const all = [...metros, ...buses];
  const start = all.find((l) => l.name.toUpperCase() === wanted.toUpperCase() || l.id === wanted) ?? buses[0];
  select.value = start.id;
  select.onchange = () => selectLine(select.value);
  setupControls();
  await selectLine(start.id);
  setInterval(refreshLive, LIVE_REFRESH_MS);
  dashboard = createDashboard({ maplibregl, serverNow, onPickVehicle });
  startVehicles(() => (sim.path ? lanePoint(sim.path, sim.s).p : null));
  requestAnimationFrame(frame);
}

async function loadLine(routeId, dir) {
  if (!sim.route || sim.route.line.id !== routeId) sim.route = await fetch(`/api/route?route=${encodeURIComponent(routeId)}&elev=1`).then((r) => r.json());
  sim.dir = dir % sim.route.directions.length;
  const direction = sim.route.directions[sim.dir];
  sim.path = buildPath(direction, sim.metroRoutes.has(routeId));
  Object.assign(sim, { s: 0, v: 0, dwell: DWELL / 2, nextStop: 1, smoothBearing: null });

  showPath(sim.route.line, `${direction.from} → ${direction.to}`, direction.coords);
}

// En-tête (badge + sens), tracé au sol et poteaux d'arrêt
function showPath(line, label, coords) {
  sim.color = line.color;
  const badge = document.getElementById('badge');
  badge.textContent = line.name ?? line.line;
  badge.style.background = line.color;
  badge.style.color = line.textColor;
  document.getElementById('direction').textContent = label;
  const url = new URL(location.href);
  url.searchParams.set('ligne', badge.textContent);
  history.replaceState(null, '', url);

  map.getSource('route').setData(sim.path.metro ? emptyFC() : {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { color: line.color }, geometry: { type: 'LineString', coordinates: coords } }],
  });
  // Bus : un abribus par arrêt, sur le trottoir de droite. Métro : viaducs, stations aériennes et tunnel en 3D.
  const shelters = sim.path.stops.map((st, i) => {
    const { p, bearing } = lanePoint(sim.path, sim.path.stopDist[i]);
    return { p, bearing, name: st.name };
  });
  showShelters(map, sim.path.metro ? [] : shelters, line.color);
  map.getSource('metro-struct').setData(sim.path.alt ? metroStructures(sim.path) : emptyFC());
  if (sim.path.alt) tunnel.build(sim.path, line.color);
  map.getSource('stops').setData({
    type: 'FeatureCollection',
    features: shelters.map(({ p, bearing, name }) => {
      const r = ((bearing + 90) * Math.PI) / 180;
      return { type: 'Feature', properties: { name }, geometry: { type: 'Point', coordinates: offset(p, Math.sin(r) * 5, Math.cos(r) * 5) } };
    }),
  });

  // Arbres le long de la ligne (une fois par ligne)
  if (sim.treesRoute !== sim.routeId) {
    sim.treesRoute = sim.routeId;
    loadTrees(map, sim.routeId);
  }
}

// ---------- Choix de ligne et de mode ----------
async function selectLine(routeId) {
  sim.routeId = routeId;
  sim.trip = null;
  if (sim.mode === 'live') await loadVehicles(true);
  else await loadLine(routeId, 0);
}

function setMode(mode) {
  if (mode === 'live') showMessage('');
  sim.mode = mode;
  document.body.dataset.mode = mode;
  document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  selectLine(sim.routeId);
}

// ---------- En direct ----------
const serverNow = () => Date.now() + sim.clockOffset;
const fmtDelay = (d) => (d == null ? 'horaire théorique' : Math.abs(d) < 60 ? 'à l\'heure' : d > 0 ? `+${Math.round(d / 60)} min` : `${Math.round(d / 60)} min (en avance)`);

// Liste des bus de la ligne ; `pick` : choisir un bus si on n'en suit aucun
async function loadVehicles(pick) {
  const routeId = sim.routeId;
  const { vehicles } = await fetch(`/api/vehicles?routes=${encodeURIComponent(routeId)}`).then((r) => r.json());
  if (routeId !== sim.routeId || sim.mode !== 'live') return; // l'utilisateur a changé d'avis entre-temps
  // Les bus suivis en temps réel d'abord, puis par destination
  sim.vehicles = vehicles.sort((a, b) => (b.realtime - a.realtime) || a.headsign.localeCompare(b.headsign, 'fr'));
  const busSelect = document.getElementById('busSelect');
  busSelect.innerHTML = vehicles.length
    ? vehicles.map((v) => `<option value="${v.id}">→ ${v.headsign} · ${v.timeline[1]?.name ?? v.timeline[0].name} · ${fmtDelay(v.delay)}</option>`).join('')
    : '<option value="">Aucun bus en circulation</option>';
  if (!vehicles.length) {
    // Rien ne roule sur cette ligne (nuit, ligne scolaire…) : on simule le trajet plutôt que de figer l'écran
    sim.trip = null;
    const name = document.getElementById('lineSelect').selectedOptions[0]?.textContent.split(' · ')[0] ?? '';
    setMode('sim');
    showMessage(`Aucun bus ${name} en circulation en ce moment : simulation du trajet.`, 6000);
    return;
  }
  // Véhicule demandé par la carte 2D (?bus=…), une seule fois
  const asked = new URLSearchParams(location.search).get('bus');
  if (asked) {
    const url = new URL(location.href);
    url.searchParams.delete('bus');
    history.replaceState(null, '', url);
    if (vehicles.some((v) => v.id === asked)) return followTrip(asked);
    showMessage('Ce véhicule a terminé sa course : on suit un autre de la ligne.', 5000);
  }
  if (sim.trip && vehicles.some((v) => v.id === sim.trip.id)) busSelect.value = sim.trip.id;
  else if (pick || !sim.trip) await followTrip(vehicles[0].id);
}

async function followTrip(tripId) {
  const res = await fetch(`/api/trip?id=${encodeURIComponent(tripId)}&elev=1`);
  if (!res.ok) { sim.trip = null; return loadVehicles(true); } // course terminée entre-temps
  const trip = await res.json();
  if (sim.mode !== 'live') return;
  sim.clockOffset = trip.now - Date.now();
  const same = sim.trip?.id === trip.id;
  sim.trip = trip;
  document.getElementById('busSelect').value = trip.id;
  if (!same) {
    clearTimeout(sim.endTimer);
    sim.endTimer = null;
    // Nouvelle course : nouveau tracé, la caméra se place directement sur le bus
    sim.path = buildPath({ coords: trip.coords, stopAt: trip.stopAt, stops: trip.stops, kinds: trip.kinds, elev: trip.elev }, sim.metroRoutes.has(trip.routeId));
    showPath(trip, `→ ${trip.headsign}`, trip.coords);
    Object.assign(sim, { s: liveTarget(serverNow()).s, v: 0, smoothBearing: null });
  }
  showMessage('');
}

async function refreshLive() {
  if (sim.mode !== 'live' || !sim.routeId) return;
  if (sim.trip) await followTrip(sim.trip.id);
  await loadVehicles(false);
}

// Tronçon de la course entre les arrêts k et next (plusieurs tronçons si des arrêts supprimés sont traversés) :
// tracé, feux et bouchons, au format de motion.js. Recalculé à chaque nouvelle lecture de la course.
const meters = (a, b) => Math.hypot((b[0] - a[0]) * 70_800, (b[1] - a[1]) * 111_320); // [lng, lat]
function spanOf(k, next) {
  const trip = sim.trip;
  trip.spans ??= new Map();
  const id = `${k}|${next}`;
  if (trip.spans.has(id)) return trip.spans.get(id);
  const { coords, stopAt, stops } = trip;
  const signals = [];
  const traffic = [];
  let off = 0;
  for (let j = k; j < next; j++) {
    const key = `${stops[j].stopId}|${stops[j + 1].stopId}`;
    for (const [m, kind] of trip.signals?.[key] ?? []) signals.push([off + m, kind]);
    for (const [a, b, perM] of trip.traffic?.[key] ?? []) traffic.push([off + a, off + b, perM]);
    for (let i = stopAt[j] + 1; i <= stopAt[j + 1]; i++) off += meters(coords[i - 1], coords[i]);
  }
  const span = {
    key: `${trip.id}|${id}`,
    pts: coords.slice(stopAt[k], stopAt[next] + 1).map(([lng, lat]) => [lat, lng]),
    signals, traffic, version: trip.trafficAt,
  };
  trip.spans.set(id, span);
  return span;
}

// Où le bus doit être à l'instant t, d'après les horaires de la course.
// Ilévia donne une seule heure par arrêt : on réserve un court arrêt en station au début de chaque inter-arrêt,
// puis le bus démarre, roule et freine pour arriver pile à l'heure à l'arrêt suivant. Comme sur la carte
// (motion.js), il ralentit aux feux, aux stops, dans les virages et les bouchons. Le métro garde un profil simple.
function liveTarget(t) {
  const { stops } = sim.trip;
  const sd = sim.path.stopDist;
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
  const M = T - w;                             // temps de roulage
  const u = tau - w;
  if (!sim.path.metro) {
    const span = spanOf(k, next);
    const at = (x) => roadFraction(span, Math.min(1, Math.max(0, x / M)), M) * D;
    const a = Math.max(0, u - 0.5), b = Math.min(M, u + 0.5);
    return { s: sd[k] + at(u), v: b > a ? (at(b) - at(a)) / (b - a) : 0, k, next, wait: 0 };
  }
  const ta = Math.min(8, M / 3);               // durée d'accélération (et de freinage)
  const vmax = D / (M - ta);
  let s, v;
  if (u < ta) { s = 0.5 * (vmax / ta) * u * u; v = (vmax / ta) * u; }
  else if (u < M - ta) { s = 0.5 * vmax * ta + vmax * (u - ta); v = vmax; }
  else { const r = M - u; s = D - 0.5 * (vmax / ta) * r * r; v = (vmax / ta) * r; }
  return { s: sd[k] + s, v, k, next, wait: 0 };
}

// Le bus affiché rattrape en douceur sa position calculée (les retards changent toutes les 15 s),
// sans jamais reculer : s'il a pris de l'avance, il attend.
function liveStep(dt) {
  const tgt = liveTarget(serverNow());
  sim.live = tgt;
  const diff = tgt.s - sim.s;
  if (Math.abs(diff) > 400) { sim.s = tgt.s; sim.v = tgt.v; return; }
  // Vitesse plafonnée à une valeur réaliste : certains horaires officiels laissent trop peu de temps entre
  // deux arrêts (le bus « foncerait » à plus de 100 km/h) ; il rattrape alors son retard aux arrêts suivants.
  const cap = sim.path.metro ? 80 / 3.6 : 70 / 3.6;
  const move = Math.min(cap * dt, Math.max(0, tgt.v * dt + diff * Math.min(1, dt * 0.8)));
  sim.s += move;
  sim.v += (Math.min(tgt.v, cap) - sim.v) * Math.min(1, dt * 3); // vitesse du bus d'après ses horaires (plafonnée)
}

function liveHud() {
  const { stops } = sim.trip;
  const { k, wait, ended, next: nx = k + 1 } = sim.live ?? liveTarget(serverNow());
  const now = serverNow();
  const nextLabel = document.getElementById('nextLabel');
  const nextStop = document.getElementById('nextStop');
  const nextDist = document.getElementById('nextDist');
  if (ended) {
    nextLabel.textContent = 'Terminus';
    nextStop.textContent = stops.at(-1).name;
    nextDist.textContent = 'course terminée, bus suivant dans un instant';
    // 15 s après le terminus, on passe à un autre bus de la ligne
    if (!sim.endTimer) {
      const endedId = sim.trip.id;
      sim.endTimer = setTimeout(() => {
        sim.endTimer = null;
        if (sim.trip?.id === endedId) { sim.trip = null; loadVehicles(true); }
      }, 15000);
    }
  } else if (wait > 0) {
    nextLabel.textContent = 'À l\'arrêt';
    nextStop.textContent = stops[k].name;
    nextDist.textContent = `départ dans ${Math.ceil(wait)} s`;
  } else {
    const next = stops[nx];
    const d = sim.path.stopDist[nx] - sim.s;
    const eta = Math.max(0, Math.round((next.arr - now) / 1000));
    nextLabel.textContent = 'Prochain arrêt';
    nextStop.textContent = next.name;
    nextDist.textContent = `${d > 950 ? (d / 1000).toFixed(1) + ' km' : Math.round(d / 10) * 10 + ' m'} · ${eta >= 60 ? Math.round(eta / 60) + ' min' : eta + ' s'}`;
  }
  const ref = stops[Math.min(k + 1, stops.length - 1)];
  const delay = document.getElementById('delay');
  delay.textContent = sim.trip.realtime ? fmtDelay(ref.delay) : 'horaire théorique';
  delay.className = !sim.trip.realtime ? 'delay theo' : ref.delay >= 120 ? 'delay late' : 'delay ok';
  document.getElementById('speed').textContent = Math.round(sim.v * 3.6);
}

// Message au centre de l'écran ; `ms` : durée d'affichage (sinon jusqu'au prochain message)
// ---------- Tableau de bord ----------
let dashboard = null;

// État courant pour le tableau de bord, dans les deux modes
function dashboardInfo() {
  const path = sim.path;
  const n = path.stops.length;
  let atStop, next, stops;
  if (sim.mode === 'live') {
    const { k, wait, ended, next: nx = k + 1 } = sim.live ?? liveTarget(serverNow());
    atStop = wait > 0 || !!ended;
    next = Math.min(n - 1, atStop ? k : nx);
    stops = sim.trip.stops;
  } else {
    atStop = sim.dwell > 0 && sim.nextStop > 0;
    next = Math.min(n - 1, atStop ? sim.nextStop - 1 : sim.nextStop);
    stops = path.stops;
  }
  return {
    mode: sim.mode, routeId: sim.routeId, followedId: sim.trip?.id ?? null, color: sim.color,
    stops, next, atStop, distToNext: path.stopDist[next] - sim.s,
    pos: lanePoint(path, sim.s).p, bearing: sim.smoothBearing ?? 0,
    coords: path.coords, stopPoints: path.stops.map((st) => [st.lng, st.lat]),
  };
}

// Clic sur un bus de la mini-carte : on le suit (en changeant de ligne si besoin)
async function onPickVehicle(id, routeId) {
  if (routeId && routeId !== sim.routeId) {
    document.getElementById('lineSelect').value = routeId;
    sim.routeId = routeId;
  }
  if (sim.mode !== 'live') {
    sim.mode = 'live';
    document.body.dataset.mode = 'live';
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === 'live')));
    showMessage('');
  }
  await followTrip(id);
  await loadVehicles(false);
}

function showMessage(text, ms) {
  const el = document.getElementById('message');
  el.textContent = text;
  el.hidden = !text;
  clearTimeout(showMessage.timer);
  if (text && ms) showMessage.timer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------- Simulation ----------
function step(dt) {
  const path = sim.path;
  if (sim.dwell > 0) {
    sim.dwell -= dt;
    sim.v = 0;
    return;
  }
  // Fin de ligne : on repart dans l'autre sens
  if (sim.s >= path.length - 0.5) {
    loadLine(sim.route.line.id, sim.dir + 1);
    return;
  }
  const stopS = path.stopDist[sim.nextStop] ?? path.length;
  const toStop = stopS - sim.s;

  // Vitesse visée : croisière, réduite si un virage serré arrive
  const here = pointAt(path, sim.s).bearing;
  const ahead = pointAt(path, sim.s + 25).bearing;
  const turn = Math.abs(angleDiff(here, ahead));
  const cruise = path.metro ? METRO_CRUISE : CRUISE;
  let target = turn > 50 ? TURN_SPEED * (path.metro ? 1.6 : 1) : turn > 25 ? (cruise + TURN_SPEED) / 2 : cruise;
  // Freinage pour s'arrêter pile à l'arrêt
  target = Math.min(target, Math.sqrt(Math.max(0, 2 * BRAKE * (toStop - 1))));

  sim.v = sim.v < target ? Math.min(target, sim.v + ACCEL * dt) : Math.max(target, sim.v - BRAKE * 1.5 * dt);
  sim.s += Math.max(sim.v, toStop > 1 ? 0.6 : 0) * dt;

  if (toStop <= 1.2) {
    sim.s = stopS;
    sim.v = 0;
    sim.dwell = sim.nextStop === path.stops.length - 1 ? 4 : path.metro ? METRO_DWELL : DWELL;
    sim.nextStop++;
  }
}

// ---------- Caméra ----------
function placeCamera() {
  const path = sim.path;
  const view = VIEWS[sim.view];
  const track = altAt(path, sim.s);

  // Métro sous terre : vue dans le tunnel (sauf la vue drone, qui reste au-dessus de la ville)
  const underground = path.metro && path.alt && tunnel.isUnder(track) && sim.view !== 'drone';
  setUnderground(underground);
  if (underground || sim.render === 'photo') vehicleLayer.setOwn(null);
  if (underground) {
    if (sim.render === 'photo') photo.setOwn(null);
    tunnel.setTrains(tunnelTrains());
    tunnel.render(sim.s, TUNNEL_VIEWS[sim.view], sim.view === 'driver' ? sim.orbit : null);
    return;
  }
  if (sim.render === 'photo' && photo.isReady()) return placePhotoCamera(track);

  const bus = lanePoint(path, sim.s);
  const look = lanePoint(path, sim.s + view.ahead);

  // Cap lissé : la caméra tourne en douceur au lieu de suivre chaque angle du tracé
  const wanted = bearingOf(bus.p, look.p);
  sim.smoothBearing = sim.smoothBearing == null ? wanted : sim.smoothBearing + angleDiff(sim.smoothBearing, wanted) * 0.08;
  const r = (sim.smoothBearing * Math.PI) / 180;
  // Caméra orientable dans toutes les vues (glisser) : Conducteur = tourner la tête depuis le siège ;
  // Derrière et Drone = tourner autour du véhicule, monter ou descendre, s'approcher (molette)
  const chase = sim.view === 'chase';
  const driver = sim.view === 'driver';
  const o = sim.orbit;
  const dir = r + o.yaw * DEG_RAD;
  const back = (path.metro && chase ? 48 : view.back) * (driver ? 1 : o.zoom);
  // En vue conducteur, l'œil reste au siège (dans le sens de la marche) ; seul le regard tourne
  const eye = driver ? offset(bus.p, -Math.sin(r) * back, -Math.cos(r) * back) : offset(bus.p, -Math.sin(dir) * back, -Math.cos(dir) * back);

  // Hauteur au-dessus du sol : celle de la vue, plus celle de la voie pour le métro sur viaduc.
  // MapLibre ne tient compte que de l'écart de hauteur entre l'œil et le point visé : on vise donc un point
  // au sol, assez loin devant en vue conducteur pour garder un regard presque horizontal (~1,5° vers le bas).
  const deck = Math.max(0, track);
  const baseAlt = path.metro && sim.view === 'driver' ? 2.3 : path.metro && chase ? 13 : view.alt;
  const eyeAlt = (driver ? baseAlt : Math.max(1.8, baseAlt * o.zoom * (1 + o.lift))) + deck;
  // Conducteur : regard ~1,5° sous l'horizon (plus sur un écran en hauteur), plus bas si on glisse vers le haut (jusqu'à ~45°)
  const lookDown = Math.min(45, Math.max(0.8, 1.5 + portraitPitch() + o.lift * 20)) * DEG_RAD;
  const ahead = driver ? eyeAlt / Math.tan(lookDown) : chase ? 8 : view.ahead;
  const target = offset(bus.p, Math.sin(dir) * ahead, Math.cos(dir) * ahead);
  const cam = map.calculateCameraOptionsFromTo(
    new maplibregl.LngLat(eye[0], eye[1]), eyeAlt,
    new maplibregl.LngLat(target[0], target[1]), sim.view === 'driver' ? 0 : view.targetAlt,
  );
  map.jumpTo(cam);

  // Le bus n'est dessiné que quand on le voit de l'extérieur. Chaque envoi à MapLibre est recalculé
  // dans un worker : on ne renvoie la boîte que si elle a bougé d'au moins 10 cm.
  vehicleLayer.setOwn(sim.view !== 'driver' && !path.metro ? { p: bus.p, bearing: bus.bearing, color: sim.color } : null);
  if (sim.view === 'driver' || !path.metro) {
    if (sim.busShown) { map.getSource('bus').setData(emptyFC()); sim.busShown = null; }
  } else if (!sim.busShown || dist(sim.busShown, bus.p) > 0.1) {
    sim.busShown = bus.p;
    const base = deck + (path.metro ? 0.4 : 0.3);
    map.getSource('bus').setData({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature', properties: { color: sim.color, base, height: base + (path.metro ? 3.0 : 2.9) },
        geometry: { type: 'Polygon', coordinates: busPolygon(bus.p, bus.bearing, path.metro ? 26 : 12) },
      }],
    });
  }
}

// ---------- Rendu photoréaliste (3D Google) ----------
const photo = createPhotoView(document.getElementById('photo'), window.GOOGLE_TILES_KEY);
if (location.hostname === 'localhost') Object.assign(window, { photo3dDebug: photo, sim3dDebug: sim, groundAtDebug: (s) => groundAt(sim.path, s), lanePointDebug: (s) => lanePoint(sim.path, s) });
const PHOTO_VIEWS = {
  driver: { aim: 45, aimAlt: 2.4, range: 45, tilt: 88 }, // œil ~4 m : la photo 3D se déforme moins qu'au ras du sol
  chase: { aim: 6, aimAlt: 2.0, range: 46, tilt: 63 }, // ~20 m de haut : au-dessus des arbres (informes de près)
  drone: { aim: 30, aimAlt: 0, range: 320, tilt: 55 },
};

function placePhotoCamera(track) {
  const path = sim.path;
  const view = PHOTO_VIEWS[sim.view];
  const bus = lanePoint(path, sim.s);
  const look = lanePoint(path, sim.s + 30);
  const wanted = bearingOf(bus.p, look.p);
  sim.smoothBearing = sim.smoothBearing == null ? wanted : sim.smoothBearing + angleDiff(sim.smoothBearing, wanted) * 0.08;
  const ground = groundAt(path, sim.s);
  sim.smoothGround = sim.smoothGround == null || Math.abs(sim.smoothGround - ground) > 20 ? ground : sim.smoothGround + (ground - sim.smoothGround) * 0.05;
  const deck = Math.max(0, track);
  const chase = sim.view === 'chase';
  const o = sim.orbit;
  const heading = sim.smoothBearing + o.yaw;
  const r = heading * DEG_RAD;
  const driverView = sim.view === 'driver';
  const tilt = driverView
    ? Math.min(90, Math.max(40, view.tilt - portraitPitch() - o.lift * 30))
    : Math.min(85, Math.max(25, view.tilt - o.lift * 25));
  // Conducteur : l'œil reste au siège quand le regard s'incline (écran en hauteur, glisser vers le haut) ;
  // les autres vues tournent autour du point visé
  const cam = driverView ? driverCamera(view, tilt) : { aim: view.aim, aimAlt: view.aimAlt, range: (path.metro && chase ? 50 : view.range) * o.zoom };
  const aim = offset(bus.p, Math.sin(r) * cam.aim, Math.cos(r) * cam.aim);
  if (window.__freezePhotoCam) return; // débogage en local : caméra pilotée à la main depuis la console
  photo.setCamera(aim, sim.smoothGround + deck + cam.aimAlt, cam.range, tilt, heading);
  photo.setOwn(sim.view === 'driver' ? null : {
    p: bus.p, bearing: bus.bearing, color: sim.color, kind: path.metro ? 'metro' : 'bus',
    length: path.metro ? 26 : 12, width: path.metro ? 2.1 : 2.55, base: deck + (path.metro ? 0.4 : 0),
  });
}
const DEG_RAD = Math.PI / 180;

// La 3D Google place la caméra autour d'un point visé (distance, inclinaison). Vue conducteur : on garde l'œil
// là où le prévoit la vue (au siège, ~4 m) et on recalcule point visé et distance pour l'inclinaison voulue.
function driverCamera(view, tilt) {
  const t0 = view.tilt * DEG_RAD;
  const eyeAhead = view.aim - view.range * Math.sin(t0); // position de l'œil, devant le bus (m)
  const eyeUp = view.aimAlt + view.range * Math.cos(t0); // hauteur de l'œil au-dessus du sol (m)
  const t = tilt * DEG_RAD;
  const range = Math.min(view.range, (eyeUp - 0.5) / Math.max(1e-3, Math.cos(t))); // point visé à 0,5 m du sol au plus bas
  return { aim: eyeAhead + range * Math.sin(t), aimAlt: eyeUp - range * Math.cos(t), range };
}

// Écran en hauteur (téléphone en portrait) : en regardant droit devant, l'horizon tombe au milieu de l'image
// et toute la moitié haute n'est que du ciel. La vue conducteur regarde un peu plus la route (jusqu'à 10°).
function portraitPitch() {
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  return Math.min(10, Math.max(0, (1 - aspect) * 18));
}

// Autres véhicules dans la 3D Google (les rames en tunnel ne sont pas visibles en surface)
function photoOthers() {
  const excluded = sim.mode === 'live' ? sim.trip?.id : null;
  return currentVehicles()
    .filter((v) => v.id !== excluded && !(v.mode === 'metro' && v.kind === 'tunnel'))
    .slice(0, 40)
    .map((v) => ({
      p: v.p, bearing: v.bearing, color: v.color,
      length: v.mode === 'metro' ? 26 : v.mode === 'tram' ? 30 : 12, width: v.mode === 'metro' ? 2.1 : 2.55,
      base: v.mode === 'metro' && v.kind === 'bridge' ? 8.4 : 0, kind: v.mode,
    }));
}

// Bascule Simplifié / Photo (choix mémorisé ; la 3D Google ne se charge qu'à la première activation)
const RENDER_KEY = 'ilevia-3d-rendu';
// Rendu Photo choisi lors de la dernière visite : la 3D Google (et le modèle du bus) se charge dès maintenant,
// en même temps que les données du réseau, au lieu d'attendre la réponse du serveur (longue à son réveil)
if (localStorage.getItem(RENDER_KEY) === 'photo') photo.init().catch(() => {});
async function setRender(render) {
  document.querySelectorAll('[data-render]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.render === render)));
  if (render === 'photo') {
    try {
      showMessage('Chargement de la 3D photoréaliste…');
      await photo.init();
      showMessage('');
    } catch (e) {
      showMessage(`3D photoréaliste indisponible : ${e.message}`, 8000);
      return setRender('simple');
    }
  } else if (sim.render === 'photo') {
    photo.setOwn(null);
    photo.setOthers([]);
  }
  sim.render = render;
  document.body.classList.toggle('photo', render === 'photo');
  localStorage.setItem(RENDER_KEY, render);
  sim.busShown = null; // le véhicule de la carte simplifiée sera redessiné au retour
}

// ---------- Angle de vue adapté à la forme de l'écran ----------
// Les moteurs 3D fixent l'angle de vue vertical : sur un téléphone en portrait, on ne verrait qu'une tranche
// étroite de la rue. On règle l'angle vertical pour garder ~62° de largeur visible (70° dans le tunnel).
function adaptFov() {
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  const vfov = (hfov, min, max) => Math.min(max, Math.max(min, (2 * Math.atan(Math.tan((hfov / 2) * DEG_RAD) / aspect)) / DEG_RAD));
  map.setVerticalFieldOfView(vfov(62, 36, 80));
  photo.setFov(vfov(62, 35, 80));
  tunnel.setFov(vfov(70, 55, 95));
}
window.addEventListener('resize', adaptFov);
map.once('style.load', adaptFov);

// ---------- Tunnel du métro ----------
const tunnel = createTunnel(document.getElementById('tunnel'));
function setUnderground(on) {
  if (sim.underground === on) return;
  sim.underground = on;
  document.body.classList.toggle('underground', on);
  if (on) tunnel.resize();
}

// Rames visibles dans le tunnel : les autres rames de la ligne ramenées sur notre trajet, et la nôtre en vue arrière
function tunnelTrains() {
  const path = sim.path;
  const list = [];
  if (sim.view === 'chase') list.push({ s: sim.s, lat: 0, reverse: false, color: sim.color });
  const here = pointAt(path, sim.s).p;
  for (const v of currentVehicles()) {
    if (v.routeId !== sim.routeId || v.id === sim.trip?.id || v.kind !== 'tunnel') continue;
    if (dist(here, v.p) > 900) continue;
    // Point du trajet le plus proche (recherche grossière puis fine autour de notre position)
    let best = null;
    for (let d = Math.max(0, sim.s - 1000); d <= Math.min(path.length, sim.s + 1000); d += 5) {
      const q = pointAt(path, d);
      const e = dist(q.p, v.p);
      if (!best || e < best.e) best = { d, e, bearing: q.bearing };
    }
    if (!best || best.e > 25) continue;
    const reverse = Math.abs(angleDiff(best.bearing, v.bearing)) > 90;
    list.push({ s: best.d, lat: reverse ? -3.6 : 0, reverse, color: v.color });
  }
  return list;
}

// ---------- Tableau de bord ----------
function updateHud() {
  const path = sim.path;
  const i = Math.min(sim.nextStop, path.stops.length - 1);
  const atStop = sim.dwell > 0 && sim.nextStop > 0;
  const current = path.stops[sim.nextStop - 1];
  document.getElementById('nextLabel').textContent = atStop && current ? 'À l\'arrêt' : 'Prochain arrêt';
  document.getElementById('nextStop').textContent = atStop && current ? current.name : path.stops[i].name;
  const d = path.stopDist[i] - sim.s;
  document.getElementById('nextDist').textContent = atStop ? `départ dans ${Math.ceil(sim.dwell)} s` : d > 950 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d / 10) * 10} m`;
  document.getElementById('speed').textContent = Math.round(sim.v * 3.6);
  document.getElementById('delay').textContent = 'simulation';
  document.getElementById('delay').className = 'delay theo';
  const progress = document.getElementById('progress');
  if (document.activeElement !== progress) progress.value = Math.round((sim.s / path.length) * 1000);
}

let last = performance.now();
let hudAt = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  drawVehicles(map, sim.mode === 'live' ? sim.trip?.id : null);
  if (sim.render === 'photo' && photo.isReady()) photo.setOthers(photoOthers(), sim.path ? lanePoint(sim.path, sim.s).p : null);
  const excluded = sim.mode === 'live' ? sim.trip?.id : null;
  vehicleLayer.setOthers(sim.render === 'photo' ? [] : currentVehicles()
    .filter((v) => v.mode === 'bus' && v.id !== excluded)
    .map((v) => ({ p: v.p, bearing: v.bearing, color: v.color })));
  if (sim.mode === 'live' && sim.trip && sim.path) {
    liveStep(dt);
    placeCamera();
    if (now - hudAt > 150) { liveHud(); dashboard?.update(dashboardInfo()); hudAt = now; }
  } else if (sim.mode === 'sim' && sim.path && sim.route) {
    if (sim.playing) for (let k = 0; k < sim.speedFactor; k++) step(dt);
    placeCamera();
    if (now - hudAt > 150) { updateHud(); dashboard?.update(dashboardInfo()); hudAt = now; }
  }
  requestAnimationFrame(frame);
}

// ---------- Vue Derrière : tourner autour du véhicule ----------
function setupOrbit() {
  const layer = document.getElementById('orbit');
  const reset = document.getElementById('orbitReset');
  const o = sim.orbit;
  const changed = () => { reset.hidden = !(Math.abs(o.yaw % 360) > 1 || Math.abs(o.lift) > 0.05 || Math.abs(o.zoom - 1) > 0.05); };
  let drag = null;
  // Doigts posés sur l'écran : à deux, on pince pour s'approcher ou s'éloigner (comme la molette)
  const touches = new Map();
  let pinch = null;
  const spread = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  layer.addEventListener('pointerdown', (e) => {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    layer.setPointerCapture(e.pointerId);
    if (touches.size === 2) { pinch = { d: spread(), zoom: o.zoom }; drag = null; return; }
    drag = { x: e.clientX, y: e.clientY };
    layer.classList.add('dragging');
  });
  layer.addEventListener('pointermove', (e) => {
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && touches.size === 2) {
      o.zoom = Math.min(3, Math.max(0.4, pinch.zoom * pinch.d / Math.max(1, spread()))); // écarter : s'approcher
      changed();
      return;
    }
    if (!drag) return;
    o.yaw = (o.yaw + (e.clientX - drag.x) * 0.4) % 360;            // glisser à gauche/droite : tourner
    o.lift = Math.min(1.5, Math.max(-0.6, o.lift - (e.clientY - drag.y) * 0.005)); // haut/bas : monter/descendre
    drag = { x: e.clientX, y: e.clientY };
    changed();
  });
  const end = (e) => {
    touches.delete(e.pointerId);
    pinch = null;
    // Un doigt reste après un pincement : il reprend la rotation depuis sa position (pas de saut)
    const [left] = touches.values();
    drag = left ? { x: left.x, y: left.y } : null;
    if (!drag) layer.classList.remove('dragging');
  };
  layer.addEventListener('pointerup', end);
  layer.addEventListener('pointercancel', end);
  layer.addEventListener('wheel', (e) => {                            // molette : s'approcher / s'éloigner
    e.preventDefault();
    o.zoom = Math.min(3, Math.max(0.4, o.zoom * (e.deltaY > 0 ? 1.1 : 0.9)));
    changed();
  }, { passive: false });
  const back = () => { Object.assign(o, { yaw: 0, lift: 0, zoom: 1 }); changed(); };
  layer.addEventListener('dblclick', back);
  reset.onclick = back;
}

// ---------- Commandes ----------
function setupControls() {
  const pressGroup = (attr, apply) => {
    document.querySelectorAll(`[data-${attr}]`).forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll(`[data-${attr}]`).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      apply(b.dataset[attr]);
    }));
  };
  pressGroup('view', (v) => {
    sim.view = v;
    document.body.dataset.view = v;
    document.getElementById('orbitReset').click(); // nouvelle vue : caméra recentrée
  });
  document.body.dataset.view = sim.view;
  setupOrbit();

  // Téléphone : réglages repliés derrière ⚙ (refermés en touchant la vue)
  const settings = document.getElementById('settingsToggle');
  const setSettings = (open) => {
    document.body.classList.toggle('settings-open', open);
    settings.setAttribute('aria-expanded', String(open));
  };
  settings.onclick = () => setSettings(!document.body.classList.contains('settings-open'));
  document.getElementById('orbit').addEventListener('pointerdown', () => setSettings(false));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  document.getElementById('busSelect').onchange = (e) => e.target.value && followTrip(e.target.value);
  document.body.dataset.mode = sim.mode;
  document.querySelectorAll('[data-render]').forEach((b) => b.addEventListener('click', () => setRender(b.dataset.render)));
  if (localStorage.getItem(RENDER_KEY) === 'photo') setRender('photo');
  // Place occupée en bas par le bandeau de commandes : les panneaux se placent juste au-dessus (elle varie selon
  // l'écran et le mode). On mesure depuis le bas de l'écran, marge comprise : sur iPhone, le bandeau est remonté
  // au-dessus de la barre d'accueil, et sa seule hauteur laissait « Recentrer » et les arrêts passer dessous.
  // Les 12 px retirés sont la marge du bandeau sur ordinateur, déjà comptée dans les positions des panneaux.
  const controls = document.getElementById('controls');
  const measureControls = () => {
    const h = Math.round(window.innerHeight - controls.getBoundingClientRect().top - 12);
    document.documentElement.style.setProperty('--controls-h', `${Math.max(controls.offsetHeight, h)}px`);
  };
  new ResizeObserver(measureControls).observe(controls);
  window.addEventListener('resize', measureControls);
  const light = document.getElementById('light');
  light.onclick = () => {
    lightMode = (lightMode + 1) % LIGHT_MODES.length;
    light.textContent = LIGHT_MODES[lightMode].label;
    updateLighting();
  };
  pressGroup('speed', (v) => { sim.speedFactor = Number(v); });

  const play = document.getElementById('playPause');
  play.onclick = () => {
    sim.playing = !sim.playing;
    play.textContent = sim.playing ? '⏸ Pause' : '▶ Lecture';
  };
  document.getElementById('swapDir').onclick = () => loadLine(sim.route.line.id, sim.dir + 1);
  document.getElementById('skipStop').onclick = () => {
    const i = Math.min(sim.nextStop, sim.path.stops.length - 1);
    Object.assign(sim, { s: Math.max(sim.s, sim.path.stopDist[i] - 120), v: CRUISE / 2, dwell: 0 });
  };
  document.getElementById('progress').addEventListener('input', (e) => {
    const s = (e.target.value / 1000) * sim.path.length;
    const next = sim.path.stopDist.findIndex((d) => d > s + 1);
    Object.assign(sim, { s, v: 0, dwell: 0, nextStop: next < 0 ? sim.path.stops.length - 1 : next });
  });
}
