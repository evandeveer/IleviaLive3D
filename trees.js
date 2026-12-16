// Arbres OpenStreetMap (natural=tree) le long des lignes de bus, pour la vue 3D.
// Une requête Overpass par ligne (bande de 45 m autour de ses tracés), gardée 30 jours dans cache/trees/.
import fs from 'node:fs';
import path from 'node:path';
import { OVERPASS } from './shapes.js';
import { roadPath } from './gtfs.js';

const CACHE_DIR = path.join(process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache'), 'trees');
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const RADIUS_M = 45;
const STEP_M = 40; // un point du tracé tous les 40 m suffit pour la bande de recherche

const pending = new Map(); // routeId -> requête en cours (plusieurs visiteurs, une seule requête)

const meters = (a, b) => Math.hypot((b[0] - a[0]) * 70_800, (b[1] - a[1]) * 111_320);

// Tracé échantillonné tous les STEP_M mètres : [[lng, lat], ...]
function sample(coords) {
  const out = [coords[0]];
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    acc += meters(coords[i - 1], coords[i]);
    if (acc >= STEP_M) { out.push(coords[i]); acc = 0; }
  }
  out.push(coords.at(-1));
  return out;
}

async function fetchTrees(data, line) {
  const polylines = line.stopPaths.map((ids) => sample(roadPath(data, ids).coords));
  const parts = polylines.map((pl) => `node["natural"="tree"](around:${RADIUS_M},${pl.map(([lng, lat]) => `${lat.toFixed(5)},${lng.toFixed(5)}`).join(',')});`);
  const query = `[out:json][timeout:60];(${parts.join('')});out;`;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'ilevia-live-map', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      // [lng, lat, hauteur (m) si connue]
      return json.elements.map((e) => [+e.lon.toFixed(6), +e.lat.toFixed(6), Number.parseFloat(e.tags?.height) || 0]);
    } catch (e) {
      console.warn(`Arbres : Overpass (${new URL(url).host}) indisponible : ${e.message}`);
    }
  }
  return null;
}

export async function treesFor(data, routeId) {
  const line = data.lines.find((l) => l.id === routeId);
  if (!line) return null;
  const file = path.join(CACHE_DIR, `${routeId.replace(/[^\w-]/g, '_')}.json`);
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* pas encore en cache */ }
  if (cached && (Date.now() - cached.at < MAX_AGE_MS || process.env.OFFLINE_SHAPES)) return cached.trees;
  if (process.env.OFFLINE_SHAPES) return [];

  if (!pending.has(routeId)) {
    pending.set(routeId, fetchTrees(data, line).then((trees) => {
      if (trees) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ at: Date.now(), trees }));
        console.log(`Arbres de la ligne ${line.name} : ${trees.length}`);
      }
      return trees ?? cached?.trees ?? [];
    }).finally(() => pending.delete(routeId)));
  }
  return pending.get(routeId);
}
