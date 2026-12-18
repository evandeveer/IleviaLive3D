// Carte des métros et bus Ilévia (MapLibre + tuiles OpenFreeMap).
import * as maplibregl from '/vendor/maplibre/maplibre-gl.mjs';
import { mapStyle, addShieldImages, addStopIcons } from '/mapStyle.js';
import { roadFraction } from '/motion.js';

const REFRESH_MS = 10000;  // le serveur est réinterrogé pour les nouvelles courses et les heures prévues mises à jour (Ilévia : toutes les 10 s)
const PREFS_KEY = 'ilevia-carte-prefs-v2';
const OLD_PREFS_KEY = 'ilevia-carte-prefs';
const MOBILE = window.matchMedia('(max-width: 700px)');

const state = {
  map: null,
  info: null,
  lines: [],
  lineById: new Map(),
  categories: [],
  layers: new Map(),         // routeId -> { lines: [features GeoJSON], stations: [features GeoJSON] } (chargés au premier affichage)
  markers: new Map(),        // tripId -> { marker, el, arrow, data, pos }
  segments: new Map(),       // "arrêtA|arrêtB" -> { pts: [[lat, lng]...], cum: distances cumulées, signals: [[m, type]] } (tracé routier des bus et ses feux)
  stops: new Map(),          // arrêt parent -> { place, name, city, lat, lng, routes } (recherche et localisation)
  homonyms: new Set(),       // noms portés par plusieurs arrêts
  metroHubs: null,           // stations de métro où l'arrêt est plus long (calculé au premier besoin)
  clockOffset: 0,
  traffic: {},               // "arrêtA|arrêtB" -> bouchons en cours [[début (m), fin (m), s perdues par m]] (HERE)
  trafficAt: null,           // heure de la lecture du trafic
  counts: {},
  prefs: null,               // { visible: Set, favorites: Set, stations, realtimeOnly }
  filter: '',
};

// ---------- Préférences (mémorisées dans le navigateur) ----------
function loadPrefs() {
  const defaults = state.lines.filter((l) => l.favorite).map((l) => l.id);
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY));
    if (p) {
      return {
        visible: new Set(p.visible), favorites: new Set(p.favorites),
        stations: p.stations ?? true, realtimeOnly: p.realtimeOnly ?? false,
      };
    }
  } catch { /* préférences illisibles : on repart des valeurs par défaut */ }
  // Première visite, ou ancienne version qui mémorisait les lignes masquées
  let old = null;
  try { old = JSON.parse(localStorage.getItem(OLD_PREFS_KEY)); } catch { /* rien */ }
  const hidden = new Set(old?.hidden ?? []);
  return {
    visible: new Set(defaults.filter((id) => !hidden.has(id))),
    favorites: new Set(defaults),
    stations: old?.stations ?? true,
    realtimeOnly: old?.realtimeOnly ?? false,
  };
}

function savePrefs() {
  const p = state.prefs;
  localStorage.setItem(PREFS_KEY, JSON.stringify({
    visible: [...p.visible], favorites: [...p.favorites], stations: p.stations, realtimeOnly: p.realtimeOnly,
  }));
}

// ---------- Démarrage ----------
async function initMap() {
  state.map = new maplibregl.Map({
    container: 'map',
    style: mapStyle(),
    center: [3.12, 50.67],
    zoom: 12,
    maxZoom: 19,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  if (location.hostname === 'localhost') window.map2d = state.map; // pour le débogage en local
  state.map.touchZoomRotate.disableRotation();
  // Mentions OpenStreetMap obligatoires, mais repliées en icône ⓘ (MapLibre les redéplie à plusieurs moments)
  state.map.once('load', () => {
    const attrib = document.querySelector('.maplibregl-ctrl-attrib');
    if (!attrib) return;
    let userOpened = false;
    attrib.addEventListener('click', () => { userOpened = attrib.classList.contains('maplibregl-compact-show'); });
    const fold = () => { if (!userOpened && attrib.classList.contains('maplibregl-compact-show')) attrib.classList.remove('maplibregl-compact-show'); };
    new MutationObserver(fold).observe(attrib, { attributes: true, attributeFilter: ['class'] });
    fold();
  });
  addShieldImages(state.map);
  addStopIcons(state.map);
  state.info = createInfo();
  state.map.on('click', onMapClick);
  state.map.on('mousemove', (e) => { state.map.getCanvas().style.cursor = stationAt(e.point) ? 'pointer' : ''; });

  const [network] = await Promise.all([fetch('/api/network').then((r) => r.json()), state.map.once('load')]);
  addNetworkLayers();
  state.lines = network.lines;
  state.categories = network.categories;
  state.lines.forEach((l) => state.lineById.set(l.id, l));
  for (const p of network.places) state.stops.set(p.place, { ...p, routes: new Set(p.routes) });
  // Noms portés par plusieurs arrêts (ex. « Brossolette » à Tourcoing et à Marcq) : on affichera la commune
  const seenNames = new Set();
  for (const st of state.stops.values()) {
    if (seenNames.has(st.name)) state.homonyms.add(st.name);
    seenNames.add(st.name);
  }
  state.prefs = loadPrefs();

  setupControls();
  renderLines();
  await applyAll({ fit: true });
  setInterval(refresh, REFRESH_MS);
  requestAnimationFrame(frame);
  setInterval(updateTimers, 1000);
}

// Tracés et arrêts : deux sources GeoJSON, sous les noms de villes et au-dessus des routes
function addNetworkLayers() {
  const map = state.map;
  const empty = { type: 'FeatureCollection', features: [] };
  map.addSource('lines', { type: 'geojson', data: empty });
  map.addSource('stations', { type: 'geojson', data: empty });
  const metro = ['get', 'metro'];
  map.addLayer({
    id: 'lines', type: 'line', source: 'lines',
    layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['case', metro, 2, 1] },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['interpolate', ['linear'], ['zoom'], 10, ['case', metro, 3, 1.6], 16, ['case', metro, 7, 4]],
      'line-opacity': ['case', metro, 0.95, 0.8],
    },
  }, 'place-quarter');
  // Bus et tram : pictos à partir du zoom 14, ceux qui se chevauchent sont masqués (deux lignes au même quai)
  map.addLayer({
    id: 'stations-bus', type: 'symbol', source: 'stations', minzoom: 14,
    filter: ['!=', ['get', 'mode'], 'metro'],
    layout: {
      'icon-image': ['match', ['get', 'mode'], 'tram', 'stop-tram', 'stop-bus'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 14, 0.85, 17, 1.15],
      'icon-padding': 1,
    },
  }, 'place-quarter');
  // Métro : toujours affiché, au-dessus des bus
  map.addLayer({
    id: 'stations-metro', type: 'symbol', source: 'stations', minzoom: 11,
    filter: ['==', ['get', 'mode'], 'metro'],
    layout: {
      'icon-image': 'stop-metro',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 15, 1.15],
      'icon-allow-overlap': true,
    },
  }, 'place-quarter');
}

const STATION_LAYERS = ['stations-metro', 'stations-bus'];

// Arrêt sous le pointeur (zone de 6 px autour du picto, pour viser facilement au doigt)
function stationAt(point) {
  if (!state.map.getLayer('stations-metro')) return null;
  const pad = 6;
  return state.map.queryRenderedFeatures([[point.x - pad, point.y - pad], [point.x + pad, point.y + pad]], { layers: STATION_LAYERS })[0] ?? null;
}

function onMapClick(e) {
  const hit = stationAt(e.point);
  // Bus et tram : seulement le quai touché (un côté de la rue). Métro : toute la station.
  const quai = hit?.properties.mode === 'metro' ? null : hit?.properties.quai;
  if (hit) openStation(hit.properties, { lng: hit.geometry.coordinates[0], lat: hit.geometry.coordinates[1] }, quai);
  else state.info.close();
}

// Bulle d'informations unique (véhicule ou arrêt)
function createInfo() {
  const popup = new maplibregl.Popup({ closeOnClick: false, maxWidth: 'none', focusAfterOpen: false });
  const info = {
    popup,
    entryId: null,
    get isOpen() { return popup.isOpen(); },
    show({ lat, lng }, html, offset) {
      popup.setOffset(offset).setLngLat([lng, lat]).setHTML(html);
      if (!popup.isOpen()) popup.addTo(state.map);
      info.keepVisible();
    },
    setContent(html) { popup.setHTML(html); },
    // Déplace la carte pour que la bulle ne passe ni sous la recherche, ni sous la feuille, ni hors de l'écran
    keepVisible() {
      if (state.map.isMoving()) { state.map.once('moveend', () => info.keepVisible()); return; }
      requestAnimationFrame(() => {
        const el = popup.getElement();
        if (!el) return;
        const r = el.getBoundingClientRect();
        const ui = document.querySelector('.ui').getBoundingClientRect();
        const minTop = document.querySelector('.searchbar').getBoundingClientRect().bottom + 8;
        const maxBottom = (MOBILE.matches ? document.getElementById('panel').getBoundingClientRect().top : innerHeight) - 8;
        const minLeft = MOBILE.matches ? 8 : ui.right + 8;
        const maxRight = innerWidth - 8;
        const dx = r.left < minLeft ? r.left - minLeft : r.right > maxRight ? Math.min(r.right - maxRight, r.left - minLeft) : 0;
        const dy = r.top < minTop ? r.top - minTop : r.bottom > maxBottom ? Math.min(r.bottom - maxBottom, r.top - minTop) : 0;
        if (dx || dy) state.map.panBy([dx, dy]);
      });
    },
    close() { popup.remove(); },
  };
  popup.on('close', () => { state.station = null; info.entryId = null; });
  return info;
}

initMap();

// ---------- Contrôles du panneau ----------
function setupControls() {
  const stations = document.getElementById('showStations');
  const rtOnly = document.getElementById('realtimeOnly');
  stations.checked = state.prefs.stations;
  rtOnly.checked = state.prefs.realtimeOnly;
  stations.addEventListener('change', () => { state.prefs.stations = stations.checked; savePrefs(); applyAll(); });
  rtOnly.addEventListener('change', () => { state.prefs.realtimeOnly = rtOnly.checked; savePrefs(); applyAll(); });

  document.getElementById('favShortcut').onclick = () => {
    state.prefs.visible = new Set(state.prefs.favorites); savePrefs(); applyAll({ fit: true });
    state.collapsePanelOnMobile();
  };
  document.getElementById('showNone').onclick = () => { state.prefs.visible.clear(); savePrefs(); applyAll(); };

  const filter = document.getElementById('lineFilter');
  filter.addEventListener('input', () => { state.filter = filter.value; renderLines(); });

  // Panneau repliable (replié par défaut sur mobile pour laisser la place à la carte)
  const panel = document.getElementById('panel');
  const toggle = document.getElementById('togglePanel');
  const setCollapsed = (c) => {
    panel.classList.toggle('collapsed', c);
    toggle.setAttribute('aria-expanded', String(!c));
    toggle.title = c ? 'Afficher les options' : 'Réduire le panneau';
  };
  setCollapsed(MOBILE.matches);
  toggle.onclick = () => setCollapsed(!panel.classList.contains('collapsed'));
  state.collapsePanelOnMobile = () => { if (MOBILE.matches) setCollapsed(true); };

  setupSearch();
  document.getElementById('locate').onclick = locateMe;
}

// ---------- Liste des lignes : favoris en haut, puis toutes les lignes par famille ----------
const normalize = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function chipHtml(l) {
  return `<div class="chip" data-id="${l.id}" style="--c:${l.color}">
    <button type="button" class="chip-main"><span class="badge" style="background:${l.color};color:${l.textColor}">${l.name}</span><span class="count">0</span></button>
    <button type="button" class="star" aria-label="Favori ${l.name}">★</button>
  </div>`;
}

function renderLines() {
  const box = document.getElementById('lines');
  const open = new Set([...box.querySelectorAll('details[open]')].map((d) => d.dataset.cat));
  const q = normalize(state.filter.trim());
  const match = (l) => !q || normalize(l.name).includes(q) || normalize(l.longName).includes(q);

  const favs = state.lines.filter((l) => state.prefs.favorites.has(l.id));
  let html = `<div class="group-title">★ Favoris</div>`;
  html += favs.length
    ? `<div class="chips">${favs.map(chipHtml).join('')}</div>`
    : '<p class="hint-empty">Aucun favori : touche l\'étoile d\'une ligne pour l\'épingler ici.</p>';

  html += `<div class="group-title all-title">Toutes les lignes</div>`;
  const groups = [['metro', 'Métro'], ['tram', 'Tramway'], ...state.categories];
  let shown = 0;
  for (const [cat, title] of groups) {
    const lines = state.lines.filter((l) => l.category === cat && match(l));
    if (!lines.length) continue;
    shown += lines.length;
    const visibleCount = lines.filter((l) => state.prefs.visible.has(l.id)).length;
    const isOpen = q || open.has(cat);
    html += `<details class="cat" data-cat="${cat}" ${isOpen ? 'open' : ''}>
      <summary><span>${title}</span><span class="cat-count">${visibleCount ? `${visibleCount} affichée${visibleCount > 1 ? 's' : ''} · ` : ''}${lines.length}</span></summary>
      <div class="chips">${lines.map(chipHtml).join('')}</div>
    </details>`;
  }
  if (!shown) html += '<p class="hint-empty">Aucune ligne ne correspond.</p>';
  box.innerHTML = html;

  box.querySelectorAll('.chip').forEach((chip) => {
    const id = chip.dataset.id;
    chip.querySelector('.chip-main').onclick = () => {
      state.prefs.visible.has(id) ? state.prefs.visible.delete(id) : state.prefs.visible.add(id);
      savePrefs();
      applyAll();
    };
    chip.querySelector('.star').onclick = () => {
      const favs = state.prefs.favorites;
      if (favs.has(id)) favs.delete(id);
      else { favs.add(id); state.prefs.visible.add(id); } // une ligne mise en favori s'affiche
      savePrefs();
      renderLines();
      applyAll();
    };
  });
  updateChips();
}

function updateChips() {
  for (const chip of document.querySelectorAll('#lines .chip')) {
    const l = state.lineById.get(chip.dataset.id);
    const c = state.counts[l.id] ?? { total: 0, rt: 0 };
    const on = state.prefs.visible.has(l.id);
    const fav = state.prefs.favorites.has(l.id);
    const main = chip.querySelector('.chip-main');
    const star = chip.querySelector('.star');
    chip.classList.toggle('on', on);
    main.setAttribute('aria-pressed', String(on));
    star.setAttribute('aria-pressed', String(fav));
    star.title = fav ? 'Retirer des favoris' : 'Ajouter aux favoris';
    chip.querySelector('.count').textContent = c.total;
    const unit = l.mode === 'metro' ? 'rame' : 'bus';
    const rt = l.mode !== 'metro' && c.total ? `, dont ${c.rt} en temps réel` : '';
    main.title = `${l.name} · ${l.longName}\n${c.total} ${unit}${c.total > 1 && unit === 'rame' ? 's' : ''} en circulation${rt}\nCliquer pour ${on ? 'masquer' : 'afficher'}`;
    main.setAttribute('aria-label', `Ligne ${l.name}, ${c.total} en circulation, ${on ? 'affichée' : 'masquée'}`);
  }
  const n = state.prefs.visible.size;
  document.getElementById('visibleCount').textContent = n ? `${n} affichée${n > 1 ? 's' : ''}` : 'aucune affichée';
  const f = state.prefs.favorites.size;
  document.getElementById('favShortcutNote').textContent = f ? `${f} ligne${f > 1 ? 's' : ''} à afficher` : 'Aucune ligne';
}

// ---------- Affichage des lignes sur la carte ----------
// Les tracés et arrêts d'une ligne ne sont chargés que la première fois qu'elle est affichée.
async function loadLayers(ids) {
  const todo = ids.filter((id) => !state.layers.has(id));
  if (!todo.length) return;
  todo.forEach((id) => state.layers.set(id, { lines: [], stations: [], loading: true }));
  const { paths, segments, signals, stations } = await fetch(`/api/shapes?routes=${todo.map(encodeURIComponent).join(',')}`).then((r) => r.json());

  for (const [key, pts] of Object.entries(segments)) {
    if (state.segments.has(key)) continue;
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot((pts[i][0] - pts[i - 1][0]) * 111.2, (pts[i][1] - pts[i - 1][1]) * 70.8));
    state.segments.set(key, { pts, cum, signals: signals?.[key] ?? [] });
  }

  for (const id of todo) {
    const l = state.lineById.get(id);
    const metro = l.mode === 'metro';
    const layer = state.layers.get(id);
    layer.lines = (paths[id] ?? []).map((path) => ({
      type: 'Feature',
      properties: { color: l.color, metro },
      geometry: { type: 'LineString', coordinates: path.map((p) => [p.lng, p.lat]) },
    }));
    // Quais : [identifiant, arrêt parent, lat, lng] ; le nom vient de l'arrêt parent
    layer.stations = (stations[id] ?? []).map(([quai, place, lat, lng]) => ({
      type: 'Feature',
      properties: { name: state.stops.get(place)?.name ?? '', place, mode: l.mode, quai },
      geometry: { type: 'Point', coordinates: [lng, lat] },
    }));
    layer.loading = false;
  }
}

let refreshTimer = null;
// Applique les choix du panneau à la carte. `fit` : cadre la carte sur les lignes affichées.
async function applyAll({ fit = false } = {}) {
  updateChips();
  await loadLayers([...state.prefs.visible]);
  const { visible, stations } = state.prefs; // relu après le chargement : les choix ont pu changer entre-temps

  const lines = [];
  const stops = [];
  for (const [id, layer] of state.layers) {
    if (!visible.has(id)) continue;
    lines.push(...layer.lines);
    if (stations) stops.push(...layer.stations);
  }
  state.map.getSource('lines').setData({ type: 'FeatureCollection', features: lines });
  state.map.getSource('stations').setData({ type: 'FeatureCollection', features: mergeMetroStations(stops) });
  for (const entry of state.markers.values()) applyVisibility(entry);

  if (fit && lines.length) {
    const bounds = new maplibregl.LngLatBounds();
    for (const f of lines) for (const c of f.geometry.coordinates) bounds.extend(c);
    // Cadre le réseau dans la partie de la carte qui n'est pas cachée par le panneau
    state.map.fitBounds(bounds, {
      padding: MOBILE.matches ? { top: 100, right: 20, bottom: 130, left: 20 } : { top: 40, right: 90, bottom: 40, left: 450 },
      animate: false,
    });
  }
  // Les véhicules des lignes nouvellement affichées arrivent sans attendre le prochain rafraîchissement
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, fit ? 0 : 250);
}

// Un seul picto M par station de métro (sinon un par ligne et par quai), au milieu de ses quais
function mergeMetroStations(features) {
  const metro = new Map();
  const rest = [];
  for (const f of features) {
    if (f.properties.mode !== 'metro') { rest.push(f); continue; }
    const g = metro.get(f.properties.place) ?? { f, lng: 0, lat: 0, n: 0 };
    g.lng += f.geometry.coordinates[0];
    g.lat += f.geometry.coordinates[1];
    g.n++;
    metro.set(f.properties.place, g);
  }
  for (const { f, lng, lat, n } of metro.values()) {
    rest.push({ ...f, geometry: { type: 'Point', coordinates: [lng / n, lat / n] } });
  }
  return rest;
}

function isVisible(v) {
  if (!state.prefs.visible.has(v.routeId)) return false;
  if (state.prefs.realtimeOnly && v.mode !== 'metro' && !v.realtime) return false;
  return true;
}

function applyVisibility(entry) {
  const show = isVisible(entry.data);
  if (show && !entry.shown) {
    entry.shown = true;
    entry.marker.setLngLat([entry.pos.lng, entry.pos.lat]).addTo(state.map);
  }
  if (!show && entry.shown) {
    entry.shown = false;
    entry.marker.remove();
    if (state.info.entryId === entry.data.id) state.info.close();
  }
}

// ---------- Recherche d'arrêt ----------
function setupSearch() {
  const input = document.getElementById('search');
  const list = document.getElementById('results');
  let items = [];
  let active = -1;

  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, k) => li.setAttribute('aria-selected', String(k === i)));
    list.children[i]?.scrollIntoView({ block: 'nearest' });
  };
  const choose = (stop) => {
    input.value = stop.name;
    close();
    input.blur();
    state.collapsePanelOnMobile();
    goToStop(stop);
  };

  input.addEventListener('input', () => {
    const q = normalize(input.value.trim());
    if (!q) return close();
    items = [...state.stops.values()]
      .filter((st) => normalize(st.name).includes(q))
      .sort((a, b) => normalize(a.name).indexOf(q) - normalize(b.name).indexOf(q) || a.name.localeCompare(b.name, 'fr'))
      .slice(0, 8);
    list.innerHTML = items.length
      ? items.map((st, i) => {
          const at = normalize(st.name).indexOf(q);
          const city = state.homonyms.has(st.name) && st.city ? `<span class="city">${st.city}</span>` : '';
          const name = `${st.name.slice(0, at)}<mark>${st.name.slice(at, at + q.length)}</mark>${st.name.slice(at + q.length)}${city}`;
          const lines = [...st.routes].map((id) => state.lineById.get(id));
          const badges = lines.slice(0, 5).map((l) => `<span style="background:${l.color};color:${l.textColor}">${l.name}</span>`).join('') +
            (lines.length > 5 ? `<span class="more">+${lines.length - 5}</span>` : '');
          return `<li role="option" id="opt${i}" aria-selected="false"><span class="name">${name}</span><span class="mini-badges">${badges}</span></li>`;
        }).join('')
      : '<li class="empty">Aucun arrêt trouvé</li>';
    [...list.querySelectorAll('li[role=option]')].forEach((li, i) => li.addEventListener('mousedown', (e) => { e.preventDefault(); choose(items[i]); }));
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    highlight(items.length ? 0 : -1);
  });

  input.addEventListener('keydown', (e) => {
    if (list.hidden || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight((active + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight((active - 1 + items.length) % items.length); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
  // Bouton rond : choisit l'arrêt surligné, ou place le curseur dans le champ.
  // Il ne prend pas le focus, sinon le champ perd le sien et la liste se ferme avant la validation.
  document.querySelector('.search-go').addEventListener('mousedown', (e) => e.preventDefault());
  document.getElementById('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!list.hidden && items.length) choose(items[Math.max(active, 0)]);
    else input.focus();
  });
}

function goToStop(stop) {
  state.map.easeTo({ center: [stop.lng, stop.lat], zoom: Math.max(state.map.getZoom(), 16) });
  openStation(stop, stop);
}

// ---------- Ma position ----------
function locateMe() {
  const btn = document.getElementById('locate');
  if (!navigator.geolocation) return alert('La géolocalisation n\'est pas disponible dans ce navigateur.');
  btn.classList.add('busy');
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      btn.classList.remove('busy');
      const me = { lat: coords.latitude, lng: coords.longitude };
      if (!state.meMarker) {
        const dot = document.createElement('div');
        dot.className = 'me';
        dot.title = 'Ma position';
        state.meMarker = new maplibregl.Marker({ element: dot });
      }
      state.meMarker.setLngLat([me.lng, me.lat]).addTo(state.map);

      // Arrêt le plus proche parmi les lignes affichées (toutes les lignes si aucune n'est affichée)
      const dist = (a) => Math.hypot((a.lat - me.lat) * 111.2, (a.lng - me.lng) * 70.8);
      const all = [...state.stops.values()];
      const shown = all.filter((st) => [...st.routes].some((id) => state.prefs.visible.has(id)));
      const nearest = (shown.length ? shown : all).sort((a, b) => dist(a) - dist(b))[0];
      if (!nearest || dist(nearest) > 3) {
        state.map.easeTo({ center: [me.lng, me.lat], zoom: 15 });
        return;
      }
      const bounds = new maplibregl.LngLatBounds([me.lng, me.lat], [me.lng, me.lat]).extend([nearest.lng, nearest.lat]);
      state.map.fitBounds(bounds, { padding: 120, maxZoom: 17 });
      state.collapsePanelOnMobile();
      openStation(nearest, nearest);
    },
    () => { btn.classList.remove('busy'); alert('Position indisponible : autorise la localisation pour ce site.'); },
    { enableHighAccuracy: true, timeout: 10000 },
  );
}

// ---------- Véhicules ----------
// Le serveur envoie, pour chaque véhicule des lignes affichées, ses prochains arrêts avec leurs horaires
// (corrigés des retards pour les bus). La position est recalculée à chaque image : les véhicules avancent en continu.
async function refresh() {
  let payload;
  try {
    const routes = [...state.prefs.visible].map(encodeURIComponent).join(',');
    payload = await fetch(`/api/vehicles?routes=${routes}`).then((r) => r.json());
  } catch {
    const st = document.getElementById('updated');
    st.classList.add('error');
    st.innerHTML = '<span class="dot"></span>Serveur injoignable, nouvel essai…';
    return;
  }
  state.clockOffset = payload.now - Date.now(); // écart d'horloge navigateur / serveur
  state.traffic = payload.traffic ?? {};
  state.trafficAt = payload.trafficAt;

  const seen = new Set();
  for (const v of payload.vehicles) {
    seen.add(v.id);
    const existing = state.markers.get(v.id);
    if (existing) { existing.data = v; styleMarker(existing); applyVisibility(existing); }
    else createMarker(v);
  }
  for (const [id, m] of state.markers) {
    if (!seen.has(id)) {
      m.marker.remove();
      state.markers.delete(id);
      if (state.info.entryId === id) state.info.close();
    }
  }
  state.counts = payload.counts;
  updateChips();

  const shown = payload.vehicles.length;
  const st = document.getElementById('updated');
  const rt = payload.realtimeAt
    ? `retards à ${new Date(payload.realtimeAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
    : 'retards indisponibles';
  st.classList.remove('error');
  st.innerHTML = `<span class="dot"></span>${shown} affiché${shown > 1 ? 's' : ''} sur ${payload.count} en circulation · ${rt}`;
}

const serverNow = () => Date.now() + (state.clockOffset ?? 0);

// Le métro a les mêmes heures d'arrivée et de départ dans les horaires : on lui donne un arrêt en station,
// centré sur l'heure prévue (il arrive un peu avant, repart un peu après, et reste à l'heure en moyenne).
// VAL : portes palières automatiques, arrêt court ; un peu plus long aux gares et aux correspondances M1/M2.
const METRO_DWELL_MS = 12000;
const METRO_HUB_DWELL_MS = 18000;

// Stations de métro desservies par plusieurs lignes de métro, ou situées à une gare
function isMetroHub(name) {
  if (!state.metroHubs) {
    const metroIds = new Set(state.lines.filter((x) => x.mode === 'metro').map((x) => x.id));
    const linesAt = new Map(); // nom de station -> lignes de métro qui la desservent
    for (const st of state.stops.values()) {
      for (const id of st.routes) {
        if (!metroIds.has(id)) continue;
        if (!linesAt.has(st.name)) linesAt.set(st.name, new Set());
        linesAt.get(st.name).add(id);
      }
    }
    state.metroHubs = new Set([...linesAt].filter(([n, ids]) => ids.size > 1 || /^Gare\b/i.test(n)).map(([n]) => n));
  }
  return state.metroHubs.has(name);
}

// Fraction de la distance parcourue après une fraction `x` du temps de trajet entre deux arrêts :
// le véhicule accélère en quittant l'arrêt, roule, puis freine pour s'arrêter au suivant (profil trapézoïdal).
// `accel`/`brake` : faux quand il ne s'arrête pas (arrêt supprimé traversé). `T` : durée du trajet (s).
function travelFraction(x, T, accel, brake, ramp) {
  const a = accel ? Math.min(0.4, ramp / Math.max(T, 1)) : 0;
  const b = brake ? Math.min(0.4, ramp / Math.max(T, 1)) : 0;
  const v = 1 / (1 - a / 2 - b / 2);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x < a) return (0.5 * v * x * x) / a;
  if (x <= 1 - b) return v * (x - a / 2);
  return 1 - (0.5 * v * (1 - x) * (1 - x)) / b;
}

// Position d'un véhicule à l'instant `now`, d'après sa liste d'arrêts (heures calculées par le serveur, voir liveTimes).
// `skip` : arrêt supprimé, que le véhicule traverse sans s'arrêter.
function positionAt(v, now) {
  const tl = v.timeline;
  const dwellAt = (s) => (v.mode !== 'metro' || s.skip ? 0 : isMetroHub(s.name) ? METRO_HUB_DWELL_MS : METRO_DWELL_MS);
  const pad = (s) => Math.max(0, dwellAt(s) - (s.dep - s.arr)) / 2;
  const arrOf = (s) => s.arr - pad(s);
  const depOf = (s) => s.dep + pad(s);
  const ramp = v.mode === 'metro' ? 12 : 8; // durée d'accélération et de freinage (s)
  // Prochain arrêt desservi après l'arrêt i (pour l'affichage : on ne s'arrête pas aux arrêts supprimés)
  const servedAfter = (i) => tl.slice(i + 1).find((s) => !s.skip) ?? tl[i + 1];
  for (let i = 0; i < tl.length; i++) {
    const a = tl[i];
    const b = tl[i + 1];
    if ((now <= depOf(a) && !a.skip) || !b) {
      const next = b && servedAfter(i);
      return { lat: a.lat, lng: a.lng, heading: b ? bearing(a, b) : null, stopped: true, from: a, to: next, eta: next ? arrOf(next) - now : null, leaves: depOf(a) };
    }
    if (now < arrOf(b)) {
      const T = Math.max(1, arrOf(b) - depOf(a));
      const x = (now - depOf(a)) / T;
      const key = `${a.stopId}|${b.stopId}`;
      const seg = state.segments.get(key);
      // Bus : ralentit aux feux, aux stops, dans les virages et les bouchons (motion.js). Métro : site propre, profil simple.
      const k = v.mode === 'metro'
        ? travelFraction(x, T / 1000, !a.skip, !b.skip, ramp)
        : roadFraction({
          key, pts: seg?.pts ?? [[a.lat, a.lng], [b.lat, b.lng]], signals: seg?.signals,
          traffic: state.traffic[key], version: state.trafficAt,
        }, x, T / 1000, !a.skip, !b.skip);
      const next = servedAfter(i);
      const at = seg ? alongRoad(seg, k) : { lat: a.lat + (b.lat - a.lat) * k, lng: a.lng + (b.lng - a.lng) * k, heading: bearing(a, b) };
      return { ...at, stopped: false, from: a, to: next, eta: arrOf(next) - now };
    }
  }
  const last = tl.at(-1);
  return { lat: last.lat, lng: last.lng, heading: null, stopped: true, from: last, to: null, eta: null };
}

// Point situé à la fraction `k` de la longueur du tracé routier, et direction de la rue à cet endroit
function alongRoad({ pts, cum }, k) {
  const target = k * cum.at(-1);
  let i = 1;
  while (i < cum.length - 1 && cum[i] < target) i++;
  const p = pts[i - 1];
  const q = pts[i] ?? p;
  const f = cum[i] > cum[i - 1] ? (target - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
  return {
    lat: p[0] + (q[0] - p[0]) * f,
    lng: p[1] + (q[1] - p[1]) * f,
    heading: bearing({ lat: p[0], lng: p[1] }, { lat: q[0], lng: q[1] }),
  };
}

function bearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

// Les véhicules avancent de quelques mètres par seconde : 20 mises à jour par seconde suffisent
// (au lieu de 60 à 120 sur un écran de téléphone), et seulement pour ceux à l'écran. Économise la batterie.
// Une fois par seconde, tous les véhicules sont recalculés : un véhicule hors champ qui y entre n'a pas de retard.
const FRAME_MS = 50;
const FULL_PASS_MS = 1000;
let lastFrame = 0;
let lastFullPass = 0;

function frame(time) {
  requestAnimationFrame(frame);
  if (time - lastFrame < FRAME_MS) return;
  lastFrame = time;
  const full = time - lastFullPass >= FULL_PASS_MS;
  if (full) lastFullPass = time;
  const now = serverNow();
  // Zone visible, élargie d'un quart de chaque côté pour que les véhicules qui entrent soient déjà à leur place
  const b = state.map.getBounds();
  const dLat = (b.getNorth() - b.getSouth()) / 4;
  const dLng = (b.getEast() - b.getWest()) / 4;
  const south = b.getSouth() - dLat, north = b.getNorth() + dLat, west = b.getWest() - dLng, east = b.getEast() + dLng;
  for (const entry of state.markers.values()) {
    if (!entry.shown) continue;
    const followed = state.info.entryId === entry.data.id;
    const { lat, lng } = entry.pos;
    if (!full && !followed && (lat < south || lat > north || lng < west || lng > east)) continue;
    const p = positionAt(entry.data, now);
    entry.pos = p;
    entry.marker.setLngLat([p.lng, p.lat]);
    if (state.info.entryId === entry.data.id) state.info.popup.setLngLat([p.lng, p.lat]);
    if (p.stopped !== entry.stopped) { entry.stopped = p.stopped; entry.el.classList.toggle('stopped', p.stopped); }
    if (p.heading != null && Math.abs(p.heading - (entry.heading ?? -999)) > 0.5) {
      entry.heading = p.heading;
      entry.arrow.style.display = '';
      entry.arrow.style.transform = `rotate(${p.heading}deg)`;
    } else if (p.heading == null && entry.heading != null) {
      entry.heading = null;
      entry.arrow.style.display = 'none';
    }
  }
}

function createMarker(v) {
  // MapLibre positionne le conteneur avec `transform` : le style du véhicule va sur un élément intérieur
  const wrap = document.createElement('div');
  wrap.className = 'veh';
  const el = document.createElement('div');
  el.innerHTML = `<span class="arrow"></span><span class="lbl"></span>`;
  wrap.append(el);
  const p = positionAt(v, serverNow());
  const marker = new maplibregl.Marker({ element: wrap });
  const entry = { marker, el, arrow: el.querySelector('.arrow'), data: v, pos: p, shown: false, stopped: null, heading: null };
  wrap.addEventListener('click', (e) => { e.stopPropagation(); openInfo(entry); });
  state.markers.set(v.id, entry);
  styleMarker(entry);
  applyVisibility(entry);
}

function styleMarker({ el, data: v }) {
  el.className = `train ${v.mode}` + (v.mode !== 'metro' && !v.realtime ? ' theo' : '');
  el.style.background = v.color;
  el.style.color = v.textColor;
  el.style.setProperty('--c', v.color);
  el.querySelector('.lbl').textContent = v.line;
}

// ---------- Infobulle ----------
function fmt(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

function delayHtml(v) {
  if (v.mode === 'metro') return '<div class="muted" style="margin-top:6px">Position estimée (horaires théoriques)</div>';
  if (!v.realtime) return '<div class="muted" style="margin-top:6px">Pas de donnée temps réel : horaire théorique</div>';
  const min = Math.round(v.delay / 60);
  if (min >= 1) return `<span class="delay-late">Retard : ${min} min</span>`;
  if (min <= -1) return `<span class="delay-ok">En avance : ${-min} min</span>`;
  return '<span class="delay-ok">À l\'heure</span>';
}

function popupHtml(entry) {
  const v = entry.data;
  const now = serverNow();
  const p = positionAt(v, now);
  const where = p.stopped
    ? `${v.mode === 'metro' ? 'À quai à' : 'À l\'arrêt'} <b>${p.from.name}</b>${p.to ? `<br>Départ dans ${fmt(p.leaves - now)}` : '<br>Terminus'}`
    : `Entre ${p.from.name} et <b>${p.to.name}</b><br>Arrivée dans ${fmt(p.eta)}`;
  return `<div class="popup">
    <div class="head"><span class="badge" style="background:${v.color};color:${v.textColor}">${v.line}</span><b>${v.headsign}</b></div>
    <div class="where">${where}</div>${delayHtml(v)}
    <a class="go3d" href="${link3d(v.line, v.id)}">🎥 Suivre ${v.mode === 'metro' ? 'cette rame' : 'ce bus'} en 3D</a></div>`;
}

// Lien vers la vue 3D : une ligne, et éventuellement le véhicule à suivre
const link3d = (line, tripId) => `/3d.html?ligne=${encodeURIComponent(line)}${tripId ? `&bus=${encodeURIComponent(tripId)}` : ''}`;

function openInfo(entry) {
  state.station = null;
  state.info.entryId = entry.data.id;
  state.info.show(entry.pos, popupHtml(entry), 18);
}

function updateTimers() {
  if (!state.info.isOpen) return;
  if (state.station) {
    // Horaires rechargés toutes les 30 s (retards mis à jour), compte à rebours recalculé chaque seconde
    if (Date.now() - state.station.fetchedAt > 30000) loadStation();
    else state.info.setContent(stationHtml());
    return;
  }
  const id = state.info.entryId;
  const entry = id && state.markers.get(id);
  if (entry) state.info.setContent(popupHtml(entry));
}

// ---------- Prochains passages à un arrêt ----------
// `stop` : { name, place } (place = arrêt parent) ; `where` : position { lat, lng } ;
// `quai` : un seul quai (un côté de la rue), sinon tous les quais de l'arrêt
async function openStation(stop, where, quai = null) {
  state.info.entryId = null;
  state.station = { name: stop.name, place: stop.place, quai, data: null, fetchedAt: Date.now() };
  state.info.show(where, `<div class="popup station">${stationTitle()}<span class="muted">Chargement des horaires…</span></div>`, 8);
  await loadStation();
}

// Nom de l'arrêt, avec sa commune quand un autre arrêt porte le même nom
function stationTitle() {
  const { name, place } = state.station;
  const city = state.homonyms.has(name) ? state.stops.get(place)?.city : '';
  return `<div class="st-name">${name}${city ? `<span class="st-city">${city}</span>` : ''}</div>`;
}

async function loadStation() {
  const st = state.station;
  if (!st) return;
  st.fetchedAt = Date.now();
  try {
    const params = new URLSearchParams({ stop: st.name });
    if (st.place) params.set('place', st.place);
    if (st.quai) params.set('quai', st.quai);
    st.data = await fetch(`/api/departures?${params}`).then((r) => r.json());
  } catch {
    st.data = null;
  }
  if (state.station === st && state.info.isOpen) {
    const first = !st.shown;
    st.shown = true;
    state.info.setContent(stationHtml());
    if (first) state.info.keepVisible(); // la bulle a grandi avec les horaires
  }
}

function waitText(ms) {
  const min = Math.floor(ms / 60000);
  if (ms < 60000) return 'à l\'approche';
  if (min < 60) return `${min} min`;
  return new Date(serverNow() + ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

function stationHtml() {
  const { data } = state.station;
  if (!data) return `<div class="popup station">${stationTitle()}<span class="muted">Horaires indisponibles.</span></div>`;
  const now = serverNow();
  const deps = data.departures.filter((d) => d.time > now - 30000);
  if (!deps.length) {
    return `<div class="popup station">${stationTitle()}<span class="muted">Aucun passage dans les 90 prochaines minutes.</span></div>`;
  }

  // Regroupe par ligne (dans l'ordre du panneau) puis par direction
  const order = state.lines.map((l) => l.id);
  const groups = new Map();
  for (const d of deps) {
    const key = `${d.routeId}|${d.terminus ? '' : d.headsign}`;
    if (!groups.has(key)) groups.set(key, { ...d, items: [] });
    groups.get(key).items.push(d);
  }
  const rows = [...groups.values()]
    .sort((a, b) => order.indexOf(a.routeId) - order.indexOf(b.routeId) || a.items[0].time - b.items[0].time)
    .map((g) => {
      const times = g.items.map((d) => {
        const clock = new Date(d.time).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
        const late = d.realtime && d.delay >= 60 ? ` (retard ${Math.round(d.delay / 60)} min)` : '';
        const tip = `${clock}${late} · ${d.realtime ? 'temps réel' : 'horaire théorique'}`;
        return `<span class="dep ${d.realtime ? 'rt' : 'th'}${d.time - now < 60000 ? ' now' : ''}" title="${tip}">${waitText(d.time - now)}</span>`;
      }).join('');
      const dir = g.terminus ? '<span class="muted">Terminus, descente</span>' : `→ ${g.headsign}`;
      // Le prochain véhicule de cette ligne déjà parti de son terminus : on peut le suivre en 3D
      const next = g.items.find((d) => d.running);
      const unit = g.mode === 'metro' ? 'cette rame' : 'ce bus';
      const follow = next
        ? `<a class="follow" href="${link3d(g.line, next.tripId)}" title="Suivre ${unit} en 3D (arrive dans ${waitText(next.time - now)})" aria-label="Suivre ${unit} en 3D">
            <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M12 2.5l7.5 18.5-7.5-4-7.5 4z" fill="currentColor"/></svg><span>Suivre</span></a>`
        : '';
      return `<tr><td><span class="badge" style="background:${g.color};color:${g.textColor}">${g.line}</span></td>
        <td class="dir">${dir}</td><td class="times">${times}</td><td class="act">${follow}</td></tr>`;
    }).join('');

  return `<div class="popup station">
    ${stationTitle()}
    <table>${rows}</table>
    <div class="foot">Vert : temps réel · gris : horaire théorique · survoler un horaire pour l'heure exacte</div>
  </div>`;
}
