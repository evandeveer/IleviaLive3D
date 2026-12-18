// Logique du serveur, partagée entre le lancement local (server.js) et Firebase (index.js).
// Tout est chargé à la première requête puis rafraîchi à la demande : ça marche aussi sur un serveur
// qui se met en veille entre deux visites (Cloud Functions), où les minuteries ne tournent pas.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadGtfs, computePositions, departuresAt, applySegments, roadPath, tripDetail, vehiclesNear, CATEGORIES } from './gtfs.js';
import { treesFor } from './trees.js';
import { buildMetroSegments } from './metro.js';
import { elevationsFor } from './elevation.js';
import { buildSegments } from './shapes.js';
import { loadSignals, signalsOnSegments } from './signals.js';
import { refreshTraffic, trafficFor, trafficVersion } from './traffic.js';
import { refreshRealtime, getRealtime } from './realtime.js';

const API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';
// Clé dédiée aux tuiles 3D photoréalistes (Map Tiles API), plafonnée dans son propre projet Google Cloud
const TILES_KEY = process.env.GOOGLE_TILES_KEY || API_KEY;
const MAP_ID = process.env.GOOGLE_MAPS_MAP_ID || 'DEMO_MAP_ID';
// Lignes chargées (noms courts Ilévia séparés par des virgules ; BUS = toutes les lignes de bus)
const LINES = (process.env.LINES || 'M1,M2,BUS').split(',').filter(Boolean);
// Favoris proposés au premier affichage (chaque navigateur peut ensuite changer les siens)
const FAVORITES = (process.env.FAVORITES || 'M1,M2,84,87,L4,L91,P2').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const PUBLIC = path.join(import.meta.dirname, 'public');
// Bibliothèques servies depuis node_modules (pas de CDN, versions figées par package.json) :
// /vendor/maplibre/… (carte 3D) et /vendor/three/… (tunnel du métro)
const VENDOR = {
  maplibre: path.join(import.meta.dirname, 'node_modules', 'maplibre-gl', 'dist'),
  three: path.join(import.meta.dirname, 'node_modules', 'three', 'build'),
  threeaddons: path.join(import.meta.dirname, 'node_modules', 'three', 'examples', 'jsm'),   // chargeurs glTF, Draco…
  tiles: path.join(import.meta.dirname, 'node_modules', '3d-tiles-renderer', 'build'),       // tuiles 3D Google
};
const RELOAD_MS = 6 * 60 * 60 * 1000;  // GTFS statique
// Flux temps réel : Ilévia le met à jour toutes les 10 s environ, mais il a déjà 20 à 30 s quand on le lit.
// On le relit en arrière-plan toutes les 10 s ; une requête n'attend la lecture que si les données ont plus d'une minute.
const REALTIME_MS = 10 * 1000;
const REALTIME_WAIT_MS = 60 * 1000;

if (!API_KEY) console.warn('⚠ GOOGLE_MAPS_API_KEY manquante : crée un fichier .env (voir .env.example).');

async function load() {
  const d = await loadGtfs(LINES);
  const signals = loadSignals(d); // en parallèle des tracés
  // Voies du métro (avec tunnels et viaducs) ajoutées aux tracés routiers des bus
  const metro = await buildMetroSegments(d);
  d.segmentKinds = metro.kinds;
  const metroKeys = new Set(Object.keys(metro.segments));
  // Feux et stops sur chaque tronçon : les bus y perdent du temps (voir public/motion.js)
  const placeSignals = (list) => {
    const { bySegment, count } = signalsOnSegments(d.segments, list, metroKeys);
    d.segmentSignals = bySegment;
    console.log(`Feux et stops sur le parcours des bus : ${count} (sur ${list.length} dans OpenStreetMap).`);
  };
  applySegments(d, { ...await buildSegments(d, (segments) => {
    applySegments(d, { ...segments, ...metro.segments });
    signals.then(placeSignals);
    console.log('Tracés complétés : recharge la page pour les voir.');
  }), ...metro.segments });
  placeSignals(await signals);
  return d;
}

let data = null;
let loading = null;   // chargement en cours (partagé par les requêtes qui arrivent en même temps)
let rtLoading = null;

// Données prêtes et à jour : premier chargement attendu, rechargements suivants en arrière-plan
async function ready() {
  if (!data) {
    loading ??= load().finally(() => { loading = null; });
    data = await loading;
  } else if (!loading && Date.now() - data.loadedAt > RELOAD_MS) {
    loading = load().then((d) => { data = d; }, (e) => console.error('Rechargement GTFS échoué :', e.message))
      .finally(() => { loading = null; });
  }
  const { fetchedAt } = getRealtime();
  const age = fetchedAt ? Date.now() - fetchedAt.getTime() : Infinity;
  if (age > REALTIME_MS) {
    rtLoading ??= refreshRealtime().finally(() => { rtLoading = null; });
    if (age > REALTIME_WAIT_MS) await rtLoading;
  }
  refreshTraffic(data); // bouchons : relus en arrière-plan toutes les 3 minutes au plus
  return data;
}

// Chargement anticipé (au démarrage du serveur local, ou dès le réveil de l'instance)
export const warmUp = () => ready().catch((e) => console.error('Chargement échoué :', e.message));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.map': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// Tracé routier complet d'une ligne, sens par sens : arrêts + polyligne [lng, lat] (ordre GeoJSON)
// + position de chaque arrêt dans la polyligne. Sert à la vue 3D.
function routeOf(data, routeId) {
  const line = data.lines.find((l) => l.id === routeId);
  if (!line) return null;
  const directions = line.stopPaths.map((ids) => {
    const stops = ids.map((id) => ({ id, name: data.stops[id].name, lng: data.stops[id].lon, lat: data.stops[id].lat }));
    return { from: stops[0].name, to: stops.at(-1).name, stops, ...roadPath(data, ids) };
  });
  const { stopPaths, paths, segmentKeys, ...info } = line;
  return { line: info, directions };
}

// Réponses JSON compressées en gzip quand le navigateur l'accepte
function sendJson(req, res, obj) {
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '') && body.length > 1024) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
    return res.end(zlib.gzipSync(body));
  }
  res.writeHead(200, headers);
  res.end(body);
}

// ?routes=ID1,ID2 -> Set des lignes demandées (null si le paramètre est absent)
const routesParam = (url) => (url.searchParams.has('routes') ? new Set(url.searchParams.get('routes').split(',').filter(Boolean)) : null);

// Description des lignes sans leurs tracés (envoyés à la demande par /api/shapes)
const lineInfo = ({ stopPaths, paths, segmentKeys, ...rest }) => ({
  ...rest,
  favorite: FAVORITES.includes(rest.name.toUpperCase()) || FAVORITES.includes(rest.id.toUpperCase()),
});

const round5 = (x) => Math.round(x * 1e5) / 1e5; // environ 1 m

// Arrêts (un par arrêt parent) pour la recherche et la localisation : nom, commune, position, lignes.
// Les quais eux-mêmes ne sont envoyés qu'avec leur ligne (/api/shapes), quand elle est affichée.
function placesOf(data) {
  const byPlace = new Map();
  for (const s of data.stations) {
    let p = byPlace.get(s.place);
    if (!p) byPlace.set(s.place, (p = { place: s.place, name: s.name, city: s.city, lat: round5(s.lat), lng: round5(s.lng), routes: [] }));
    if (!p.routes.includes(s.routeId)) p.routes.push(s.routeId);
  }
  return [...byPlace.values()];
}

async function api(req, res, url) {
  const data = await ready();
  if (url.pathname === '/api/vehicles') {
    const rt = getRealtime();
    const positions = computePositions(data, rt, new Date(), routesParam(url));
    // Bouchons sur les tronçons que ces véhicules vont parcourir
    const keys = new Set();
    for (const v of positions.vehicles) v.timeline.forEach((s, i) => { if (i) keys.add(`${v.timeline[i - 1].stopId}|${s.stopId}`); });
    return sendJson(req, res, {
      ...positions,
      realtimeAt: rt.feedTime ? rt.feedTime * 1000 : null,
      traffic: trafficFor(data, keys),
      trafficAt: trafficVersion() || null,
    });
  }
  if (url.pathname === '/api/network') {
    return sendJson(req, res, { lines: data.lines.map(lineInfo), categories: CATEGORIES, places: placesOf(data) });
  }
  if (url.pathname === '/api/shapes') {
    // Lignes demandées : polylignes à dessiner, tronçons routiers que suivent les bus (avec leurs feux),
    // et quais de chaque ligne
    const wanted = routesParam(url) ?? new Set();
    const lines = data.lines.filter((l) => wanted.has(l.id));
    const segments = {};
    const signals = {};
    for (const l of lines) {
      for (const k of l.segmentKeys ?? []) {
        segments[k] = data.segments[k];
        if (data.segmentSignals?.[k]) signals[k] = data.segmentSignals[k];
      }
    }
    const stations = Object.fromEntries(lines.map((l) => [l.id, []]));
    for (const s of data.stations) stations[s.routeId]?.push([s.stopId, s.place, round5(s.lat), round5(s.lng)]);
    return sendJson(req, res, { paths: Object.fromEntries(lines.map((l) => [l.id, l.paths])), segments, signals, stations });
  }
  if (url.pathname === '/api/trees') {
    const trees = await treesFor(data, url.searchParams.get('route') ?? '');
    if (!trees) { res.writeHead(404); return res.end('Ligne inconnue'); }
    return sendJson(req, res, { trees });
  }
  if (url.pathname === '/api/nearby') {
    const lng = Number(url.searchParams.get('lng'));
    const lat = Number(url.searchParams.get('lat'));
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) { res.writeHead(400); return res.end('lng et lat requis'); }
    return sendJson(req, res, vehiclesNear(data, getRealtime(), lng, lat, Math.min(3000, Number(url.searchParams.get('r')) || 1500)));
  }
  if (url.pathname === '/api/trip') {
    const result = tripDetail(data, getRealtime(), url.searchParams.get('id') ?? '');
    if (!result) { res.writeHead(404); return res.end('Course terminée ou inconnue'); }
    // ?elev=1 : altitude du sol en chaque point du tracé (vue 3D Google)
    if (url.searchParams.get('elev')) result.elev = await elevationsFor(result.coords);
    return sendJson(req, res, result);
  }
  if (url.pathname === '/api/route') {
    const result = routeOf(data, url.searchParams.get('route') ?? '');
    if (!result) { res.writeHead(404); return res.end('Ligne inconnue'); }
    if (url.searchParams.get('elev')) for (const d of result.directions) d.elev = await elevationsFor(d.coords);
    return sendJson(req, res, result);
  }
  if (url.pathname === '/api/departures') {
    const result = departuresAt(data, getRealtime(), url.searchParams.get('stop') ?? '', {
      quai: url.searchParams.get('quai'), place: url.searchParams.get('place'),
    });
    if (!result) { res.writeHead(404); return res.end('Arrêt inconnu'); }
    return sendJson(req, res, result);
  }
  res.writeHead(404);
  res.end('Not found');
}

export async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    try {
      return await api(req, res, url);
    } catch (e) {
      console.error(e);
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Données Ilévia indisponibles, réessaie dans un instant.');
    }
  }

  const [, vendorName] = url.pathname.match(/^\/vendor\/(\w+)\//) ?? [];
  const vendor = !!VENDOR[vendorName];
  const root = vendor ? VENDOR[vendorName] : PUBLIC;
  const file = vendor ? url.pathname.slice(`/vendor/${vendorName}/`.length) : url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(root, file);
  if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); return res.end('Not found');
  }
  if (/\.(wasm|png|jpg|glb)$/.test(full)) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'max-age=86400' });
    return res.end(fs.readFileSync(full));
  }
  let body = fs.readFileSync(full, 'utf8');
  if (!vendor && file.endsWith('.html')) {
    warmUp(); // la page arrive tout de suite, les données se chargent pendant que la carte s'affiche
    body = body.replace('%GOOGLE_MAPS_API_KEY%', encodeURIComponent(API_KEY)).replace('%GOOGLE_MAPS_MAP_ID%', MAP_ID)
      .replace('%GOOGLE_TILES_KEY%', encodeURIComponent(TILES_KEY));
  }
  // Bibliothèques (versions figées) : gardées une semaine par le navigateur et le CDN ; le reste : toujours revérifié
  const cacheControl = vendor ? 'public, max-age=604800, s-maxage=604800' : 'no-cache';
  const headers = { 'Content-Type': MIME[path.extname(full)] || 'text/plain', 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' };
  // Compressé en gzip (MapLibre : 1,1 Mo -> environ 300 Ko), une seule fois pour les bibliothèques qui ne changent pas
  if (/\bgzip\b/.test(req.headers['accept-encoding'] ?? '') && body.length > 1024) {
    let zipped = vendor ? gzipped.get(full) : null;
    if (!zipped) {
      zipped = zlib.gzipSync(body);
      if (vendor) gzipped.set(full, zipped);
    }
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
    return res.end(zipped);
  }
  res.writeHead(200, headers);
  res.end(body);
}

const gzipped = new Map(); // fichier de bibliothèque -> contenu déjà compressé
