// Chargement du GTFS statique Ilévia et calcul des positions estimées des métros.
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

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

// `realtime` : Map tripId -> Map stop_sequence -> heure prévue réelle (secondes epoch), voir realtime.js
// `onlyRoutes` : Set des lignes dont on veut les véhicules (null = toutes). Les compteurs couvrent toujours toutes les lignes.
export function computePositions(data, realtime = new Map(), date = new Date(), onlyRoutes = null) {
  const { ymd, secs } = parisNow(date);
  const nowSec = date.getTime() / 1000;
  // Service du jour + service de la veille (horaires après minuit, ex. 25:10:00)
  const candidates = [
    { services: data.servicesByDate.get(ymd), t: secs },
    { services: data.servicesByDate.get(previousYmd(ymd)), t: secs + 86400 },
  ];
  const MARGIN = 3600; // une course en retard peut encore rouler après son heure de fin théorique

  const vehicles = [];
  const counts = {}; // routeId -> { total, rt }
  for (const { services, t } of candidates) {
    if (!services) continue;
    for (const trip of data.trips.values()) {
      if (!services.has(trip.serviceId) || t < trip.start - MARGIN || t > trip.end + MARGIN) continue;

      // Horaires en secondes epoch, corrigés par le temps réel s'il existe
      const updates = realtime.get(trip.id);
      const delays = updates ? stopDelays(trip, updates, nowSec, t) : null;
      const times = trip.stops.map((s, k) => ({
        arr: nowSec + (s.arr - t) + (delays?.[k] ?? 0),
        dep: nowSec + (s.dep - t) + (delays?.[k] ?? 0),
      }));
      if (nowSec < times[0].dep || nowSec > times.at(-1).arr) continue;

      const c = (counts[trip.routeId] ??= { total: 0, rt: 0 });
      c.total++;
      if (delays) c.rt++;
      if (onlyRoutes && !onlyRoutes.has(trip.routeId)) continue;

      // Dernier arrêt atteint (à quai ou quitté)
      let i = 0;
      while (i + 1 < times.length && times[i + 1].arr <= nowSec) i++;
      vehicles.push(vehicle(data, trip, i, times, delays ? delays[Math.min(i + 1, delays.length - 1)] : null));
    }
  }
  const count = Object.values(counts).reduce((n, c) => n + c.total, 0);
  return { generatedAt: date.toISOString(), now: date.getTime(), count, counts, vehicles };
}

// Retard (en secondes) à chaque arrêt de la course.
// Le flux temps réel ne donne que les arrêts à venir : on recopie le premier retard connu
// sur les arrêts précédents et le dernier retard connu sur les arrêts suivants.
function stopDelays(trip, updates, nowSec, t) {
  const known = trip.stops.map((s) => {
    const rt = updates.get(s.seq);
    return rt == null ? null : rt - (nowSec + (s.dep - t));
  });
  const first = known.find((d) => d != null);
  if (first == null) return null;
  let last = first;
  return known.map((d) => (d == null ? last : (last = d)));
}

// La page calcule elle-même la position à chaque image à partir de `timeline` :
// l'arrêt courant puis les suivants, avec leurs heures d'arrivée et de départ en millisecondes.
const TIMELINE_STOPS = 8;

function vehicle(data, trip, i, times, delay) {
  const r = data.routes[trip.routeId];
  const timeline = trip.stops.slice(i, i + TIMELINE_STOPS).map((s, k) => {
    const p = data.stops[s.stopId];
    const [lat, lng] = data.snapped?.get(`${trip.routeId}|${s.stopId}`) ?? [p.lat, p.lon];
    return { stopId: s.stopId, name: p.name, lat, lng, arr: Math.round(times[i + k].arr * 1000), dep: Math.round(times[i + k].dep * 1000) };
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
  const { ymd, secs } = parisNow(date);
  const nowSec = date.getTime() / 1000;
  const horizon = horizonMin * 60;
  const candidates = [
    { services: data.servicesByDate.get(ymd), t: secs },
    { services: data.servicesByDate.get(previousYmd(ymd)), t: secs + 86400 },
  ];

  const found = [];
  for (const { services, t } of candidates) {
    if (!services) continue;
    for (const id of ids) {
      for (const { trip, k } of data.tripsByStop.get(id) ?? []) {
        const s = trip.stops[k];
        if (!services.has(trip.serviceId) || s.arr < t - 3600 || s.arr > t + horizon + 3600) continue;

        const updates = realtime.get(trip.id);
        let delay = null;
        let startDelay = 0;
        if (updates?.size) {
          // Le flux ne liste que les arrêts à venir : un arrêt avant le premier listé est déjà passé
          if (!updates.has(s.seq) && s.seq < Math.min(...updates.keys())) continue;
          const delays = stopDelays(trip, updates, nowSec, t);
          delay = delays?.[k] ?? null;
          startDelay = delays?.[0] ?? delay ?? 0;
        }
        const when = nowSec + (s.arr - t) + (delay ?? 0);
        if (when < nowSec - 30 || when > nowSec + horizon) continue;

        const r = data.routes[trip.routeId];
        found.push({
          routeId: trip.routeId,
          tripId: trip.id,
          running: trip.stops[0].dep + startDelay <= t, // a quitté son terminus de départ : on peut le suivre
          line: r.name,
          mode: r.mode,
          color: r.color,
          textColor: r.textColor,
          headsign: trip.headsign,
          time: Math.round(when * 1000),
          realtime: delay != null,
          delay: delay == null ? null : Math.round(delay),
          terminus: k === trip.stops.length - 1, // la course s'arrête ici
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

// Une course en entier : tous ses arrêts avec les heures corrigées par le temps réel (ms) et son tracé routier.
// null si la course ne roule pas en ce moment (ni aujourd'hui ni dans la nuit de la veille).
export function tripDetail(data, realtime, tripId, date = new Date()) {
  const trip = data.trips.get(tripId);
  if (!trip) return null;
  const { ymd, secs } = parisNow(date);
  const nowSec = date.getTime() / 1000;
  const MARGIN = 3600;
  for (const { services, t } of [
    { services: data.servicesByDate.get(ymd), t: secs },
    { services: data.servicesByDate.get(previousYmd(ymd)), t: secs + 86400 },
  ]) {
    if (!services?.has(trip.serviceId) || t < trip.start - MARGIN || t > trip.end + MARGIN) continue;
    const updates = realtime.get(trip.id);
    const delays = updates ? stopDelays(trip, updates, nowSec, t) : null;
    const r = data.routes[trip.routeId];
    const stops = trip.stops.map((s, k) => {
      const p = data.stops[s.stopId];
      const d = delays?.[k] ?? 0;
      return {
        stopId: s.stopId, name: p.name, lat: p.lat, lng: p.lon,
        arr: Math.round((nowSec + (s.arr - t) + d) * 1000),
        dep: Math.round((nowSec + (s.dep - t) + d) * 1000),
        delay: delays ? Math.round(delays[k]) : null,
      };
    });
    return {
      id: trip.id, routeId: trip.routeId, line: r.name, color: r.color, textColor: r.textColor,
      headsign: trip.headsign, realtime: !!delays, now: date.getTime(),
      stops, ...roadPath(data, trip.stops.map((s) => s.stopId)),
    };
  }
  return null;
}

// ---------- Véhicules autour d'un point (vue 3D) ----------
// Position sur la route d'un véhicule à l'instant t (ms), d'après sa timeline et les tracés routiers.
function roadPositionAt(data, timeline, t) {
  let i = 0;
  while (i + 1 < timeline.length && timeline[i + 1].arr <= t) i++;
  const a = timeline[i];
  const b = timeline[i + 1];
  if (!b || t <= a.dep) {
    const kind = b ? data.segmentKinds?.[`${a.stopId}|${b.stopId}`]?.[0] : null;
    return { lng: a.lng, lat: a.lat, bearing: b ? bearingDeg([a.lng, a.lat], [b.lng, b.lat]) : 0, kind: kind ?? 'ground' };
  }
  const k = Math.min(1, Math.max(0, (t - a.dep) / Math.max(1, b.arr - a.dep)));
  const seg = data.segments?.[`${a.stopId}|${b.stopId}`];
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
    const p = roadPositionAt(data, v.timeline, now);
    if (Math.hypot((p.lng - lng) * 70_800, (p.lat - lat) * 111_320) > radius) continue;
    const q = roadPositionAt(data, v.timeline, now + aheadMs);
    out.push({
      id: v.id, routeId: v.routeId, line: v.line, color: v.color, textColor: v.textColor, headsign: v.headsign, mode: v.mode,
      from: [p.lng, p.lat, p.bearing], to: [q.lng, q.lat, q.bearing], kind: p.kind, // tunnel / bridge / ground
    });
  }
  return { now, until: now + aheadMs, vehicles: out };
}
