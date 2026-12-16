// Fond de carte épuré (tuiles OpenFreeMap / OpenStreetMap) : crème, verts doux, routes blanches, aucun commerce.
const C = {
  land: '#f4f0e6',
  green: '#d3e8bd',
  wood: '#c9e2b0',
  water: '#b8daee',
  waterText: '#5f8fae',
  building: '#e7e1d4',
  buildingLine: '#dbd3c3',
  road: '#ffffff',
  casing: '#e3dccd',
  motorwayFar: '#cbc4b6',
  motorwayCasing: '#d3ccbd',
  rail: '#d5cfc2',
  border: '#c79ac4',
  text: '#2a2a2a',
  textSoft: '#7d776c',
  halo: '#f4f0e6',
};
const REGULAR = ['Noto Sans Regular'];
const BOLD = ['Noto Sans Bold'];
const NAME = ['coalesce', ['get', 'name:fr'], ['get', 'name:latin'], ['get', 'name']];
const CLASS = ['get', 'class'];
const ROADS = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'];

// Largeur des routes selon leur importance : [zoom 10, zoom 13, zoom 18]
const WIDTHS = {
  motorway: [1.6, 3, 22], trunk: [1.2, 2.6, 20], primary: [0.9, 2.4, 18], secondary: [0.6, 2, 16],
  tertiary: [0.4, 1.6, 15], minor: [0, 0.8, 12], service: [0, 0, 6],
};
function roadWidth(extra = 0) {
  const at = (i) => ['match', CLASS, ...Object.entries(WIDTHS).flatMap(([k, w]) => [k, w[i] ? w[i] + extra : 0]), 0];
  return ['interpolate', ['exponential', 1.4], ['zoom'], 10, at(0), 13, at(1), 18, at(2)];
}
const roadFilter = (brunnel) => ['all',
  ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
  ['match', CLASS, ROADS, true, false],
  brunnel === 'tunnel' ? ['==', ['get', 'brunnel'], 'tunnel'] : ['!=', ['get', 'brunnel'], 'tunnel'],
];

// « A 22 » → « A22 »
const REF = ['case', ['==', ['slice', ['get', 'ref'], 1, 2], ' '],
  ['concat', ['slice', ['get', 'ref'], 0, 1], ['slice', ['get', 'ref'], 2]], ['get', 'ref']];
const SHIELD = ['match', ['slice', ['get', 'ref'], 0, 1], 'E', 'shield-green', ['A', 'N'], 'shield-red', ''];

export function mapStyle() {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: { omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': C.land } },
      { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: { 'fill-color': C.green } },
      {
        id: 'landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover',
        filter: ['match', CLASS, ['wood', 'grass', 'farmland', 'wetland'], true, false],
        paint: { 'fill-color': ['match', CLASS, 'wood', C.wood, C.green], 'fill-opacity': ['match', CLASS, 'farmland', 0.45, 1] },
      },
      {
        id: 'landuse-green', type: 'fill', source: 'omt', 'source-layer': 'landuse',
        filter: ['match', CLASS, ['pitch', 'cemetery', 'park', 'playground', 'garden'], true, false],
        paint: { 'fill-color': C.green },
      },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', filter: ['!=', ['get', 'brunnel'], 'tunnel'], paint: { 'fill-color': C.water } },
      {
        id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', filter: ['!=', ['get', 'brunnel'], 'tunnel'],
        paint: { 'line-color': C.water, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 16, 3] },
      },
      {
        id: 'building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 14,
        paint: {
          'fill-color': C.building, 'fill-outline-color': C.buildingLine,
          'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, 1],
        },
      },
      {
        id: 'rail', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 11,
        filter: ['all', ['==', CLASS, 'rail'], ['!=', ['get', 'brunnel'], 'tunnel']],
        paint: { 'line-color': C.rail, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 1.6] },
      },
      {
        id: 'road-casing', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12,
        filter: roadFilter(), layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['match', CLASS, ['motorway', 'trunk'], C.motorwayCasing, C.casing], 'line-width': roadWidth(1.6) },
      },
      {
        id: 'road', type: 'line', source: 'omt', 'source-layer': 'transportation',
        filter: roadFilter(), layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['interpolate', ['linear'], ['zoom'], 11, ['match', CLASS, ['motorway', 'trunk'], C.motorwayFar, C.road], 13, C.road],
          'line-width': roadWidth(),
        },
      },
      {
        id: 'boundary', type: 'line', source: 'omt', 'source-layer': 'boundary',
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': C.border, 'line-width': 1.4, 'line-dasharray': [3, 2] },
      },

      // ---------- Textes ----------
      {
        id: 'label-water', type: 'symbol', source: 'omt', 'source-layer': 'waterway', minzoom: 12,
        layout: { 'symbol-placement': 'line', 'text-field': NAME, 'text-font': REGULAR, 'text-size': 11, 'text-letter-spacing': 0.05 },
        paint: { 'text-color': C.waterText, 'text-halo-color': C.halo, 'text-halo-width': 1.2 },
      },
      {
        id: 'label-street', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 14,
        filter: ['match', CLASS, ['primary', 'secondary', 'tertiary', 'minor', 'trunk'], true, false],
        layout: {
          'symbol-placement': 'line', 'text-field': NAME, 'text-font': BOLD, 'text-transform': 'uppercase',
          'text-letter-spacing': 0.12, 'text-size': ['interpolate', ['linear'], ['zoom'], 14, 9, 17, 11.5],
          'text-max-angle': 30, 'symbol-spacing': 320,
        },
        paint: { 'text-color': C.textSoft, 'text-halo-color': C.halo, 'text-halo-width': 1.5 },
      },
      {
        id: 'label-shield', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 9,
        filter: ['all', ['has', 'ref'], ['<=', ['coalesce', ['get', 'ref_length'], 99], 6],
          ['match', ['slice', ['get', 'ref'], 0, 1], ['A', 'E', 'N'], true, false]],
        layout: {
          'symbol-placement': ['step', ['zoom'], 'point', 11, 'line'], 'symbol-spacing': 400,
          'icon-image': SHIELD, 'icon-text-fit': 'both', 'icon-text-fit-padding': [2, 4, 1, 4],
          'icon-rotation-alignment': 'viewport', 'text-rotation-alignment': 'viewport',
          'text-field': REF, 'text-font': BOLD, 'text-size': 10.5,
        },
        paint: { 'text-color': '#ffffff' },
      },
      {
        id: 'place-quarter', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 13,
        filter: ['match', CLASS, ['suburb', 'quarter', 'neighbourhood'], true, false],
        layout: { 'text-field': NAME, 'text-font': BOLD, 'text-transform': 'uppercase', 'text-letter-spacing': 0.15, 'text-size': 12, 'text-max-width': 10 },
        paint: { 'text-color': C.textSoft, 'text-halo-color': C.halo, 'text-halo-width': 1.5 },
      },
      {
        id: 'place-village', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 10,
        filter: ['match', CLASS, ['village', 'town'], true, false],
        layout: { 'text-field': NAME, 'text-font': REGULAR, 'text-size': ['interpolate', ['linear'], ['zoom'], 10, 12, 14, 16], 'text-max-width': 8 },
        paint: { 'text-color': C.text, 'text-halo-color': C.halo, 'text-halo-width': 1.5 },
      },
      {
        id: 'place-city', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 6,
        filter: ['==', CLASS, 'city'],
        layout: { 'text-field': NAME, 'text-font': BOLD, 'text-size': ['interpolate', ['linear'], ['zoom'], 8, 14, 13, 22], 'text-max-width': 8 },
        paint: { 'text-color': C.text, 'text-halo-color': C.halo, 'text-halo-width': 1.8 },
      },
    ],
  };
}

// Pictos des arrêts, comme dans l'appli Ilévia : carré noir arrondi, liseré blanc, lettre blanche.
export function addStopIcons(map) {
  const r = 2, s = 26 * r;
  const draw = (id, paint) => {
    const ctx = Object.assign(document.createElement('canvas'), { width: s, height: s }).getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.roundRect(0, 0, s, s, 8 * r); ctx.fill();
    ctx.fillStyle = '#1f1f23';
    ctx.beginPath(); ctx.roundRect(2 * r, 2 * r, s - 4 * r, s - 4 * r, 6.5 * r); ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    paint(ctx);
    map.addImage(id, ctx.getImageData(0, 0, s, s), { pixelRatio: r });
  };
  const font = (style = '') => `${style} 900 ${15.5 * r}px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`;
  draw('stop-metro', (ctx) => { ctx.font = font(); ctx.fillText('M', 13 * r, 13.8 * r); });
  draw('stop-tram', (ctx) => { ctx.font = font('italic'); ctx.fillText('T', 13 * r, 13.8 * r); });
  draw('stop-bus', (ctx) => {
    ctx.font = font();
    ctx.fillText('B', 14.2 * r, 13.8 * r);
    ctx.beginPath(); // petite flèche du logo bus, à gauche du B
    ctx.moveTo(6.3 * r, 10.3 * r); ctx.lineTo(9 * r, 13 * r); ctx.lineTo(6.3 * r, 15.7 * r);
    ctx.closePath(); ctx.fill();
  });
}

// Cartouches des routes (A22 rouge, E17 vert), dessinés ici : le style n'utilise aucune planche d'icônes.
export function addShieldImages(map) {
  const colors = { 'shield-red': '#d7261e', 'shield-green': '#1d8a4d' };
  for (const id of Object.keys(colors)) {
    const r = 2, w = 24 * r, h = 20 * r;
    const ctx = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.roundRect(0, 0, w, h, 6 * r); ctx.fill();
    ctx.fillStyle = colors[id];
    ctx.beginPath(); ctx.roundRect(1.5 * r, 1.5 * r, w - 3 * r, h - 3 * r, 4.5 * r); ctx.fill();
    map.addImage(id, ctx.getImageData(0, 0, w, h), {
      pixelRatio: r, stretchX: [[8 * r, 16 * r]], stretchY: [[8 * r, 12 * r]], content: [4 * r, 3 * r, 20 * r, 17 * r],
    });
  }
}
