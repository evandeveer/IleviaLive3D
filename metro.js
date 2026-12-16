// Voies du métro (VAL) d'après OpenStreetMap : tracé réel entre les stations, avec pour chaque point
// s'il est en tunnel, sur viaduc ou au sol. Gardé 30 jours dans cache/metro-tracks.json.
import fs from 'node:fs';
import path from 'node:path';
import { OVERPASS } from './shapes.js';

const CACHE_FILE = path.join(process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache'), 'metro-tracks.json');
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const SNAP_M = 120; // une station doit être à moins de 120 m de la voie

const meters = (a, b) => Math.hypot((b[0] - a[0]) * 111_320, (b[1] - a[1]) * 70_800); // points [lat, lon]

const kindOf = (t = {}) => (t.tunnel && t.tunnel !== 'no' ? 'tunnel' : t.bridge && t.bridge !== 'no' ? 'bridge' : 'ground');

// Ways d'une relation mis bout à bout dans l'ordre, retournés si besoin : [{ pts: [[lat, lon]], kinds: [...] }]
function chain(rel, tagsOf) {
  const ways = rel.members.filter((m) => m.type === 'way' && !m.role && m.geometry?.length > 1)
    .map((m) => ({ pts: m.geometry.map((p) => [p.lat, p.lon]), kind: kindOf(tagsOf.get(m.ref)) }));
  if (!ways.length) return null;
  const close = (a, b) => meters(a, b) < 2;
  // Sens du premier way : celui dont la fin touche le way suivant
  if (ways[1] && !close(ways[0].pts.at(-1), ways[1].pts[0]) && !close(ways[0].pts.at(-1), ways[1].pts.at(-1))) ways[0].pts.reverse();
  const pts = [...ways[0].pts];
  const kinds = ways[0].pts.map(() => ways[0].kind);
  for (const w of ways.slice(1)) {
    let p = w.pts;
    if (!close(pts.at(-1), p[0]) && close(pts.at(-1), p.at(-1))) p = [...p].reverse();
    const start = close(pts.at(-1), p[0]) ? 1 : 0;
    for (let i = start; i < p.length; i++) { pts.push(p[i]); kinds.push(w.kind); }
  }
  return { pts, kinds };
}

// Réponse Overpass (relations « out geom » + tags des ways) -> voies du métro
export function tracksFromOverpass(json) {
  const tagsOf = new Map(json.elements.filter((e) => e.type === 'way').map((e) => [e.id, e.tags]));
  return json.elements.filter((e) => e.type === 'relation')
    .map((r) => ({ ref: r.tags.ref, name: r.tags.name, ...chain(r, tagsOf) }))
    .filter((l) => l.pts);
}

async function fetchTracks() {
  const query = '[out:json][timeout:120];rel["type"="route"]["route"="subway"]["network"~"Ilévia|Ilevia",i](50.5,2.9,50.85,3.35);out geom;way(r);out tags;';
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'ilevia-live-map', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(150_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const lines = tracksFromOverpass(await res.json());
      if (lines.length) return lines;
      throw new Error('aucune ligne de métro');
    } catch (e) {
      console.warn(`Métro : Overpass (${new URL(url).host}) indisponible : ${e.message}`);
    }
  }
  return null;
}

async function tracks() {
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* pas encore en cache */ }
  if (cached && (Date.now() - cached.at < MAX_AGE_MS || process.env.OFFLINE_SHAPES)) return cached.lines;
  if (process.env.OFFLINE_SHAPES) return [];
  const lines = await fetchTracks();
  if (!lines) return cached?.lines ?? [];
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ at: Date.now(), lines }));
  return lines;
}

// Point de la voie le plus proche (indice + distance), en cherchant à partir de `from`
function nearest(pts, p, from = 0) {
  let best = -1, bestD = Infinity;
  for (let i = from; i < pts.length; i++) {
    const d = meters(pts[i], p);
    if (d < bestD) { bestD = d; best = i; }
  }
  return { i: best, d: bestD };
}

// Tronçons « stationA|stationB » du métro : { segments: { key: [[lat, lng]] }, kinds: { key: [kind] } }
export async function buildMetroSegments(data) {
  const metroLines = data.lines.filter((l) => l.mode === 'metro');
  if (!metroLines.length) return { segments: {}, kinds: {} };
  const lines = await tracks();
  const segments = {};
  const kinds = {};
  let ok = 0, missed = 0;
  for (const line of metroLines) {
    const ref = line.name.replace(/\D/g, ''); // M1 -> "1"
    const candidates = lines.filter((l) => l.ref === ref);
    // Tous les couples de stations consécutives de toutes les courses de la ligne
    const pairs = new Set();
    for (const t of data.trips.values()) {
      if (t.routeId !== line.id) continue;
      t.stops.forEach((s, i) => { if (i) pairs.add(`${t.stops[i - 1].stopId}|${s.stopId}`); });
    }
    for (const key of pairs) {
      const [a, b] = key.split('|').map((id) => [data.stops[id].lat, data.stops[id].lon]);
      let found = null;
      for (const c of candidates) {
        const na = nearest(c.pts, a);
        if (na.d > SNAP_M) continue;
        const nb = nearest(c.pts, b, na.i + 1);
        if (nb.d > SNAP_M || nb.i <= na.i) continue;
        found = { pts: c.pts.slice(na.i, nb.i + 1), kinds: c.kinds.slice(na.i, nb.i + 1) };
        break;
      }
      if (found) {
        // On reste sur la voie : les coordonnées GTFS d'une station peuvent être à des dizaines de mètres des rails
        segments[key] = found.pts.map(([lat, lon]) => [+lat.toFixed(6), +lon.toFixed(6)]);
        kinds[key] = found.kinds;
        ok++;
      } else missed++;
    }
  }
  console.log(`Voies du métro : ${ok} inter-stations d'après OpenStreetMap${missed ? `, ${missed} en ligne droite` : ''}.`);
  return { segments, kinds };
}
