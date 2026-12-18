// Altitude du sol (mètres au-dessus du niveau de la mer) via le service gratuit d'altimétrie de l'IGN.
// Sert à placer la caméra de la 3D Google, qui compte les hauteurs depuis le niveau de la mer.
// Gardé dans cache/elevation.json (le relief ne change pas).
import fs from 'node:fs';
import path from 'node:path';

const CACHE_FILE = path.join(process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache'), 'elevation.json');
const URL_IGN = 'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
const BATCH = 150;
const PARALLEL = 4; // requêtes simultanées (une à une, un tracé de bus inconnu prenait 2 à 3 s)

let cache = null;
const keyOf = ([lng, lat]) => `${lng.toFixed(4)},${lat.toFixed(4)}`; // ~10 m : largement assez pour le relief de Lille

function load() {
  if (cache) return cache;
  try { cache = new Map(Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')))); } catch { cache = new Map(); }
  return cache;
}

// Altitudes des points [lng, lat] (null si le service ne répond pas pour un point)
export async function elevationsFor(coords) {
  const c = load();
  const missing = [...new Set(coords.map(keyOf).filter((k) => !c.has(k)))];
  const batches = [];
  for (let i = 0; i < missing.length; i += BATCH) batches.push(missing.slice(i, i + BATCH));
  let failed = false;
  const worker = async () => {
    while (batches.length && !failed) {
      const part = batches.shift().map((k) => k.split(',').map(Number));
      const url = `${URL_IGN}?lon=${part.map((p) => p[0]).join('|')}&lat=${part.map((p) => p[1]).join('|')}&resource=ign_rge_alti_wld&zonly=true`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { elevations } = await res.json();
        part.forEach((p, j) => { const z = elevations[j]; if (z > -100) c.set(keyOf(p), Math.round(z * 10) / 10); });
      } catch (e) {
        if (!failed) console.warn('Altimétrie IGN indisponible :', e.message);
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, worker));
  if (missing.length) {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(c)));
  }
  return coords.map((p) => c.get(keyOf(p)) ?? null);
}
