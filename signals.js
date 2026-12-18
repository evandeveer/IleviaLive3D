// Feux tricolores, feux piétons et panneaux stop d'OpenStreetMap sur le parcours des bus :
// les endroits où un bus perd du temps entre deux arrêts (voir public/motion.js).
// Une requête Overpass pour toute la métropole, gardée 30 jours dans cache/signals.json.
import fs from 'node:fs';
import path from 'node:path';
import { OVERPASS } from './shapes.js';

const CACHE_FILE = path.join(process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache'), 'signals.json');
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const SIGNAL = 0, CROSSING = 1, STOP_SIGN = 2; // feu de carrefour, feu piéton, stop
// Distance maximale au tracé du bus. Les tracés suivent les rues d'OpenStreetMap : un stop ou un feu piéton qui
// concerne le bus est sur sa rue (à moins de 3 à 4 m) ; un peu plus loin, il est sur une rue adjacente du carrefour.
// Un feu de carrefour peut être placé au centre du carrefour ou sur une autre branche : toutes les branches en ont.
const MATCH_M = { [SIGNAL]: 14, [CROSSING]: 4, [STOP_SIGN]: 3 };
const MERGE_M = 35;   // plusieurs feux d'un même carrefour (un par voie d'accès) : un seul arrêt possible
const END_M = 15;     // un feu juste à côté d'un arrêt : le bus y est déjà à l'arrêt

const meters = (a, b) => Math.hypot((b[1] - a[1]) * 70_800, (b[0] - a[0]) * 111_320); // [lat, lng]

async function fetchSignals(data) {
  const lats = Object.values(data.stops).map((s) => s.lat);
  const lons = Object.values(data.stops).map((s) => s.lon);
  const bbox = [Math.min(...lats) - 0.01, Math.min(...lons) - 0.01, Math.max(...lats) + 0.01, Math.max(...lons) + 0.01]
    .map((x) => x.toFixed(4)).join(',');
  const query = `[out:json][timeout:120];(node["highway"="traffic_signals"](${bbox});` +
    `node["crossing"="traffic_signals"](${bbox});node["highway"="stop"](${bbox}););out;`;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'ilevia-live-map', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(150_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return json.elements.map((e) => {
        const kind = e.tags?.highway === 'traffic_signals' ? SIGNAL : e.tags?.highway === 'stop' ? STOP_SIGN : CROSSING;
        return [+e.lat.toFixed(6), +e.lon.toFixed(6), kind];
      });
    } catch (e) {
      console.warn(`Feux : Overpass (${new URL(url).host}) indisponible : ${e.message}`);
    }
  }
  return null;
}

// [[lat, lng, type], ...] (vide si OpenStreetMap est injoignable et qu'il n'y a rien en cache)
export async function loadSignals(data) {
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* pas encore en cache */ }
  if (cached && (Date.now() - cached.at < MAX_AGE_MS || process.env.OFFLINE_SHAPES)) return cached.signals;
  if (process.env.OFFLINE_SHAPES) return [];
  const signals = await fetchSignals(data);
  if (!signals) return cached?.signals ?? [];
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ at: Date.now(), signals }));
  return signals;
}

// Pour chaque tronçon routier « arrêtA|arrêtB » : [[distance depuis l'arrêt A (m), type], ...], dans l'ordre du trajet.
// `skip` : tronçons à ignorer (voies du métro).
export function signalsOnSegments(segments, signals, skip = new Set()) {
  // Index par case d'environ 110 × 70 m
  const cell = (lat, lng) => `${Math.floor(lat * 1000)}|${Math.floor(lng * 1000)}`;
  const grid = new Map();
  for (const s of signals) {
    const c = cell(s[0], s[1]);
    if (!grid.has(c)) grid.set(c, []);
    grid.get(c).push(s);
  }
  const near = (p) => {
    const out = [];
    const la = Math.floor(p[0] * 1000), ln = Math.floor(p[1] * 1000);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(...(grid.get(`${la + i}|${ln + j}`) ?? []));
    return out;
  };

  const result = {};
  let count = 0;
  for (const [key, pts] of Object.entries(segments)) {
    if (skip.has(key) || pts.length < 2) continue;
    const found = new Map(); // feu -> { at, d } (passage le plus proche)
    let cum = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const len = meters(a, b);
      for (const s of new Set([...near(a), ...(len > 50 ? near(b) : [])])) {
        // Projection du feu sur le morceau de tracé [a, b], en mètres
        const ax = (b[1] - a[1]) * 70_800, ay = (b[0] - a[0]) * 111_320;
        const px = (s[1] - a[1]) * 70_800, py = (s[0] - a[0]) * 111_320;
        const t = len ? Math.max(0, Math.min(1, (px * ax + py * ay) / (len * len))) : 0;
        const d = Math.hypot(px - t * ax, py - t * ay);
        if (d > MATCH_M[s[2]]) continue;
        const prev = found.get(s);
        if (!prev || d < prev.d) found.set(s, { at: cum + t * len, d, kind: s[2] });
      }
      cum += len;
    }
    const list = [...found.values()].filter((f) => f.at > END_M && f.at < cum - END_M).sort((x, y) => x.at - y.at);
    const merged = [];
    for (const f of list) {
      const last = merged.at(-1);
      if (last && f.at - last.at < MERGE_M) { if (f.kind < last.kind) last.kind = f.kind; continue; } // le feu de carrefour l'emporte
      merged.push({ ...f });
    }
    if (merged.length) {
      result[key] = merged.map((f) => [Math.round(f.at), f.kind]);
      count += merged.length;
    }
  }
  return { bySegment: result, count };
}
