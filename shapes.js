// Tracés routiers des bus.
// Le GTFS d'Ilévia n'a pas de shapes.txt : sans ça, on ne peut que relier les arrêts en ligne droite.
//
// 1. Source principale : les itinéraires des lignes Ilévia cartographiés dans OpenStreetMap
//    (relations route=bus, récupérées via l'API Overpass). C'est le vrai parcours du bus.
// 2. Secours, pour les lignes ou les tronçons absents d'OSM : OSRM, qui calcule l'itinéraire
//    le plus court en voiture entre deux arrêts (peut différer du vrai parcours).
//
// Tout est gardé dans cache/ : les appels aux serveurs publics ne se font qu'une fois.
import fs from 'node:fs';
import path from 'node:path';

const OSRM = process.env.OSRM_URL || 'https://router.project-osrm.org';
export const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const CACHE_DIR = process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache');
const OSRM_CACHE = path.join(CACHE_DIR, 'shapes.json');
const OSM_CACHE = path.join(CACHE_DIR, 'osm-routes.json');
const OSM_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_STOPS_PER_REQUEST = 40;
const SNAP_KM = 0.06; // un arrêt doit être à moins de 60 m de l'itinéraire OSM

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const writeJson = (file, obj) => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
};

// Distance approximative en km (suffisant à l'échelle de Lille)
const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.2, (a[1] - b[1]) * 70.8);
const length = (pts) => pts.reduce((sum, p, i) => (i ? sum + km(pts[i - 1], p) : 0), 0);

// Renvoie { "stopA|stopB": [[lat, lng], ...] } pour chaque couple d'arrêts consécutifs des lignes de bus.
// Les tronçons absents d'OSM et du cache OSRM sont calculés en arrière-plan (sans bloquer le démarrage) ;
// `onUpdate(segments)` est appelé quand ils sont prêts.
export async function buildSegments(data, onUpdate) {
  const busRoutes = Object.values(data.routes).filter((r) => r.mode === 'bus');
  if (!busRoutes.length) return {};

  // Tronçons à tracer, avec la ligne qui les parcourt
  const patterns = new Map();
  for (const t of data.trips.values()) {
    const r = data.routes[t.routeId];
    if (r.mode !== 'bus') continue;
    const ids = t.stops.map((s) => s.stopId);
    patterns.set(ids.join('>'), { ref: r.name, ids });
  }

  const osm = await osmRoutes(busRoutes.map((r) => r.name), data);
  const osrm = readJson(OSRM_CACHE, {});
  // Portion d'itinéraire OSM entre deux arrêts d'une ligne, calculée une seule fois (c'est le plus long du démarrage)
  const cuts = new Map();
  const fromOsm = (ref, idA, idB) => {
    if (!osm[ref]) return null;
    const k = `${ref}|${idA}|${idB}`;
    if (!cuts.has(k)) {
      const a = data.stops[idA];
      const b = data.stops[idB];
      cuts.set(k, cutFromRoutes(osm[ref], [a.lat, a.lon], [b.lat, b.lon]));
    }
    return cuts.get(k);
  };
  const assemble = () => assembleSegments(data, patterns, fromOsm, osrm, busRoutes, osm);
  if (process.env.OFFLINE_SHAPES) return assemble(); // en ligne : pas de calcul OSRM, inutile de chercher les manques

  // Tronçons qui n'ont ni tracé OSM ni tracé OSRM en cache
  const todo = [...patterns.values()].filter(({ ref, ids }) => ids.slice(0, -1).some((id, i) => {
    if (osrm[`${id}|${ids[i + 1]}`]) return false;
    return !fromOsm(ref, id, ids[i + 1]);
  }));
  if (todo.length) {
    console.log(`Calcul en arrière-plan de ${todo.length} parcours avec OSRM (lignes ou tronçons absents d'OpenStreetMap)…`);
    osrmSegments(todo.map((p) => p.ids), data, osrm).then(() => onUpdate?.(assemble()));
  }
  return assemble();
}

function assembleSegments(data, patterns, fromOsm, osrm, busRoutes, osm) {
  const segments = {};
  const stats = { osm: 0, osrm: 0, straight: 0 };
  for (const { ref, ids } of patterns.values()) {
    ids.slice(0, -1).forEach((id, i) => {
      const key = `${id}|${ids[i + 1]}`;
      if (segments[key]) return;
      const cut = fromOsm(ref, id, ids[i + 1]);
      if (cut) { segments[key] = cut; stats.osm++; return; }
      if (osrm[key] && !isDetour(osrm[key], data.stops[id], data.stops[ids[i + 1]])) { segments[key] = osrm[key]; stats.osrm++; return; }
      stats.straight++;
    });
  }

  const missingOsm = busRoutes.map((r) => r.name).filter((n) => !osm[n]);
  console.log(`Tracés des bus : ${stats.osm} tronçons d'après OpenStreetMap, ${stats.osrm} calculés par OSRM, ` +
    `${stats.straight} en ligne droite.` + (missingOsm.length ? ` Lignes absentes d'OSM : ${missingOsm.join(', ')}.` : ''));
  return segments;
}

// ---------- OpenStreetMap ----------

// Itinéraires OSM des lignes demandées : { ref: [polyligne, ...] } (une polyligne par sens / variante)
async function osmRoutes(refs, data) {
  const cached = readJson(OSM_CACHE, null);
  const wanted = [...refs].sort().join(',');
  if (cached && cached.refs === wanted && Date.now() - cached.at < OSM_MAX_AGE_MS) return cached.routes;
  if (process.env.OFFLINE_SHAPES && cached) return cached.routes; // en ligne : on garde les tracés envoyés avec le site

  const lats = Object.values(data.stops).map((s) => s.lat);
  const lons = Object.values(data.stops).map((s) => s.lon);
  const bbox = [Math.min(...lats) - 0.02, Math.min(...lons) - 0.02, Math.max(...lats) + 0.02, Math.max(...lons) + 0.02].map((x) => x.toFixed(4)).join(',');
  const refRe = refs.map((r) => r.replace(/[^A-Za-z0-9]/g, '')).join('|');
  const query = `[out:json][timeout:90];relation["type"="route"]["route"="bus"]["network"~"Ilévia|Ilevia",i]["ref"~"^(${refRe})$"](${bbox});out geom;`;

  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'ilevia-live-map', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const routes = {};
      for (const rel of json.elements ?? []) {
        const line = chainWays(rel);
        if (line.length > 1) (routes[rel.tags.ref] ??= []).push(line);
      }
      writeJson(OSM_CACHE, { refs: wanted, at: Date.now(), routes });
      return routes;
    } catch (e) {
      console.warn(`Overpass (${new URL(url).host}) indisponible : ${e.message}`);
    }
  }
  console.warn('Itinéraires OpenStreetMap indisponibles : tracés calculés par OSRM uniquement.');
  return cached?.routes ?? {};
}

// Met bout à bout les rues (ways) d'une relation, dans l'ordre et le bon sens
function chainWays(rel) {
  const ways = rel.members
    .filter((m) => m.type === 'way' && !m.role && m.geometry)
    .map((m) => m.geometry.map((p) => [+p.lat.toFixed(6), +p.lon.toFixed(6)]));
  const line = [];
  ways.forEach((w, i) => {
    if (!line.length) {
      const next = ways[i + 1];
      if (next && Math.min(km(w[0], next[0]), km(w[0], next.at(-1))) < Math.min(km(w.at(-1), next[0]), km(w.at(-1), next.at(-1)))) w = [...w].reverse();
      line.push(...w);
      return;
    }
    const end = line.at(-1);
    if (km(w.at(-1), end) < km(w[0], end)) w = [...w].reverse();
    line.push(...(km(w[0], end) < 0.001 ? w.slice(1) : w));
  });
  return line;
}

// Positions possibles d'un point sur une polyligne : un candidat par passage à moins de SNAP_KM
// (une ligne peut repasser au même endroit, par exemple dans une boucle de terminus)
function snap(p, line, cum) {
  const found = [];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const ax = (b[1] - a[1]) * 70.8, ay = (b[0] - a[0]) * 111.2;
    const px = (p[1] - a[1]) * 70.8, py = (p[0] - a[0]) * 111.2;
    const L = ax * ax + ay * ay;
    const t = L ? Math.max(0, Math.min(1, (px * ax + py * ay) / L)) : 0;
    const d = Math.hypot(px - t * ax, py - t * ay);
    if (d > SNAP_KM) continue;
    const pos = cum[i - 1] + t * (cum[i] - cum[i - 1]);
    const last = found.at(-1);
    if (last && i - last.i <= 2) { if (d < last.d) Object.assign(last, { i, t, d, pos }); }
    else found.push({ i, t, d, pos });
  }
  return found;
}

// Extrait d'un des itinéraires OSM la portion entre deux arrêts (dans le sens de circulation).
// Chaque arrêt est pris au point de l'itinéraire le plus proche de lui : en privilégiant le trajet le plus court,
// on coupait les virages près des carrefours (tronçon arrêté avant l'arrêt, le suivant reparti après, parfois sur
// une autre rue), et le tracé dessiné reliait les deux en ligne droite à travers les maisons.
// La longueur ne départage que les passages équivalents (boucle de terminus qui repasse devant l'arrêt).
const OFFSET_WEIGHT = 10; // 1 m d'écart à l'arrêt « coûte » 10 m de trajet
const cumOf = new WeakMap(); // polyligne -> distance cumulée à chaque point (calculée une fois par polyligne)
function cumulative(line) {
  let cum = cumOf.get(line);
  if (!cum) {
    cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + km(line[i - 1], line[i]));
    cumOf.set(line, cum);
  }
  return cum;
}
function cutFromRoutes(lines, a, b) {
  const direct = km(a, b);
  let best = null;
  for (const line of lines) {
    const cum = cumulative(line);
    for (const sa of snap(a, line, cum)) {
      for (const sb of snap(b, line, cum)) {
        const len = sb.pos - sa.pos;
        if (len <= 0 || len > 3 * direct + 0.8) continue;
        const cost = len + OFFSET_WEIGHT * (sa.d + sb.d);
        if (!best || cost < best.cost) best = { cost, line, sa, sb };
      }
    }
  }
  if (!best) return null;
  const { line, sa, sb } = best;
  const at = (s) => {
    const p = line[s.i - 1];
    const q = line[s.i];
    return [+(p[0] + (q[0] - p[0]) * s.t).toFixed(6), +(p[1] + (q[1] - p[1]) * s.t).toFixed(6)];
  };
  return [at(sa), ...line.slice(sa.i, sb.i), at(sb)];
}

// ---------- OSRM (secours) ----------

async function osrmSegments(patterns, data, cache) {
  let fetched = 0;
  for (const ids of patterns) {
    if (ids.slice(0, -1).every((id, i) => cache[`${id}|${ids[i + 1]}`])) continue;
    // Découpe les longs parcours en morceaux qui se chevauchent d'un arrêt
    for (let start = 0; start < ids.length - 1; start += MAX_STOPS_PER_REQUEST - 1) {
      const chunk = ids.slice(start, start + MAX_STOPS_PER_REQUEST);
      try {
        const legs = await osrmRoute(chunk.map((id) => data.stops[id]));
        legs.forEach((coords, i) => { cache[`${chunk[i]}|${chunk[i + 1]}`] = coords; });
        fetched++;
        if (fetched % 20 === 0) writeJson(OSRM_CACHE, cache); // sauvegarde régulière
      } catch (e) {
        console.warn(`Itinéraire OSRM non calculé (${e.message}).`);
      }
      await new Promise((r) => setTimeout(r, 300)); // reste poli avec le serveur public
    }
  }
  if (fetched) writeJson(OSRM_CACHE, cache);
  return cache;
}

// Un arrêt placé du mauvais côté de la rue peut faire calculer à OSRM un demi-tour de plusieurs kilomètres.
// Dans ce cas on préfère la ligne droite.
function isDetour(pts, a, b) {
  const direct = km([a.lat, a.lon], [b.lat, b.lon]);
  const len = length(pts);
  return len > 4 * direct && len - direct > 1;
}

// Un appel OSRM pour une suite d'arrêts : renvoie la géométrie de chaque tronçon (arrêt i -> arrêt i+1).
async function osrmRoute(stops) {
  const coords = stops.map((s) => `${s.lon.toFixed(6)},${s.lat.toFixed(6)}`).join(';');
  const url = `${OSRM}/route/v1/driving/${coords}?overview=false&steps=true&geometries=geojson`;
  const res = await fetch(url, { headers: { 'User-Agent': 'ilevia-live-map' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 'Ok') throw new Error(json.code);
  return json.routes[0].legs.map((leg) => {
    const pts = [];
    for (const step of leg.steps) {
      for (const [lng, lat] of step.geometry.coordinates) {
        const last = pts.at(-1);
        if (!last || last[0] !== lat || last[1] !== lng) pts.push([+lat.toFixed(6), +lng.toFixed(6)]);
      }
    }
    return pts;
  });
}
