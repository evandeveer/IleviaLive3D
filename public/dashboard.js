// Tableau de bord de la vue 3D : mini-carte, prochains arrêts, correspondances et annonces.
import { currentVehicles } from '/env3d.js';

const MINI_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const fc = (features) => ({ type: 'FeatureCollection', features });
const hhmm = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const inMin = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 45) return 'à l\'approche';
  return `${Math.round(s / 60)} min`;
};
const badge = (l) => `<span class="badge" style="background:${l.color};color:${l.textColor}">${esc(l.line ?? l.name)}</span>`;

export function createDashboard({ maplibregl, serverNow, onPickVehicle }) {
  const el = (id) => document.getElementById(id);
  const state = {
    routeId: null, followedId: null, color: '#888',
    stopsKey: '', nextIdx: -1, lastListAt: 0,
    corrStop: null, corrAt: 0, announced: null,
    voice: false, lastMini: 0, miniReady: false,
  };

  // ---------- Mini-carte (vue de dessus, orientée dans le sens de la marche) ----------
  const mini = new maplibregl.Map({
    container: 'minimap', style: MINI_STYLE, center: [3.063, 50.637], zoom: 14.5,
    interactive: false, attributionControl: false,
  });
  if (location.hostname === 'localhost') window.mini3d = mini; // pour le débogage en local
  mini.on('style.load', () => {
    // Fond très épuré : on retire noms de rues et points d'intérêt
    for (const l of mini.getStyle().layers) if (l.type === 'symbol') mini.setLayoutProperty(l.id, 'visibility', 'none');
    mini.addSource('route', { type: 'geojson', data: fc([]) });
    mini.addSource('stops', { type: 'geojson', data: fc([]) });
    mini.addSource('vehicles', { type: 'geojson', data: fc([]) });
    mini.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-opacity': 0.8 } });
    mini.addLayer({ id: 'stops', type: 'circle', source: 'stops', paint: { 'circle-radius': 3, 'circle-color': '#fff', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2 } });
    mini.addLayer({
      id: 'vehicles', type: 'circle', source: 'vehicles',
      paint: {
        'circle-radius': ['case', ['get', 'same'], 7, 5], 'circle-color': ['get', 'color'],
        'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5,
      },
    });
    mini.addLayer({
      id: 'vehicle-labels', type: 'symbol', source: 'vehicles', filter: ['get', 'same'],
      layout: { 'text-field': ['get', 'line'], 'text-font': ['Noto Sans Bold'], 'text-size': 9, 'text-allow-overlap': true },
      paint: { 'text-color': ['get', 'textColor'] },
    });
    // Un clic sur un bus de la mini-carte (agrandie) le fait suivre
    mini.on('click', 'vehicles', (e) => {
      const f = e.features?.[0];
      if (f) onPickVehicle(f.properties.id, f.properties.routeId);
    });
    mini.on('mouseenter', 'vehicles', () => { mini.getCanvas().style.cursor = 'pointer'; });
    mini.on('mouseleave', 'vehicles', () => { mini.getCanvas().style.cursor = ''; });
    state.miniReady = true;
  });

  const miniBox = el('minimapBox');
  el('minimapToggle').onclick = () => {
    const big = miniBox.classList.toggle('big');
    el('minimapToggle').title = big ? 'Réduire la mini-carte' : 'Agrandir la mini-carte (cliquer un bus pour le suivre)';
    // Agrandie : on peut cliquer les bus ; on attend la fin de l'animation CSS pour redimensionner
    setTimeout(() => mini.resize(), 260);
  };

  // ---------- Panneau des arrêts (repliable sur petit écran) ----------
  const panel = el('stopsPanel');
  el('stopsToggle').onclick = () => panel.classList.toggle('open');

  // ---------- Voix ----------
  // Annonces vocales retirées (bouton supprimé) : seul le bandeau « Prochain arrêt » reste
  function speak(text) {
    if (!state.voice) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'fr-FR';
    u.rate = 1.0;
    speechSynthesis.speak(u);
  }

  function announce(text, spoken) {
    const box = el('announce');
    box.innerHTML = text;
    box.hidden = false;
    box.classList.remove('show');
    void box.offsetWidth; // relance l'animation
    box.classList.add('show');
    clearTimeout(announce.timer);
    announce.timer = setTimeout(() => { box.hidden = true; }, 7000);
    speak(spoken);
  }

  // ---------- Correspondances ----------
  async function loadConnections(stopName) {
    state.corrStop = stopName;
    state.corrAt = Date.now();
    const box = el('connections');
    try {
      const res = await fetch(`/api/departures?stop=${encodeURIComponent(stopName)}`);
      if (!res.ok) throw new Error();
      const { departures } = await res.json();
      if (state.corrStop !== stopName) return;
      // Une entrée par ligne et par direction, hors la ligne suivie, la plus proche d'abord
      const seen = new Set();
      const items = [];
      for (const d of departures) {
        if (d.routeId === state.routeId || d.terminus) continue;
        const key = `${d.routeId}|${d.headsign}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(d);
      }
      el('connTitle').textContent = `Correspondances à ${stopName}`;
      box.innerHTML = items.length
        ? items.slice(0, 8).map((d) => `<li>${badge(d)}<span class="dest">${esc(d.headsign)}</span><span class="when ${d.realtime ? 'rt' : ''}">${inMin(d.time - serverNow())}</span></li>`).join('')
        : '<li class="none">Aucune correspondance dans l\'heure</li>';
    } catch {
      box.innerHTML = '<li class="none">Correspondances indisponibles</li>';
    }
  }

  // ---------- Mise à jour (appelée ~7 fois par seconde) ----------
  // info : { mode, routeId, followedId, line, color, stops: [{ name, arr? }], next, atStop, distToNext, pos, bearing, coords }
  function update(info) {
    const now = serverNow();
    state.routeId = info.routeId;
    state.followedId = info.followedId;

    // Nouveau trajet : tracé de la mini-carte
    const key = `${info.routeId}|${info.stops.length}|${info.stops[0]?.name}|${info.stops.at(-1)?.name}`;
    if (key !== state.stopsKey && state.miniReady) {
      state.stopsKey = key;
      state.nextIdx = -1;
      state.announced = null;
      mini.getSource('route').setData(fc([{ type: 'Feature', properties: { color: info.color }, geometry: { type: 'LineString', coordinates: info.coords } }]));
      mini.getSource('stops').setData(fc(info.stopPoints.map((p) => ({ type: 'Feature', properties: { color: info.color }, geometry: { type: 'Point', coordinates: p } }))));
    }

    // Mini-carte : suit le bus, orientée dans son sens de marche
    if (state.miniReady && now - state.lastMini > 140) {
      state.lastMini = now;
      const big = miniBox.classList.contains('big');
      mini.easeTo({ center: info.pos, bearing: big ? 0 : info.bearing, zoom: big ? 13.2 : 15, duration: 150, easing: (t) => t });
      mini.getSource('vehicles').setData(fc(currentVehicles().map((v) => ({
        type: 'Feature',
        properties: { id: v.id, routeId: v.routeId, line: v.line, color: v.color, textColor: v.textColor, same: v.routeId === info.routeId },
        geometry: { type: 'Point', coordinates: v.p },
      }))));
      el('minimapBus').style.transform = `translate(-50%, -50%) rotate(${big ? info.bearing : 0}deg)`;
    }

    // Liste des arrêts : reconstruite quand le prochain arrêt change, ou toutes les 5 s pour les horaires
    const n = info.stops.length;
    if (info.next !== state.nextIdx || info.atStop !== state.atStop || now - state.lastListAt > 5000) {
      const changed = info.next !== state.nextIdx;
      state.nextIdx = info.next;
      state.atStop = info.atStop;
      state.lastListAt = now;
      const done = Math.max(0, info.atStop ? info.next : info.next - 1);
      el('progressFill').style.width = `${(100 * done) / Math.max(1, n - 1)}%`;
      el('progressText').textContent = `Arrêt ${done + 1} / ${n}`;
      const from = Math.max(0, info.next - 1);
      el('stopList').innerHTML = info.stops.slice(from, from + 7).map((st, j) => {
        const i = from + j;
        const cls = i < info.next ? 'passed' : i === info.next ? (info.atStop ? 'here' : 'next') : '';
        const when = i === info.next && info.atStop ? 'à quai' : i >= info.next ? inMin(st.arr - now) : '';
        const time = st.arr ? `<span class="t">${hhmm(st.arr)}</span><span class="in">${when}</span>` : '';
        return `<li class="${cls}"><span class="dot"></span><span class="name">${esc(st.name)}</span>${time}</li>`;
      }).join('') + (from + 7 < n ? `<li class="more">… puis ${n - from - 7} arrêts jusqu'à ${esc(info.stops.at(-1).name)}</li>` : '');
      if (changed && info.stops[info.next]) loadConnections(info.stops[info.next].name);
    }
    if (state.corrStop && now - state.corrAt > 30_000) loadConnections(state.corrStop);

    // Annonce à 150 m de l'arrêt (une seule fois par arrêt)
    const target = info.stops[info.next];
    const annKey = `${key}|${info.next}`;
    if (target && !info.atStop && info.distToNext < 150 && state.announced !== annKey) {
      state.announced = annKey;
      const last = info.next === n - 1;
      announce(
        `<span class="small">${last ? 'Terminus' : 'Prochain arrêt'}</span><strong>${esc(target.name)}</strong>`,
        last ? `Terminus, ${target.name}. Tout le monde descend.` : `Prochain arrêt : ${target.name}.`,
      );
    }
  }

  return { update, resize: () => mini.resize() };
}
