// Chargement du GTFS statique Ilévia et calcul des positions estimées des métros, bus et trams.
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { roadFraction } from './public/motion.js';
import { trafficFor, trafficVersion } from './traffic.js';

const GTFS_URL = 'https://media.ilevia.fr/opendata/gtfs.zip';
const CACHE_DIR = process.env.CACHE_DIR || path.join(import.meta.dirname, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'gtfs.zip');
const MAX_AGE_MS = 12 * 60 * 60 * 1000; // re-télécharge toutes les 12 h
const TZ = 'Europe/Paris';

// ---------- CSV ----------
function parseLine(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Parcourt un fichier CSV ligne par ligne ; `filter(line)` permet d'écarter vite les lignes inutiles.
function eachRow(text, fn, filter) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const header = parseLine(lines[0]);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (filter && !filter(line)) continue;
    const vals = parseLine(line);
    const row = {};
    header.forEach((h, j) => { row[h] = vals[j]; });
    fn(row);
  }
}

const toSec = (t) => {
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};

// ---------- Téléchargement ----------
async function getZip() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const fresh = fs.existsSync(CACHE_FILE) && Date.now() - fs.statSync(CACHE_FILE).mtimeMs < MAX_AGE_MS;
  if (!fresh) {
    console.log('Téléchargement du GTFS Ilévia…');
    const res = await fetch(GTFS_URL);
    if (!res.ok) throw new Error(`GTFS: HTTP ${res.status}`);
    fs.writeFileSync(CACHE_FILE, Buffer.from(await res.arrayBuffer()));
  }
  return new AdmZip(CACHE_FILE);
}

// ---------- Chargement ----------
const MODES = { 0: 'tram', 1: 'metro', 3: 'bus' };

// Familles de lignes de bus Ilévia, dans l'ordre d'affichage
export const CATEGORIES = [
  ['liane', 'Lianes'], ['citadine', 'Citadines'], ['corolle', 'Corolles'], ['express', 'Express'],
  ['ligne', 'Lignes'], ['proximo', 'Proximo'], ['f', 'Lignes F'], ['nuit', 'Ligne de nuit'], ['scolaire', 'Lignes scolaires'],
];

function categoryOf(mode, shortName, longName) {
  if (mode !== 'bus') return mode;
  const n = shortName.toUpperCase();
  const l = longName.toUpperCase();
  if (l.startsWith('LIANE')) return 'liane';
  if (l.startsWith('CITADINE')) return 'citadine';
  if (l.startsWith('COROLLE')) return 'corolle';
  if (l.startsWith('PROXIMO')) return 'proximo';
  if (l.includes('SCOLAIRE') || /^S\d/.test(n)) return 'scolaire';
  if (l.includes('NUIT') || /^N\d/.test(n)) return 'nuit';
  if (l.startsWith('EXPRESS') || /^E\d/.test(n)) return 'express';
  if (/^F\d/.test(n)) return 'f';
  return 'ligne';
}

// `lineNames` : noms courts des lignes à charger (ex. ['M1', 'M2', '84', 'L4']).
// Mots-clés acceptés : BUS (toutes les lignes de bus), METRO, TRAM.
export async function loadGtfs(lineNames) {
  const zip = await getZip();
  const read = (name) => zip.readAsText(name, 'utf8');
  const wanted = new Set(lineNames.map((n) => n.trim().toUpperCase()).filter(Boolean));
  const keywords = { BUS: 'bus', METRO: 'metro', TRAM: 'tram' };

  // Lignes demandées
  const routes = {};
  eachRow(read('routes.txt'), (r) => {
    const mode = MODES[r.route_type] ?? 'bus';
    const byKeyword = [...wanted].some((w) => keywords[w] === mode);
    if (byKeyword || wanted.has(r.route_short_name.toUpperCase()) || wanted.has(r.route_id.toUpperCase())) {
      routes[r.route_id] = {
        id: r.route_id,
        name: r.route_short_name,
        mode,
        category: categoryOf(mode, r.route_short_name, r.route_long_name),
        longName: r.route_desc || r.route_long_name,
        color: '#' + (r.route_color || '888888'),
        textColor: '#' + (r.route_text_color || 'FFFFFF'),
      };
    }
  });
  const missing = [...wanted].filter((n) => !keywords[n] && !Object.values(routes).some((r) => r.name.toUpperCase() === n || r.id.toUpperCase() === n));
  if (missing.length) console.warn(`⚠ Lignes introuvables dans le GTFS : ${missing.join(', ')}`);

  // Courses des lignes demandées
  const trips = new Map();
  eachRow(read('trips.txt'), (t) => {
    if (routes[t.route_id]) {
      trips.set(t.trip_id, {
        id: t.trip_id,
        routeId: t.route_id,
        serviceId: t.service_id,
        headsign: t.trip_headsign,
        direction: t.direction_id,
        stops: [],
      });
    }
  });

  // Jours de circulation (Ilévia n'utilise que calendar_dates.txt)
  const serviceIds = new Set([...trips.values()].map((t) => t.serviceId));
  const servicesByDate = new Map(); // 'YYYYMMDD' -> Set(service_id)
  eachRow(read('calendar_dates.txt'), (c) => {
    if (!serviceIds.has(c.service_id)) return;
    if (!servicesByDate.has(c.date)) servicesByDate.set(c.date, new Set());
    const set = servicesByDate.get(c.date);
    if (c.exception_type === '1') set.add(c.service_id);
    else set.delete(c.service_id);
  });

  // Horaires (gros fichier : on filtre sur l'identifiant de course avant de parser)
  eachRow(
    read('stop_times.txt'),
    (st) => {
      trips.get(st.trip_id).stops.push({
        stopId: st.stop_id,
        seq: Number(st.stop_sequence),
        arr: toSec(st.arrival_time),
        dep: toSec(st.departure_time),
      });
    },
    (line) => trips.has(line.slice(0, line.indexOf(','))),
  );
  for (const t of trips.values()) {
    t.stops.sort((a, b) => a.seq - b.seq);
    t.start = t.stops[0]?.dep ?? 0;
    t.end = t.stops.at(-1)?.arr ?? 0;
  }

  // Arrêts utilisés par ces lignes
  const usedStops = new Set();
  for (const t of trips.values()) t.stops.forEach((s) => usedStops.add(s.stopId));
  const stops = {};
  // Commune tirée de la description (« BROSSOLETTE 59200 TOURCOING » -> « Tourcoing »)
  const cityOf = (desc = '') => (/\b\d{5}\s+([^-]+?)(?:\s+-|$)/.exec(desc)?.[1] ?? '')
    .toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase());
  const cities = {}; // arrêt parent -> commune
  eachRow(read('stops.txt'), (s) => {
    if (s.location_type === '1') cities[s.stop_id] = cityOf(s.stop_desc);
    if (usedStops.has(s.stop_id)) {
      // `place` : l'arrêt parent qui regroupe les quais d'un même lieu (deux arrêts homonymes ont des parents différents)
      stops[s.stop_id] = {
        id: s.stop_id, name: s.stop_name, lat: Number(s.stop_lat), lon: Number(s.stop_lon),
        place: s.parent_station || s.stop_id, city: cityOf(s.stop_desc),
      };
    }
  });
  for (const s of Object.values(stops)) s.city = cities[s.place] || s.city;

  // Tracé de chaque ligne : la course la plus longue dans chaque sens
  // (les bus ne passent pas toujours par les mêmes rues à l'aller et au retour)
  const best = {}; // routeId -> direction -> course la plus longue
  const stations = new Map(); // quais de chaque ligne (les deux côtés de la rue pour un bus)
  for (const t of trips.values()) {
    const b = (best[t.routeId] ??= {});
    if (!b[t.direction] || t.stops.length > b[t.direction].stops.length) b[t.direction] = t;
    for (const s of t.stops) {
      const st = stops[s.stopId];
      if (!st) continue;
      const key = `${t.routeId}|${s.stopId}`;
      if (!stations.has(key)) {
        stations.set(key, {
          stopId: s.stopId, place: st.place, name: st.name, city: st.city,
          lat: st.lat, lng: st.lon, routeId: t.routeId, color: routes[t.routeId].color,
        });
      }
    }
  }
  const modeOrder = { metro: 0, tram: 1, bus: 2 };
  const catOrder = Object.fromEntries(CATEGORIES.map(([c], i) => [c, i]));
  const lines = Object.values(routes)
    .filter((r) => best[r.id])
    .sort((a, b) => modeOrder[a.mode] - modeOrder[b.mode] || (catOrder[a.category] ?? 0) - (catOrder[b.category] ?? 0) ||
      a.name.localeCompare(b.name, 'fr', { numeric: true }))
    .map((r) => {
      // Le métro fait le même trajet dans les deux sens : un seul tracé suffit
      const chosen = r.mode === 'metro' ? Object.values(best[r.id]).slice(0, 1) : Object.values(best[r.id]);
      const stopPaths = chosen.map((t) => t.stops.map((s) => s.stopId).filter((id) => stops[id]));
      return { ...r, stopPaths, paths: stopPaths.map((ids) => ids.map((id) => ({ lat: stops[id].lat, lng: stops[id].lon }))) };
    });

  // Index pour les prochains passages : nom d'arrêt -> ses quais, et quai -> courses qui y passent
  const stopIdsByName = new Map();
  for (const s of Object.values(stops)) {
    if (!stopIdsByName.has(s.name)) stopIdsByName.set(s.name, []);
    stopIdsByName.get(s.name).push(s.id);
  }
  const tripsByStop = new Map();
  for (const t of trips.values()) {
    t.stops.forEach((s, k) => {
      if (!tripsByStop.has(s.stopId)) tripsByStop.set(s.stopId, []);
      tripsByStop.get(s.stopId).push({ trip: t, k });
    });
  }

  console.log(`GTFS chargé : ${lines.length} lignes, ${trips.size} courses, ${stations.size} arrêts.`);
  return {
    routes, trips, stops, servicesByDate, lines, stations: [...stations.values()],
    stopIdsByName, tripsByStop, loadedAt: Date.now(),
  };
}

// ---------- Calcul des positions ----------
function parisNow(date = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  return { ymd: `${p.year}${p.month}${p.day}`, secs: Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second) };
}

function previousYmd(ymd) {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10).replaceAll('-', '');
}

// ---------- Heures de passage les plus probables d'une course ----------
// Un bus s'arrête un moment avant l'heure de départ annoncée (le flux temps réel ne donne que des départs).
// Le métro garde ses horaires : la page lui donne un arrêt en station centré sur l'heure prévue.
const DWELL_S = { bus: 15, tram: 15 };
const FEED_FRESH_S = 180; // flux temps réel plus ancien : on ne s'y fie plus pour déclarer une course terminée

// Longueur (m) du tronçon routier entre deux quais consécutifs (ligne droite si le tracé manque)
function segLength(data, a, b) {
  const key = `${a}|${b}`;
  const cache = (data.segLen ??= new Map());
  let len = cache.get(key);
  if (len != null) return len;
  const seg = data.segments?.[key];
  const pts = seg?.length > 1 ? seg : [[data.stops[a].lat, data.stops[a].lon], [data.stops[b].lat, data.stops[b].lon]];
  len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot((pts[i][1] - pts[i - 1][1]) * 70_800, (pts[i][0] - pts[i - 1][0]) * 111_320);
  cache.set(key, len);
  return len;
}

// Distance parcourue (m) depuis le début de la course à chaque arrêt
function tripDist(data, trip) {
  if (trip.distFor !== data.segments) {
    const d = [0];
    for (let k = 1; k < trip.stops.length; k++) d.push(d[k - 1] + segLength(data, trip.stops[k - 1].stopId, trip.stops[k].stopId));
    trip.dist = d;
    trip.distFor = data.segments;
  }
  return trip.dist;
}

// Horaires théoriques (secondes depuis minuit du jour de service), à la seconde.
// Ceux des bus Ilévia sont arrondis à la minute : plusieurs arrêts proches partagent la même minute puis le bus
// « saute » d'une minute à l'arrêt suivant, et sur la carte il resterait figé puis se téléporterait.
// Chaque minute est donc placée au milieu des arrêts qui la partagent, et l'heure de chaque arrêt est interpolée
// selon la distance entre ces repères (à une minute près de l'horaire officiel). Départ et terminus restent exacts.
function smoothTimes(data, trip) {
  if (trip.smoothFor === data.segments) return trip.smooth;
  const st = trip.stops;
  const n = st.length;
  let arr = st.map((s) => s.arr);
  let dep = st.map((s) => s.dep);
  if (n > 2 && st.every((s) => s.dep % 60 === 0 && s.arr === s.dep)) {
    const d = tripDist(data, trip);
    const anchors = [[d[0], st[0].dep]];
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && st[j + 1].dep === st[i].dep) j++;
      if (i > 0 && j < n - 1) anchors.push([(d[i] + d[j]) / 2, st[i].dep]);
      i = j + 1;
    }
    anchors.push([d[n - 1], st[n - 1].dep]);
    let a = 0;
    dep = d.map((x, k) => {
      while (a + 2 < anchors.length && anchors[a + 1][0] <= x) a++;
      const [d0, t0] = anchors[a];
      const [d1, t1] = anchors[a + 1];
      const v = d1 > d0 ? t0 + ((t1 - t0) * (x - d0)) / (d1 - d0) : x >= d1 ? t1 : t0;
      return Math.min(st[k].dep + 60, Math.max(st[k].dep - 60, v));
    });
    for (let k = 1; k < n; k++) dep[k] = Math.max(dep[k], dep[k - 1]);
    arr = dep;
  }
  trip.smooth = { arr, dep };
  trip.smoothFor = data.segments;
  return trip.smooth;
}

// Heures (secondes epoch) d'arrivée et de départ à chaque arrêt d'une course qui roule aujourd'hui,
// au mieux de ce qu'on sait. `t` : heure actuelle en secondes depuis minuit du jour de service de la course.
// - Sans temps réel : horaires théoriques lissés.
// - Avec temps réel (voir realtime.js) : heures du flux pour les arrêts à venir, rendues croissantes ; arrêts
//   supprimés traversés sans s'arrêter ; course raccourcie si ses premiers ou derniers arrêts sont supprimés.
//   Le flux ne liste plus les arrêts déjà quittés : on prend l'heure de départ observée d'une lecture à l'autre,
//   sinon on la déduit du temps de parcours théorique jusqu'au prochain arrêt.
// Renvoie null si la course ne roule plus : supprimée, ou sortie du flux (arrivée en avance à son terminus).
function liveTimes(data, trip, rt, nowSec, t) {
  const st = trip.stops;
  const n = st.length;
  const mode = data.routes[trip.routeId].mode;
  const base = smoothTimes(data, trip);
  const sched = base.dep.map((x) => nowSec + (x - t));
  const upd = rt?.trips?.get(trip.id);
  const fresh = rt?.feedTime != null && nowSec - rt.feedTime < FEED_FRESH_S;
  const dep = sched.slice();
  const skip = new Array(n).fill(false);
  let first = 0;
  let next = -1; // premier arrêt desservi que le bus n'a pas encore quitté (temps réel)
  let realtime = false;

  if (!upd) {
    if (fresh && rt.history?.get(trip.id)?.goneAt != null) return null;
  } else {
    if (upd.canceled) return null;
    const listed = st.findIndex((s) => upd.stops.has(s.seq));
    st.forEach((s, k) => { skip[k] = !!upd.stops.get(s.seq)?.skipped; });
    next = st.findIndex((s) => { const u = upd.stops.get(s.seq); return u && !u.skipped && u.time; });
    if (listed >= 0 && next < 0) return null; // tous les arrêts restants sont supprimés
    if (next >= 0) {
      realtime = true;
      let delay = 0;
      for (let k = next; k < n; k++) {
        const u = upd.stops.get(st[k].seq);
        if (u?.time && !u.skipped) delay = u.time - sched[k];
        dep[k] = k > next ? Math.max(sched[k] + delay, dep[k - 1]) : sched[k] + delay;
      }
      if (listed > 0) {
        // Arrêts déjà quittés
        const departed = rt.history?.get(trip.id)?.departed;
        const p = listed - 1;
        // Départ observé, sinon déduit du temps de parcours théorique jusqu'au prochain arrêt. On ne le ramène pas
        // à l'heure du flux : Ilévia retire parfois un instant le terminus d'une course pas encore partie, qui
        // semblerait alors rouler au ralenti pendant toute son attente.
        const estimated = dep[next] - (sched[next] - sched[p]);
        dep[p] = Math.min(departed?.get(st[p].seq) ?? estimated, dep[next]);
        for (let k = p - 1; k >= 0; k--) {
          dep[k] = Math.min(departed?.get(st[k].seq) ?? dep[k + 1] - (sched[k + 1] - sched[k]), dep[k + 1]);
        }
      } else {
        first = next; // la course commence plus loin que prévu
      }
    }
  }
  let last = n - 1;
  while (last > first && skip[last]) last--; // la course s'arrête plus tôt que prévu

  // Arrêts supprimés entre deux arrêts desservis : le bus y passe sans s'arrêter, à vitesse régulière
  if (skip.some(Boolean)) {
    const d = tripDist(data, trip);
    for (let k = first + 1; k < last; k++) {
      if (!skip[k]) continue;
      let b = k + 1;
      while (b < last && skip[b]) b++;
      const a = k - 1;
      for (let j = k; j < b; j++) {
        const f = d[b] > d[a] ? (d[j] - d[a]) / (d[b] - d[a]) : (j - a) / (b - a);
        dep[j] = dep[a] + (dep[b] - dep[a]) * f;
      }
      k = b;
    }
  }
  for (let k = first + 1; k <= last; k++) dep[k] = Math.max(dep[k], dep[k - 1]);

  const dwell = DWELL_S[mode] ?? 0;
  const times = dep.map((x, k) => {
    let stay = base.dep[k] - base.arr[k]; // arrêt prévu par les horaires (métro)
    if (k === first || k === last || skip[k]) stay = 0;
    else if (dwell) stay = Math.min(dwell, 0.3 * Math.max(0, x - dep[k - 1]));
    return { arr: x - stay, dep: x, skip: skip[k] };
  });
  // Retard par rapport à l'horaire officiel (non lissé), pour l'affichage
  const delays = realtime ? dep.map((x, k) => x - (nowSec + (st[k].dep - t))) : null;
  return { times, first, last, next, realtime, delays };
}

// Service du jour + service de la veille (horaires après minuit, ex. 25:10:00)
function serviceDays(data, date) {
  const { ymd, secs } = parisNow(date);
  return [
    { services: data.servicesByDate.get(ymd), t: secs },
    { services: data.servicesByDate.get(previousYmd(ymd)), t: secs + 86400 },
  ];
}
const MARGIN = 3600; // une course en retard peut encore rouler après son heure de fin théorique

// `realtime` : flux temps réel et mémoire des départs observés (getRealtime() de realtime.js)
// `onlyRoutes` : Set des lignes dont on veut les véhicules (null = toutes). Les compteurs couvrent toujours toutes les lignes.
export function computePositions(data, realtime = null, date = new Date(), onlyRoutes = null) {
  const nowSec = date.getTime() / 1000;
  const vehicles = [];
  const counts = {}; // routeId -> { total, rt }
  for (const { services, t } of serviceDays(data, date)) {
    if (!services) continue;
    for (const trip of data.trips.values()) {
      if (!services.has(trip.serviceId) || t < trip.start - MARGIN || t > trip.end + MARGIN) continue;
      const lt = liveTimes(data, trip, realtime, nowSec, t);
      if (!lt) continue;
      const { times, first, last } = lt;
      if (nowSec < times[first].dep || nowSec > times[last].arr) continue;

      const c = (counts[trip.routeId] ??= { total: 0, rt: 0 });
      c.total++;
      if (lt.realtime) c.rt++;
      if (onlyRoutes && !onlyRoutes.has(trip.routeId)) continue;

      // Dernier arrêt atteint (à quai ou quitté)
      let i = first;
      while (i < last && times[i + 1].arr <= nowSec) i++;
      vehicles.push(vehicle(data, trip, i, lt));
    }
  }
  const count = Object.values(counts).reduce((n, c) => n + c.total, 0);
  return { generatedAt: date.toISOString(), now: date.getTime(), count, counts, vehicles };
}

// La page calcule elle-même la position à chaque image à partir de `timeline` :
// l'arrêt courant puis les suivants, avec leurs heures d'arrivée et de départ en millisecondes
// (`skip` : arrêt supprimé, le bus passe sans s'arrêter).
const TIMELINE_STOPS = 8;

function vehicle(data, trip, i, { times, last, realtime, delays }) {
  const r = data.routes[trip.routeId];
  const delay = realtime ? delays[Math.min(i + 1, last)] : null;
  const timeline = trip.stops.slice(i, Math.min(i + TIMELINE_STOPS, last + 1)).map((s, k) => {
    const p = data.stops[s.stopId];
    const [lat, lng] = data.snapped?.get(`${trip.routeId}|${s.stopId}`) ?? [p.lat, p.lon];
    const tm = times[i + k];
    return { stopId: s.stopId, name: p.name, lat, lng, arr: Math.round(tm.arr * 1000), dep: Math.round(tm.dep * 1000), ...(tm.skip && { skip: true }) };
  });
  return {
    id: trip.id,
    routeId: trip.routeId,
    line: r.name,
    mode: r.mode,
    color: r.color,
    textColor: r.textColor,
    headsign: trip.headsign,
    realtime: delay != null,       // true : horaires corrigés par le flux temps réel d'Ilévia
    delay: delay == null ? null : Math.round(delay), // retard en secondes (négatif = en avance)
    timeline,
  };
}

// ---------- Prochains passages à un arrêt ----------
// Renvoie les prochains passages de toutes les lignes chargées aux quais d'un arrêt :
// `quai` (un côté de la rue : une seule direction par ligne), sinon tous les quais de l'arrêt parent `place`,
// sinon tous les quais qui portent ce nom (ancienne adresse, encore utilisée par la vue 3D).
export function departuresAt(data, realtime, name, { quai = null, place = null } = {}, date = new Date(), horizonMin = 90, perDirection = 4) {
  const all = data.stopIdsByName.get(name);
  if (!all) return null;
  const inPlace = place ? all.filter((id) => data.stops[id].place === place) : [];
  const ids = quai && all.includes(quai) ? [quai] : inPlace.length ? inPlace : all;
  const nowSec = date.getTime() / 1000;
  const horizon = horizonMin * 60;

  const found = [];
  for (const { services, t } of serviceDays(data, date)) {
    if (!services) continue;
    for (const id of ids) {
      for (const { trip, k } of data.tripsByStop.get(id) ?? []) {
        const s = trip.stops[k];
        if (!services.has(trip.serviceId) || s.arr < t - 3600 || s.arr > t + horizon + 3600) continue;

        let when = nowSec + (s.arr - t); // horaire officiel
        let delay = null;
        let running = trip.stops[0].dep <= t;
        let terminus = k === trip.stops.length - 1;
        if (realtime?.trips?.has(trip.id) || realtime?.history?.has(trip.id)) {
          const lt = liveTimes(data, trip, realtime, nowSec, t);
          if (!lt) continue; // course supprimée ou terminée
          // Arrêt supprimé, hors du parcours raccourci, ou déjà quitté (le flux ne liste que les arrêts à venir)
          if (lt.times[k].skip || k < lt.first || k > lt.last || (lt.realtime && k < lt.next)) continue;
          if (lt.realtime) {
            when = lt.times[k].dep;
            delay = lt.delays[k];
            running = lt.next > lt.first || lt.times[lt.first].dep <= nowSec;
          }
          terminus = k === lt.last;
        }
        if (when < nowSec - 30 || when > nowSec + horizon) continue;

        const r = data.routes[trip.routeId];
        found.push({
          routeId: trip.routeId,
          tripId: trip.id,
          running, // a quitté son terminus de départ : on peut le suivre
          line: r.name,
          mode: r.mode,
          color: r.color,
          textColor: r.textColor,
          headsign: trip.headsign,
          time: Math.round(when * 1000),
          realtime: delay != null,
          delay: delay == null ? null : Math.round(delay),
          terminus, // la course s'arrête ici
        });
      }
    }
  }

  found.sort((a, b) => a.time - b.time);
  // Garde les `perDirection` prochains passages par ligne et par direction
  const perKey = new Map();
  const departures = found.filter((d) => {
    const key = `${d.routeId}|${d.headsign}`;
    const n = perKey.get(key) ?? 0;
    perKey.set(key, n + 1);
    return n < perDirection;
  });
  return { name, now: date.getTime(), departures };
}

// Remplace les tracés en ligne droite par les tracés routiers (voir shapes.js)
export function applySegments(data, segments) {
  data.segments = segments;
  data.segLen = new Map(); // longueurs des tronçons (et horaires lissés des courses) à recalculer
  // Tronçons parcourus par chaque ligne (toutes variantes), envoyés à la page quand la ligne est affichée
  const keysByRoute = {};
  for (const t of data.trips.values()) {
    const set = (keysByRoute[t.routeId] ??= new Set());
    t.stops.forEach((st, i) => { if (i) { const k = `${t.stops[i - 1].stopId}|${st.stopId}`; if (segments[k]) set.add(k); } });
  }
  // Quai posé sur la chaussée (ou la voie du métro) : extrémité des tronçons de sa ligne, au lieu des
  // coordonnées GTFS qui tombent parfois dans les maisons. Clé « ligne|quai ».
  data.snapped = new Map();
  for (const [routeId, keys] of Object.entries(keysByRoute)) {
    for (const k of keys) {
      const pts = segments[k];
      if (pts.length < 2) continue;
      const [a, b] = k.split('|');
      if (!data.snapped.has(`${routeId}|${a}`)) data.snapped.set(`${routeId}|${a}`, pts[0]);
      if (!data.snapped.has(`${routeId}|${b}`)) data.snapped.set(`${routeId}|${b}`, pts.at(-1));
    }
  }
  for (const st of data.stations) {
    const p = data.snapped.get(`${st.routeId}|${st.stopId}`);
    if (p) [st.lat, st.lng] = p;
  }
  for (const l of data.lines) {
    l.segmentKeys = [...(keysByRoute[l.id] ?? [])];
    if (l.mode === 'tram') continue;
    l.paths = l.stopPaths.map((ids) => {
      const path = [];
      ids.forEach((id, i) => {
        const seg = segments[`${ids[i - 1]}|${id}`];
        if (i > 0 && seg) seg.forEach(([lat, lng]) => path.push({ lat, lng }));
        else path.push({ lat: data.stops[id].lat, lng: data.stops[id].lon });
      });
      return path;
    });
  }
}

// ---------- Course complète (vue 3D) ----------
// Polyligne routière [lng, lat] passant par une suite d'arrêts, et l'indice de chaque arrêt dans la polyligne
export function roadPath(data, stopIds) {
  const coords = [];
  const stopAt = [];
  const kinds = [];
  let hasKinds = false;
  stopIds.forEach((id, i) => {
    const st = data.stops[id];
    if (i === 0) {
      coords.push([st.lon, st.lat]); stopAt.push(0);
      kinds.push(data.segmentKinds?.[`${id}|${stopIds[1]}`]?.[0] ?? 'ground');
      return;
    }
    const key = `${stopIds[i - 1]}|${id}`;
    const seg = data.segments?.[key];
    const segKinds = data.segmentKinds?.[key];
    if (segKinds) hasKinds = true;
    const pts = seg?.length > 1 ? seg.slice(1).map(([lat, lng]) => [lng, lat]) : [[st.lon, st.lat]];
    coords.push(...pts);
    pts.forEach((_, j) => kinds.push(segKinds?.[j + 1] ?? kinds.at(-1)));
    stopAt.push(coords.length - 1);
  });
  return hasKinds ? { coords, stopAt, kinds } : { coords, stopAt };
}

// Une course en entier : ses arrêts avec les heures les plus probables (ms, voir liveTimes) et son tracé routier.
// Une course raccourcie (premiers ou derniers arrêts supprimés) ne garde que la partie parcourue ;
// `skip` marque un arrêt supprimé que le bus traverse sans s'arrêter.
// null si la course ne roule pas en ce moment (ni aujourd'hui ni dans la nuit de la veille), ou plus.
export function tripDetail(data, realtime, tripId, date = new Date()) {
  const trip = data.trips.get(tripId);
  if (!trip) return null;
  const nowSec = date.getTime() / 1000;
  for (const { services, t } of serviceDays(data, date)) {
    if (!services?.has(trip.serviceId) || t < trip.start - MARGIN || t > trip.end + MARGIN) continue;
    const lt = liveTimes(data, trip, realtime, nowSec, t);
    if (!lt) return null;
    const r = data.routes[trip.routeId];
    const kept = trip.stops.slice(lt.first, lt.last + 1);
    const stops = kept.map((s, j) => {
      const k = lt.first + j;
      const p = data.stops[s.stopId];
      return {
        stopId: s.stopId, name: p.name, lat: p.lat, lng: p.lon,
        arr: Math.round(lt.times[k].arr * 1000),
        dep: Math.round(lt.times[k].dep * 1000),
        delay: lt.realtime ? Math.round(lt.delays[k]) : null,
        ...(lt.times[k].skip && { skip: true }),
      };
    });
    // Feux et bouchons de chaque tronçon « arrêtA|arrêtB », pour faire avancer le bus suivi comme sur la carte
    const keys = kept.slice(1).map((s, j) => `${kept[j].stopId}|${s.stopId}`);
    const signals = Object.fromEntries(keys.filter((k) => data.segmentSignals?.[k]).map((k) => [k, data.segmentSignals[k]]));
    return {
      id: trip.id, routeId: trip.routeId, line: r.name, color: r.color, textColor: r.textColor,
      headsign: trip.headsign, realtime: lt.realtime, now: date.getTime(),
      stops, ...roadPath(data, kept.map((s) => s.stopId)),
      signals, traffic: trafficFor(data, keys), trafficAt: trafficVersion() || null,
    };
  }
  return null;
}

// Fraction de la distance parcourue après une fraction `x` du temps de trajet entre deux arrêts :
// le véhicule accélère en quittant l'arrêt, roule, puis freine pour s'arrêter au suivant (profil trapézoïdal).
// `accel`/`brake` : faux quand il ne s'arrête pas (arrêt supprimé traversé). `T` : durée du trajet (s).
export function travelFraction(x, T, accel = true, brake = true, ramp = 8) {
  const a = accel ? Math.min(0.4, ramp / Math.max(T, 1)) : 0;
  const b = brake ? Math.min(0.4, ramp / Math.max(T, 1)) : 0;
  const v = 1 / (1 - a / 2 - b / 2);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x < a) return (0.5 * v * x * x) / a;
  if (x <= 1 - b) return v * (x - a / 2);
  return 1 - (0.5 * v * (1 - x) * (1 - x)) / b;
}

// ---------- Véhicules autour d'un point (vue 3D) ----------
// Position sur la route d'un véhicule à l'instant t (ms), d'après sa timeline et les tracés routiers.
function roadPositionAt(data, timeline, t, mode) {
  let i = 0;
  while (i + 1 < timeline.length && timeline[i + 1].arr <= t) i++;
  const a = timeline[i];
  const b = timeline[i + 1];
  if (!b || t <= a.dep) {
    const kind = b ? data.segmentKinds?.[`${a.stopId}|${b.stopId}`]?.[0] : null;
    return { lng: a.lng, lat: a.lat, bearing: b ? bearingDeg([a.lng, a.lat], [b.lng, b.lat]) : 0, kind: kind ?? 'ground' };
  }
  const T = Math.max(1, b.arr - a.dep);
  const key = `${a.stopId}|${b.stopId}`;
  const seg = data.segments?.[key];
  const x = (t - a.dep) / T;
  const k = mode === 'metro'
    ? travelFraction(x, T / 1000, !a.skip, !b.skip, 12)
    : roadFraction({
      key, pts: seg?.length > 1 ? seg : [[a.lat, a.lng], [b.lat, b.lng]], signals: data.segmentSignals?.[key],
      traffic: trafficFor(data, [key])[key], version: trafficVersion(),
    }, x, T / 1000, !a.skip, !b.skip);
  const pts = seg?.length > 1 ? seg.map(([lat, lng]) => [lng, lat]) : [[a.lng, a.lat], [b.lng, b.lat]];
  const cum = [0];
  for (let j = 1; j < pts.length; j++) cum.push(cum[j - 1] + Math.hypot((pts[j][0] - pts[j - 1][0]) * 70.8, (pts[j][1] - pts[j - 1][1]) * 111.2));
  const target = cum.at(-1) * k;
  let j = 1;
  while (j < pts.length - 1 && cum[j] < target) j++;
  const f = cum[j] > cum[j - 1] ? (target - cum[j - 1]) / (cum[j] - cum[j - 1]) : 0;
  const p = pts[j - 1], q = pts[j];
  const kind = data.segmentKinds?.[`${a.stopId}|${b.stopId}`]?.[f < 0.5 ? j - 1 : j] ?? 'ground';
  return { lng: p[0] + (q[0] - p[0]) * f, lat: p[1] + (q[1] - p[1]) * f, bearing: bearingDeg(p, q), kind };
}

const bearingDeg = (a, b) => (Math.atan2((b[0] - a[0]) * 70.8, (b[1] - a[1]) * 111.2) * 180) / Math.PI;

// Bus et trams à moins de `radius` mètres : position maintenant et dans `aheadMs` ms (la page interpole entre les deux)
export function vehiclesNear(data, realtime, lng, lat, radius = 1500, aheadMs = 8000, date = new Date()) {
  const now = date.getTime();
  const { vehicles } = computePositions(data, realtime, date);
  const out = [];
  for (const v of vehicles) {
    const p = roadPositionAt(data, v.timeline, now, v.mode);
    if (Math.hypot((p.lng - lng) * 70_800, (p.lat - lat) * 111_320) > radius) continue;
    const q = roadPositionAt(data, v.timeline, now + aheadMs, v.mode);
    out.push({
      id: v.id, routeId: v.routeId, line: v.line, color: v.color, textColor: v.textColor, headsign: v.headsign, mode: v.mode,
      from: [p.lng, p.lat, p.bearing], to: [q.lng, q.lat, q.bearing], kind: p.kind, // tunnel / bridge / ground
    });
  }
  return { now, until: now + aheadMs, vehicles: out };
}
