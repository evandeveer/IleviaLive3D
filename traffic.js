// Trafic en direct (HERE Traffic API v7, « flow ») : vitesse actuelle et vitesse habituelle sur les grands axes
// de la métropole. On ne garde que les portions ralenties, rattachées aux tronçons des bus dans leur sens de
// circulation : un bus y perd du temps (voir public/motion.js).
// Relu au plus toutes les 3 minutes, et seulement quand le site est consulté (quota gratuit HERE).
const KEY = process.env.HERE_API_KEY || '';
const REFRESH_MS = Number(process.env.TRAFFIC_MS) || 180_000;
const SLOW_RATIO = 0.8;  // portion ralentie : moins de 80 % de sa vitesse habituelle
const MIN_CONFIDENCE = 0.5;
const MATCH_M = 12;      // distance maximale entre le tracé du bus et la route HERE
const MATCH_DEG = 40;    // et même sens de circulation
const SAMPLE_M = 10;
const REF_SPEED = 50 / 3.6; // au-delà, la vitesse habituelle ne change rien pour un bus en ville
const MIN_SPEED = 1;        // m/s : à l'arrêt complet, on compte comme une avancée au pas

const meters = (a, b) => Math.hypot((b[1] - a[1]) * 70_800, (b[0] - a[0]) * 111_320); // [lat, lng]
const heading = (a, b) => (Math.atan2((b[1] - a[1]) * 70.8, (b[0] - a[0]) * 111.2) * 180) / Math.PI;
const turn = (h1, h2) => Math.abs((((h2 - h1) % 360) + 540) % 360 - 180);
const cellOf = (lat, lng) => `${Math.floor(lat * 1000)}|${Math.floor(lng * 1000)}`;

let current = { at: 0, edges: [], grid: new Map(), slowKm: 0 };
let pending = null;
const zonesCache = new Map(); // tronçon -> zones, pour la lecture en cours

export const trafficEnabled = !!KEY;
export const trafficVersion = () => current.at;

// Relance une lecture si la précédente a plus de 3 minutes (sans attendre : les bus utilisent la précédente)
export function refreshTraffic(data) {
  if (!KEY || pending || Date.now() - current.at < REFRESH_MS) return;
  pending = fetchFlow(data).catch((e) => console.error('Trafic HERE indisponible :', e.message)).finally(() => { pending = null; });
}

async function fetchFlow(data) {
  const lats = Object.values(data.stops).map((s) => s.lat);
  const lons = Object.values(data.stops).map((s) => s.lon);
  const bbox = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)].map((x, i) => (x + (i < 2 ? -0.01 : 0.01)).toFixed(4)).join(',');
  const url = `https://data.traffic.hereapi.com/v7/flow?in=bbox:${bbox}&locationReferencing=shape&apiKey=${encodeURIComponent(KEY)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();

  // Morceaux de route ralentis : [a, b, cap, secondes perdues par mètre]
  const edges = [];
  let slowKm = 0;
  for (const r of json.results ?? []) {
    const pts = [];
    for (const link of r.location?.shape?.links ?? []) {
      for (const p of link.points) {
        const q = [p.lat, p.lng];
        if (!pts.length || meters(pts.at(-1), q) > 0.5) pts.push(q);
      }
    }
    if (pts.length < 2) continue;
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + meters(pts[i - 1], pts[i]));
    const flow = r.currentFlow ?? {};
    const parts = flow.subSegments?.length ? flow.subSegments : [{ ...flow, length: r.location.length }];
    const declared = parts.reduce((s, x) => s + (x.length || 0), 0) || cum.at(-1);
    let start = 0;
    for (const part of parts) {
      const end = start + ((part.length || 0) * cum.at(-1)) / declared;
      const { speed, freeFlow, confidence = 1, traversability } = part;
      const slow = traversability !== 'closed' && confidence >= MIN_CONFIDENCE && speed < SLOW_RATIO * freeFlow;
      if (slow) {
        const lossPerM = Math.max(0, 1 / Math.max(MIN_SPEED, speed) - 1 / Math.min(REF_SPEED, freeFlow));
        if (lossPerM > 0.01) {
          for (let i = 1; i < pts.length; i++) {
            if (cum[i] <= start || cum[i - 1] >= end) continue;
            edges.push([pts[i - 1], pts[i], heading(pts[i - 1], pts[i]), lossPerM]);
          }
          slowKm += (end - start) / 1000;
        }
      }
      start = end;
    }
  }
  const grid = new Map();
  edges.forEach(([a, b], i) => {
    const steps = Math.max(1, Math.ceil(meters(a, b) / 50)); // les morceaux longs couvrent plusieurs cases
    for (let s = 0; s <= steps; s++) {
      const c = cellOf(a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps);
      if (!grid.has(c)) grid.set(c, new Set());
      grid.get(c).add(i);
    }
  });
  current = { at: Date.now(), edges, grid, slowKm };
  zonesCache.clear();
  console.log(`Trafic HERE : ${slowKm.toFixed(1)} km ralentis dans la métropole.`);
}

// Portions ralenties d'un tronçon de bus : [[début (m), fin (m), secondes perdues par mètre], ...]
function zonesOf(pts) {
  const { edges, grid } = current;
  const zones = [];
  let cum = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const len = meters(a, b);
    const cap = heading(a, b);
    for (let s = SAMPLE_M / 2; s < len; s += SAMPLE_M) {
      const f = s / len;
      const p = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
      let best = null;
      const la = Math.floor(p[0] * 1000), ln = Math.floor(p[1] * 1000);
      for (let x = -1; x <= 1; x++) {
        for (let y = -1; y <= 1; y++) {
          for (const k of grid.get(`${la + x}|${ln + y}`) ?? []) {
            const [ea, eb, eCap, loss] = edges[k];
            if (turn(cap, eCap) > MATCH_DEG) continue;
            const ax = (eb[1] - ea[1]) * 70_800, ay = (eb[0] - ea[0]) * 111_320;
            const px = (p[1] - ea[1]) * 70_800, py = (p[0] - ea[0]) * 111_320;
            const L2 = ax * ax + ay * ay;
            const t = L2 ? Math.max(0, Math.min(1, (px * ax + py * ay) / L2)) : 0;
            const d = Math.hypot(px - t * ax, py - t * ay);
            if (d <= MATCH_M && (!best || d < best.d)) best = { d, loss };
          }
        }
      }
      if (!best) continue;
      const at = cum + s;
      const last = zones.at(-1);
      if (last && at - last[1] <= SAMPLE_M * 1.5 && Math.abs(last[2] - best.loss) < 0.02) last[1] = at + SAMPLE_M / 2;
      else zones.push([at - SAMPLE_M / 2, at + SAMPLE_M / 2, best.loss]);
    }
    cum += len;
  }
  return zones.map(([from, to, loss]) => [Math.round(from), Math.round(to), Math.round(loss * 1000) / 1000]);
}

// { tronçon: zones } pour les tronçons demandés qui traversent un bouchon
export function trafficFor(data, keys) {
  const out = {};
  if (!current.edges.length) return out;
  for (const key of keys) {
    if (!zonesCache.has(key)) {
      const pts = data.segments?.[key];
      zonesCache.set(key, pts?.length > 1 && !data.segmentKinds?.[key] ? zonesOf(pts) : []);
    }
    const z = zonesCache.get(key);
    if (z.length) out[key] = z;
  }
  return out;
}
