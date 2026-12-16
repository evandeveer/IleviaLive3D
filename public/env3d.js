// Environnement 3D simplifié : routes à l'échelle, trottoirs, marquage, arbres, abribus, autres bus,
// ciel et lumière selon la position réelle du soleil sur Lille.

// ---------- Outils géométriques (mètres autour de Lille) ----------
const M_LAT = 111_320;
const mLng = (lat) => 111_320 * Math.cos((lat * Math.PI) / 180);
export const offset = ([lng, lat], dx, dy) => [lng + dx / mLng(lat), lat + dy / M_LAT];
const fc = (features) => ({ type: 'FeatureCollection', features });

// Rectangle orienté (cap en degrés) : `along` mètres dans le sens du cap, `across` sur le côté, décalé de (f, s)
function box(p, bearing, along, across, f = 0, s = 0) {
  const r = (bearing * Math.PI) / 180;
  const fwd = [Math.sin(r), Math.cos(r)];
  const side = [Math.cos(r), -Math.sin(r)];
  const at = (a, b) => offset(p, fwd[0] * (f + a) + side[0] * (s + b), fwd[1] * (f + a) + side[1] * (s + b));
  const a = along / 2, b = across / 2;
  return [[at(a, -b), at(a, b), at(-a, b), at(-a, -b), at(a, -b)]];
}

// Polygone régulier (houppier des arbres)
function ngon(p, radius, n = 8) {
  const ring = [];
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * 2 * Math.PI;
    ring.push(offset(p, Math.cos(t) * radius, Math.sin(t) * radius));
  }
  return [ring];
}

// Petit hachage stable pour varier taille et teinte des arbres
const hash = (x, y) => {
  const h = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return h - Math.floor(h);
};

// ---------- Routes à l'échelle ----------
// Largeur de chaussée (m) selon la classe OpenMapTiles ; trottoirs de 2,5 m de chaque côté en ville
const ROAD_WIDTH = ['match', ['get', 'class'],
  'motorway', 16, 'trunk', 14, 'primary', 12, 'secondary', 10, 'tertiary', 8.5,
  'minor', 6.5, 'busway', 6.5, 'service', 4, 'track', 3, 'raceway', 8, 5];
const SIDEWALK = ['match', ['get', 'class'], ['primary', 'secondary', 'tertiary', 'minor', 'busway', 'trunk'], 5, 0];
const ROAD_CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'busway', 'service', 'track', 'raceway'];

// Largeur en pixels d'un objet de `meters` de large, à l'échelle réelle à tous les zooms (Lille : 49 640 m/px au zoom 0)
const scaled = (meters) => ['interpolate', ['exponential', 2], ['zoom'],
  10, ['*', meters, 2 ** 10 / 49640], 24, ['*', meters, 2 ** 24 / 49640]];

const notTunnel = ['!=', ['get', 'brunnel'], 'tunnel'];
const isLine = ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false];

function addRoads(map, before) {
  // On masque les routes du style (pensées pour une vue de dessus) et les tunnels (invisibles depuis la rue)
  for (const layer of map.getStyle().layers) {
    if (layer['source-layer'] !== 'transportation') continue;
    const rail = /rail/.test(layer.id);
    if (layer.type === 'line' && (!rail || layer.id.startsWith('tunnel'))) map.setLayoutProperty(layer.id, 'visibility', 'none');
  }
  const base = { source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 13 };
  const roads = ['all', isLine, notTunnel, ['match', ['get', 'class'], ROAD_CLASSES, true, false]];
  map.addLayer({
    ...base, id: 'env-sidewalk', type: 'line', filter: roads,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#d6d1c8', 'line-width': scaled(['+', ROAD_WIDTH, SIDEWALK]) },
  }, before);
  map.addLayer({
    ...base, id: 'env-path', type: 'line',
    filter: ['all', isLine, notTunnel, ['==', ['get', 'class'], 'path']],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#e3ddd2', 'line-width': scaled(2) },
  }, before);
  map.addLayer({
    ...base, id: 'env-road', type: 'line', filter: roads,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#8d9197', 'line-width': scaled(ROAD_WIDTH) },
  }, before);
  // Ligne médiane discontinue sur les routes à double sens assez larges
  map.addLayer({
    ...base, id: 'env-centerline', type: 'line', minzoom: 16,
    filter: ['all', isLine, notTunnel, ['!=', ['get', 'oneway'], 1],
      ['match', ['get', 'class'], ['trunk', 'primary', 'secondary', 'tertiary'], true, false]],
    paint: { 'line-color': '#f4f4f2', 'line-width': scaled(0.15), 'line-dasharray': [20, 30] },
  }, before);
}

// ---------- Arbres, abribus, autres bus ----------
function addObjects(map) {
  map.addSource('env-trees', { type: 'geojson', data: fc([]) });
  map.addSource('env-shelters', { type: 'geojson', data: fc([]) });
  map.addSource('env-vehicles', { type: 'geojson', data: fc([]) });
  map.addSource('env-vehicle-labels', { type: 'geojson', data: fc([]) });

  const extrude = (id, source, filter, color, opacity = 1) => map.addLayer({
    id, type: 'fill-extrusion', source, ...(filter ? { filter } : {}), minzoom: 14,
    paint: {
      'fill-extrusion-color': color, 'fill-extrusion-opacity': opacity,
      'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-height': ['get', 'height'],
    },
  });
  extrude('env-tree-trunk', 'env-trees', ['==', ['get', 'part'], 'trunk'], '#7a5c45');
  extrude('env-tree-crown', 'env-trees', ['==', ['get', 'part'], 'crown'], ['get', 'color']);
  extrude('env-shelter-glass', 'env-shelters', ['==', ['get', 'part'], 'glass'], '#a9c3d6', 0.9);
  extrude('env-shelter-frame', 'env-shelters', ['==', ['get', 'part'], 'frame'], ['get', 'color']);
  extrude('env-vehicles', 'env-vehicles', null, ['get', 'color']);
  map.addLayer({
    id: 'env-vehicle-labels', type: 'symbol', source: 'env-vehicle-labels', minzoom: 15,
    layout: {
      'text-field': ['get', 'line'], 'text-font': ['Noto Sans Bold'], 'text-size': 13,
      'text-allow-overlap': true, 'text-offset': [0, -1.6],
    },
    paint: { 'text-color': ['get', 'textColor'], 'text-halo-color': ['get', 'color'], 'text-halo-width': 3 },
  });
}

// Arbres : tronc + houppier (octogone), taille et teinte variées
export async function loadTrees(map, routeId) {
  map.getSource('env-trees').setData(fc([]));
  let trees = [];
  try {
    ({ trees } = await fetch(`/api/trees?route=${encodeURIComponent(routeId)}`).then((r) => r.json()));
  } catch { return 0; }
  const greens = ['#6f9f5b', '#7fae6a', '#5f8f4f', '#8bb873'];
  const features = [];
  for (const [lng, lat, h] of trees) {
    const p = [lng, lat];
    const k = hash(lng, lat);
    const height = h > 3 ? Math.min(h, 25) : 7 + k * 6;
    const crown = 1.8 + k * 1.6 + height * 0.08;
    const trunkTop = Math.max(2.2, height * 0.35);
    features.push(
      { type: 'Feature', properties: { part: 'trunk', base: 0, height: trunkTop + 0.5 }, geometry: { type: 'Polygon', coordinates: box(p, k * 90, 0.4, 0.4) } },
      { type: 'Feature', properties: { part: 'crown', base: trunkTop, height, color: greens[Math.floor(k * 4) % 4] }, geometry: { type: 'Polygon', coordinates: ngon(p, crown) } },
    );
  }
  map.getSource('env-trees').setData(fc(features));
  return trees.length;
}

// Abribus : toit, paroi vitrée au fond, deux poteaux et un totem à la couleur de la ligne.
// `stops` : [{ p: [lng, lat], bearing }] placés sur la voie de droite.
export function showShelters(map, stops, color) {
  const features = [];
  const add = (part, base, height, coords, c) => features.push({ type: 'Feature', properties: { part, base, height, color: c ?? '#5d6670' }, geometry: { type: 'Polygon', coordinates: coords } });
  for (const { p, bearing } of stops) {
    const side = 4.2; // depuis la voie de droite jusqu'au trottoir
    add('frame', 2.45, 2.6, box(p, bearing, 4.2, 1.7, -3, side + 0.6));          // toit
    add('glass', 0.25, 2.45, box(p, bearing, 4.0, 0.08, -3, side + 1.4));        // paroi du fond
    add('glass', 0.25, 2.45, box(p, bearing, 0.08, 1.4, -1, side + 0.7));        // paroi latérale
    add('frame', 0, 2.45, box(p, bearing, 0.12, 0.12, -5, side - 0.1));          // poteaux avant
    add('frame', 0, 2.45, box(p, bearing, 0.12, 0.12, -1, side - 0.1));
    add('frame', 0, 3.2, box(p, bearing, 0.25, 0.25, 0.5, side - 0.3), color);  // totem de la ligne
  }
  map.getSource('env-shelters').setData(fc(features));
}

// ---------- Autres bus en circulation ----------
const others = { list: [], now: 0, until: 0, offset: 0, exclude: null, lastDraw: 0, timer: null, center: null };

async function pollVehicles() {
  if (!others.center) return;
  const [lng, lat] = others.center;
  try {
    const res = await fetch(`/api/nearby?lng=${lng.toFixed(5)}&lat=${lat.toFixed(5)}&r=1500`).then((r) => r.json());
    others.offset = res.now - Date.now();
    Object.assign(others, { list: res.vehicles, now: res.now, until: res.until });
  } catch { /* on garde la dernière liste */ }
}

export function startVehicles(getCenter, excludeId) {
  others.getCenter = getCenter;
  others.exclude = excludeId;
  clearInterval(others.timer);
  others.timer = setInterval(() => { others.center = others.getCenter(); pollVehicles(); }, 4000);
  others.center = getCenter();
  pollVehicles();
}

const lerpAngle = (a, b, k) => a + ((((b - a) % 360) + 540) % 360 - 180) * k;

// Appelé à chaque image ; redessine au plus 15 fois par seconde
export function drawVehicles(map, excludeId) {
  const t = Date.now();
  if (t - others.lastDraw < 66) return;
  others.lastDraw = t;
  const now = t + others.offset;
  const k = others.until > others.now ? Math.min(1.5, Math.max(0, (now - others.now) / (others.until - others.now))) : 0;
  const bodies = [];
  const labels = [];
  others.current = [];
  for (const v of others.list) {
    if (v.id === excludeId) continue;
    const p = [v.from[0] + (v.to[0] - v.from[0]) * k, v.from[1] + (v.to[1] - v.from[1]) * k];
    const bearing = lerpAngle(v.from[2], v.to[2], Math.min(1, k));
    const pos = offset(p, Math.cos((bearing * Math.PI) / 180) * 1.8, -Math.sin((bearing * Math.PI) / 180) * 1.8); // voie de droite
    const metro = v.mode === 'metro';
    const p2 = metro ? p : pos; // le métro roule sur l'axe de sa voie
    others.current.push({ id: v.id, routeId: v.routeId, line: v.line, color: v.color, textColor: v.textColor, headsign: v.headsign, mode: v.mode, kind: v.kind, p: p2, bearing });
    if (metro && v.kind === 'tunnel') continue; // sous terre : visible seulement dans la vue tunnel
    if (v.mode === 'bus') { // les bus sont dessinés avec le modèle 3D (vehicles3d.js) ; on garde leur numéro
      labels.push({ type: 'Feature', properties: { line: v.line, color: v.color, textColor: v.textColor }, geometry: { type: 'Point', coordinates: p2 } });
      continue;
    }
    const base = metro && v.kind === 'bridge' ? 8.4 : 0.3;
    const length = v.mode === 'tram' ? 30 : metro ? 26 : 12;
    bodies.push({ type: 'Feature', properties: { color: v.color, base, height: base + 3 }, geometry: { type: 'Polygon', coordinates: box(p2, bearing, length, metro ? 2.1 : 2.55) } });
    labels.push({ type: 'Feature', properties: { line: v.line, color: v.color, textColor: v.textColor }, geometry: { type: 'Point', coordinates: p2 } });
  }
  map.getSource('env-vehicles').setData(fc(bodies));
  map.getSource('env-vehicle-labels').setData(fc(labels));
}

// ---------- Ciel et lumière selon l'heure ----------
// Hauteur et azimut du soleil (degrés) à Lille, formule simplifiée (précise à ~1°, largement assez ici)
export function sunPosition(date = new Date(), lat = 50.63, lng = 3.06) {
  const rad = Math.PI / 180;
  const day = (date - Date.UTC(date.getUTCFullYear(), 0, 0)) / 86_400_000;
  const decl = -23.44 * Math.cos(rad * (360 / 365) * (day + 10));
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60 + lng / 15;
  const ha = (hours - 12) * 15;
  const el = Math.asin(Math.sin(lat * rad) * Math.sin(decl * rad) + Math.cos(lat * rad) * Math.cos(decl * rad) * Math.cos(ha * rad)) / rad;
  const az = (Math.atan2(Math.sin(ha * rad), Math.cos(ha * rad) * Math.sin(lat * rad) - Math.tan(decl * rad) * Math.cos(lat * rad)) / rad + 180) % 360;
  return { elevation: el, azimuth: az };
}

const mix = (a, b, k) => {
  const pa = a.match(/\w\w/g).map((x) => parseInt(x, 16));
  const pb = b.match(/\w\w/g).map((x) => parseInt(x, 16));
  return '#' + pa.map((x, i) => Math.round(x + (pb[i] - x) * k).toString(16).padStart(2, '0')).join('');
};

// Palette nuit / crépuscule / jour
const PALETTE = {
  sky: ['#0b1730', '#f0a56a', '#8fc1ee'],
  horizon: ['#24304a', '#f6c79a', '#e6edf5'],
  ground: ['#25282e', '#cbbfb2', '#f8f4f0'],
  building: ['#3e424b', '#c9b9a8', '#e4dfd7'],
  buildingHigh: ['#30343c', '#a99a8b', '#bdb7ae'],
  road: ['#33363c', '#7d7c7d', '#8d9197'],
  sidewalk: ['#4a4c52', '#c4b7a8', '#d6d1c8'],
};

function colorsFor(elevation) {
  // jour : soleil > 8° ; crépuscule autour de 0° ; nuit : < -8°
  const day = Math.min(1, Math.max(0, (elevation - 0) / 8));
  const dusk = Math.min(1, Math.max(0, (elevation + 8) / 8));
  const pick = ([night, twilight, dayC]) => (elevation >= 0 ? mix(twilight, dayC, day) : mix(night, twilight, dusk));
  return Object.fromEntries(Object.entries(PALETTE).map(([k, v]) => [k, pick(v)]));
}

let fillOpacity = null; // opacités d'origine des surfaces du style (parcs, eau…)

export function applyLighting(map, date = new Date(), override = null) {
  const sun = sunPosition(date);
  const elevation = override ?? sun.elevation;
  const c = colorsFor(elevation);
  const night = Math.min(1, Math.max(0, (2 - elevation) / 10)); // 0 le jour, 1 la nuit

  try {
    map.setSky({
      'sky-color': c.sky, 'horizon-color': c.horizon, 'fog-color': c.horizon,
      'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.75,
    });
  } catch { /* ciel non pris en charge */ }
  map.setLight({
    anchor: 'map', color: elevation > 0 ? '#fff6e8' : '#9fb3d9',
    intensity: 0.15 + 0.3 * (1 - night),
    position: [1.3, sun.azimuth, Math.max(10, 90 - Math.max(elevation, 5))],
  });
  map.setPaintProperty('background', 'background-color', c.ground);
  for (const layer of map.getStyle().layers) {
    if (layer.type === 'fill-extrusion' && !layer.id.startsWith('env-') && !['bus-body', 'stops-pole'].includes(layer.id)) {
      map.setPaintProperty(layer.id, 'fill-extrusion-color', ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8],
        0, c.building, 60, c.buildingHigh]);
    }
  }
  map.setPaintProperty('env-road', 'line-color', c.road);
  map.setPaintProperty('env-sidewalk', 'line-color', c.sidewalk);

  // La nuit, les surfaces colorées (parcs, eau, quartiers) s'effacent pour laisser voir le sol sombre
  fillOpacity ??= Object.fromEntries(map.getStyle().layers.filter((l) => l.type === 'fill')
    .map((l) => [l.id, map.getPaintProperty(l.id, 'fill-opacity')]));
  for (const [id, orig] of Object.entries(fillOpacity)) {
    if (!map.getLayer(id)) continue; // couche disparue (style rechargé)
    if (orig !== undefined && typeof orig !== 'number') continue; // opacité calculée selon le zoom : on n'y touche pas
    map.setPaintProperty(id, 'fill-opacity', (orig ?? 1) * (1 - 0.75 * night));
  }
  return { elevation, night };
}

// ---------- Mise en place ----------
export function setupEnvironment(map) {
  const firstExtrusion = map.getStyle().layers.find((l) => l.type === 'fill-extrusion')?.id;
  addRoads(map, firstExtrusion);
  addObjects(map);
}

// Autres véhicules à leur position actuelle (pour la mini-carte)
export const currentVehicles = () => others.current ?? [];
