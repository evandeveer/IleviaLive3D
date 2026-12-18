// Avancement d'un bus sur le tronçon entre deux arrêts, à l'intérieur du temps de trajet donné par les horaires.
// Les heures de départ et d'arrivée ne changent pas : on répartit seulement le temps entre les deux selon les
// endroits où un bus en perd (démarrage et freinage aux arrêts, feux, stops, virages) au lieu de le faire avancer
// à allure régulière. Partagé par la carte (app.js) et le serveur (véhicules autour de la vue 3D).
// Ilévia ne publie pas l'état des feux : c'est le temps perdu en moyenne qui est réparti, pas un arrêt certain.

const BIN_M = 5; // le tronçon est découpé en cases de 5 m
// Temps perdu en moyenne (s) par type : feu de carrefour (rouge environ une fois sur deux, une vingtaine de
// secondes, plus freinage et redémarrage), feu piéton (plus souvent vert), stop (le bus marque l'arrêt).
const DELAY_S = [9, 4, 4];
const WAIT_SHARE = 0.5;        // part de ce temps passée à l'arrêt devant le feu, le reste en freinage / redémarrage
const LINE_OFFSET_M = 8;       // la ligne d'arrêt est quelques mètres avant le feu, souvent placé au carrefour
const BEFORE_M = 30, AFTER_M = 25;
const RAMP_S = 4, RAMP_M = 35; // démarrage et arrivée à un arrêt
const TURN_DEG = 35;           // virage : le cap change de plus de 35° sur 20 m
const TURN_S_PER_M = 0.1;      // environ 16 km/h au lieu de 30 dans un virage serré
const MAX_SHARE = 0.6;         // les ralentissements ne prennent jamais plus de 60 % du temps de trajet
// Feux et virages ne comptent que si l'horaire laisse le temps de s'y arrêter sans dépasser 50 km/h entre deux :
// un trajet rapide veut dire que le bus a eu les feux au vert.
const CRUISE_MAX = 50 / 3.6;

const meters = (a, b) => Math.hypot((b[1] - a[1]) * 70_800, (b[0] - a[0]) * 111_320); // [lat, lng]
const heading = (a, b) => (Math.atan2((b[1] - a[1]) * 70.8, (b[0] - a[0]) * 111.2) * 180) / Math.PI;
const turn = (h1, h2) => Math.abs((((h2 - h1) % 360) + 540) % 360 - 180);

// Temps perdu dans chaque case du tronçon (indépendant de la durée du trajet).
// `traffic` : bouchons en cours (HERE) [[début (m), fin (m), secondes perdues par mètre], ...]
function lossProfile(pts, signals, traffic, accel, brake) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + meters(pts[i - 1], pts[i]));
  const L = Math.max(1, cum.at(-1));
  const n = Math.max(1, Math.ceil(L / BIN_M));
  const ramps = new Float64Array(n); // démarrage et freinage aux arrêts : toujours
  const loss = new Float64Array(n);  // feux, stops, virages : selon le temps laissé par l'horaire
  const binOf = (m) => Math.min(n - 1, Math.max(0, Math.floor(m / BIN_M)));
  // Répartit `total` secondes de `from` à `to` (m), en croissant (up), décroissant (down) ou à plat
  const spread = (from, to, total, shape, into = loss) => {
    from = Math.max(0, from);
    to = Math.min(L, to);
    if (to - from < BIN_M) { into[binOf((from + to) / 2)] += total; return; }
    const i0 = binOf(from), i1 = binOf(to);
    const w = [];
    for (let i = i0; i <= i1; i++) {
      const u = (i - i0 + 0.5) / (i1 - i0 + 1);
      w.push(shape === 'up' ? u : shape === 'down' ? 1 - u : 1);
    }
    const sum = w.reduce((s, x) => s + x, 0);
    w.forEach((x, j) => { into[i0 + j] += (total * x) / sum; });
  };

  if (accel) spread(0, RAMP_M, RAMP_S, 'down', ramps);
  if (brake) spread(L - RAMP_M, L, RAMP_S, 'up', ramps);
  for (const [at, kind] of signals ?? []) {
    const d = DELAY_S[kind] ?? 0;
    const line = Math.max(0, at - LINE_OFFSET_M);
    loss[binOf(line)] += d * WAIT_SHARE;
    spread(line - BEFORE_M, line, (d * (1 - WAIT_SHARE)) / 2, 'up');
    spread(line, line + AFTER_M, (d * (1 - WAIT_SHARE)) / 2, 'down');
  }
  // Bouchons : le bus y avance à la vitesse du trafic, là où il est ralenti et pas ailleurs
  for (const [from, to, perM] of traffic ?? []) spread(from, to, (to - from) * perM, 'flat');

  // Virages : cap de la route au milieu de chaque case, comparé 10 m avant et 10 m après
  const caps = new Float64Array(n);
  let v = 1;
  for (let i = 0; i < n; i++) {
    const m = Math.min(L, (i + 0.5) * BIN_M);
    while (v < pts.length - 1 && cum[v] < m) v++;
    caps[i] = heading(pts[v - 1], pts[v]);
  }
  for (let i = 2; i < n - 2; i++) {
    const t = turn(caps[i - 2], caps[i + 2]);
    if (t > TURN_DEG) loss[i] += BIN_M * TURN_S_PER_M * Math.min(1, t / 90);
  }

  const sum = (arr) => arr.reduce((s, x) => s + x, 0);
  return { ramps, loss, L, n, rampTotal: sum(ramps), lossTotal: sum(loss) };
}

// Temps cumulé (0 à 1) au début de chaque case, pour un trajet de T secondes
function timeline({ ramps, loss, L, n, rampTotal, lossTotal }, T) {
  const rampScale = rampTotal > MAX_SHARE * T ? (MAX_SHARE * T) / rampTotal : 1;
  const ramp = rampTotal * rampScale;
  // Temps disponible pour les feux et virages sans dépasser CRUISE_MAX ailleurs
  const spare = Math.min(MAX_SHARE * T - ramp, T - ramp - L / CRUISE_MAX);
  const scale = lossTotal > 0 ? Math.min(1, Math.max(0, spare / lossTotal)) : 0;
  const base = (T - ramp - lossTotal * scale) / L; // secondes par mètre hors ralentissements
  const cumT = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const len = i < n - 1 ? BIN_M : L - (n - 1) * BIN_M;
    cumT[i + 1] = cumT[i] + base * len + ramps[i] * rampScale + loss[i] * scale;
  }
  for (let i = 1; i <= n; i++) cumT[i] /= cumT[n];
  return { cumT, L, n };
}

const profiles = new Map();
const timelines = new Map();

// Fraction de la longueur du tronçon parcourue après une fraction `x` (0 à 1) du temps de trajet.
// Tronçon : `key` (identifiant, pour le cache), `pts` (tracé [[lat, lng], ...]), `signals` ([[m, type], ...]),
// `traffic` (bouchons en cours, ou rien) et `version` (heure de la lecture du trafic, qui change le profil).
// `T` : durée du trajet (s) ; `accel` / `brake` : faux quand le bus ne s'arrête pas (arrêt supprimé traversé).
export function roadFraction({ key, pts, signals, traffic, version }, x, T, accel = true, brake = true) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const pk = `${key}|${accel ? 1 : 0}${brake ? 1 : 0}|${traffic?.length ? version : ''}`;
  let p = profiles.get(pk);
  if (!p) {
    if (profiles.size > 20_000) { profiles.clear(); timelines.clear(); }
    profiles.set(pk, (p = lossProfile(pts, signals, traffic, accel, brake)));
  }
  const tk = `${pk}|${Math.round(T)}`;
  let tl = timelines.get(tk);
  if (!tl) {
    if (timelines.size > 20_000) timelines.clear();
    timelines.set(tk, (tl = timeline(p, Math.max(1, T))));
  }
  const { cumT, L, n } = tl;
  let lo = 0, hi = n; // dernière case commencée avant x
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cumT[mid] <= x) lo = mid; else hi = mid;
  }
  const f = cumT[lo + 1] > cumT[lo] ? (x - cumT[lo]) / (cumT[lo + 1] - cumT[lo]) : 0;
  const len = lo < n - 1 ? BIN_M : L - (n - 1) * BIN_M;
  return Math.min(1, (lo * BIN_M + f * len) / L);
}
