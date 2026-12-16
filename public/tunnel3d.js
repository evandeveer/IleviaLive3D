// Tunnel du métro en 3D (Three.js) : généré le long de la vraie voie, avec les stations souterraines.
// Repère local en mètres : x vers l'est, z vers le sud, y vers le haut ; origine = début du trajet.
// Notre rame roule sur la voie de droite (latéral 0), l'autre voie est à gauche (latéral -3,6 m).
import * as THREE from '/vendor/three/three.module.js';

const STEP = 2;            // un échantillon de voie tous les 2 m
const OTHER_TRACK = -3.6;  // voie d'en face
const WALL_L = -6.2, WALL_R = 2.6, FLOOR = -0.3, CEIL = 5.0;          // tunnel à deux voies
const ST_L = -11.2, ST_R = 7.6, ST_CEIL = 6.8, PLATFORM = 1.0;          // station : quais de 4,8 m de chaque côté
const STATION_HALF = 32;   // longueur de station : 64 m
const LIGHT_EVERY = 16;    // un luminaire tous les 16 m
const UNDER = -2.5;        // voie plus basse que ça : on est sous terre

const M_LAT = 111_320;
const mLng = (lat) => 111_320 * Math.cos((lat * Math.PI) / 180);

export function createTunnel(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05070a);
  scene.fog = new THREE.Fog(0x05070a, 20, 170);
  const camera = new THREE.PerspectiveCamera(64, 1, 0.1, 500);
  scene.add(new THREE.HemisphereLight(0xb4c0d0, 0x3a3a3a, 1.9));
  // Phares de la rame
  const headlight = new THREE.SpotLight(0xfff1d6, 250, 120, 0.45, 0.55, 1.2);
  scene.add(headlight, headlight.target);

  let world = null;
  let samples = null;
  const trainGeo = { body: new THREE.BoxGeometry(2.1, 3.0, 26), stripe: new THREE.BoxGeometry(2.14, 0.35, 26.02) };
  const trainMat = new THREE.MeshLambertMaterial({ color: 0xf2f3f5 });
  const trains = [];

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  window.addEventListener('resize', resize);

  // ---------- Échantillonnage de la voie ----------
  function sampleTrack(path) {
    const [lng0, lat0] = path.coords[0];
    const kx = mLng(lat0);
    const xz = path.coords.map(([lng, lat]) => [(lng - lng0) * kx, -(lat - lat0) * M_LAT]);
    const n = Math.floor(path.length / STEP) + 1;
    const px = new Float32Array(n), pz = new Float32Array(n), py = new Float32Array(n);
    let j = 1;
    for (let i = 0; i < n; i++) {
      const s = Math.min(path.length, i * STEP);
      while (j < path.cum.length - 1 && path.cum[j] < s) j++;
      const k = path.cum[j] > path.cum[j - 1] ? (s - path.cum[j - 1]) / (path.cum[j] - path.cum[j - 1]) : 0;
      px[i] = xz[j - 1][0] + (xz[j][0] - xz[j - 1][0]) * k;
      pz[i] = xz[j - 1][1] + (xz[j][1] - xz[j - 1][1]) * k;
      py[i] = path.alt[j - 1] + (path.alt[j] - path.alt[j - 1]) * k;
    }
    // Positions lissées sur ±10 m : le tracé OpenStreetMap a parfois de petits angles (aux stations surtout)
    const SM = 5;
    const sx = Float32Array.from(px), sz = Float32Array.from(pz);
    for (let i = 0; i < n; i++) {
      let ax = 0, az = 0, c = 0;
      for (let k = Math.max(0, i - SM); k <= Math.min(n - 1, i + SM); k++) { ax += sx[k]; az += sz[k]; c++; }
      px[i] = ax / c; pz[i] = az / c;
    }
    // Direction lissée sur ±6 m (pas d'angles brusques dans les parois)
    const tx = new Float32Array(n), tz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
      const dx = px[b] - px[a], dz = pz[b] - pz[a];
      const l = Math.hypot(dx, dz) || 1;
      tx[i] = dx / l; tz[i] = dz / l;
    }
    // Stations souterraines
    const station = new Int16Array(n).fill(-1);
    path.stopDist.forEach((d, si) => {
      const c = Math.round(d / STEP);
      if (py[Math.min(n - 1, c)] > UNDER) return;
      for (let i = Math.max(0, c - STATION_HALF / STEP); i <= Math.min(n - 1, c + STATION_HALF / STEP); i++) station[i] = si;
    });
    return { n, px, pz, py, tx, tz, station, under: (i) => py[i] < UNDER };
  }

  // Point du repère local : échantillon i, décalage latéral (m, droite > 0), hauteur au-dessus de la voie
  const at = (S, i, lat, h) => [S.px[i] + -S.tz[i] * lat, S.py[i] + h, S.pz[i] + S.tx[i] * lat];

  // Lumière simulée : flaques de lumière sous les luminaires, plein éclairage en station
  const lightPool = (S, i) => {
    if (S.station[i] >= 0) return 1;
    const d = ((i * STEP) % LIGHT_EVERY) - LIGHT_EVERY / 2;
    return 0.45 + 0.75 * Math.exp(-(d * d) / (2 * 3.6 * 3.6));
  };

  // ---------- Construction ----------
  function build(path, lineColor) {
    dispose();
    world = new THREE.Group();
    scene.add(world);
    const S = samples = sampleTrack(path);
    const color = new THREE.Color(lineColor);

    // Rubans : une surface tirée le long de la voie entre deux bords (latéral, hauteur) ; `pick(i)` choisit les échantillons
    const ribbon = (pick, edgeA, edgeB, base, opts = {}) => {
      const pos = [], col = [], idx = [];
      const c = new THREE.Color(base);
      let prev = -1;
      for (let i = 0; i < S.n; i++) {
        if (!pick(i)) { prev = -1; continue; }
        const a = at(S, i, ...edgeA(i)), b = at(S, i, ...edgeB(i));
        const l = opts.lit === false ? 1 : lightPool(S, i) * (opts.gain ?? 1);
        const v = pos.length / 3;
        pos.push(...a, ...b);
        col.push(c.r * l, c.g * l, c.b * l, c.r * l, c.g * l, c.b * l);
        if (prev >= 0) idx.push(prev, prev + 1, v, prev + 1, v + 1, v);
        prev = v;
      }
      if (!idx.length) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      const m = opts.basic
        ? new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: !!opts.opacity, opacity: opts.opacity ?? 1, depthWrite: !opts.opacity })
        : new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
      world.add(new THREE.Mesh(g, m));
    };
    const fixed = (lat, h) => () => [lat, h];
    const inTunnel = (i) => S.under(i) && S.station[i] < 0;
    const inStation = (i) => S.station[i] >= 0;
    const anyUnder = (i) => S.under(i);

    // Tunnel : murs, voûte, radier
    ribbon(inTunnel, fixed(WALL_L, FLOOR), fixed(WALL_L, CEIL), 0x8a8780);
    ribbon(inTunnel, fixed(WALL_R, FLOOR), fixed(WALL_R, CEIL), 0x8a8780);
    ribbon(inTunnel, fixed(WALL_L, CEIL), fixed(WALL_R, CEIL), 0x6f6c66);
    ribbon(inTunnel, fixed(WALL_L, FLOOR), fixed(WALL_R, FLOOR), 0x55534f);
    // Chemin de câbles sur le mur de droite, bande de couleur de la ligne sur le mur de gauche
    ribbon(inTunnel, fixed(WALL_R - 0.05, 2.1), fixed(WALL_R - 0.05, 2.4), 0x2c2d30);
    ribbon(inTunnel, fixed(WALL_L + 0.05, 1.6), fixed(WALL_L + 0.05, 1.9), color.getHex(), { gain: 1.2 });

    // Voies (VAL : deux pistes de roulement + barres de guidage latérales), dans le tunnel et en station
    for (const t of [0, OTHER_TRACK]) {
      for (const side of [-0.85, 0.85]) {
        ribbon(anyUnder, fixed(t + side - 0.22, FLOOR + 0.12), fixed(t + side + 0.22, FLOOR + 0.12), 0x3a3b3e);
      }
      for (const side of [-1.3, 1.3]) {
        ribbon(anyUnder, fixed(t + side, FLOOR + 0.25), fixed(t + side, FLOOR + 0.55), 0xa7adb5, { gain: 1.3 });
      }
    }

    // Stations : murs carrelés clairs, plafond, quais, portes palières vitrées, bandeaux lumineux
    ribbon(inStation, fixed(ST_L, FLOOR), fixed(ST_L, ST_CEIL), 0xe4e7ec);
    ribbon(inStation, fixed(ST_R, FLOOR), fixed(ST_R, ST_CEIL), 0xe4e7ec);
    ribbon(inStation, fixed(ST_L, ST_CEIL), fixed(ST_R, ST_CEIL), 0xcfd3d9);
    ribbon(inStation, fixed(-5.0, FLOOR), fixed(1.4, FLOOR), 0x55534f);
    for (const [a, b] of [[1.4, ST_R], [ST_L, -5.0]]) {
      ribbon(inStation, fixed(a, PLATFORM), fixed(b, PLATFORM), 0xb9bcc1);             // dessus du quai
      const edge = a === 1.4 ? a : b;
      ribbon(inStation, fixed(edge, FLOOR), fixed(edge, PLATFORM), 0x8c8f94);           // nez de quai
    }
    // Façades de quai vitrées (portes palières) : verre teinté + traverse haute à la couleur de la ligne
    for (const edge of [1.55, -5.15]) {
      ribbon(inStation, fixed(edge, PLATFORM), fixed(edge, PLATFORM + 2.1), 0x9cc4de, { basic: true, opacity: 0.22, lit: false });
      ribbon(inStation, fixed(edge, PLATFORM + 2.1), fixed(edge, PLATFORM + 2.45), color.getHex(), { lit: false });
    }
    // Bandeaux lumineux au plafond
    for (const lat of [4.6, -8.2, -1.8]) {
      ribbon(inStation, fixed(lat - 0.3, ST_CEIL - 0.05), fixed(lat + 0.3, ST_CEIL - 0.05), 0xfff8ea, { basic: true, lit: false });
    }

    // Luminaires du tunnel (petits blocs lumineux sous la voûte)
    const fixtures = [];
    for (let i = 0; i < S.n; i += LIGHT_EVERY / STEP) if (inTunnel(i)) fixtures.push(i);
    const lamp = new THREE.InstancedMesh(new THREE.BoxGeometry(0.35, 0.12, 1.4), new THREE.MeshBasicMaterial({ color: 0xfff3dc }), fixtures.length);
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    fixtures.forEach((i, k) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(S.tx[i], S.tz[i]));
      m4.compose(new THREE.Vector3(...at(S, i, -1.8, CEIL - 0.1)), q, new THREE.Vector3(1, 1, 1));
      lamp.setMatrixAt(k, m4);
    });
    world.add(lamp);

    // Panneaux du nom de station sur les murs, tous les 14 m, des deux côtés
    path.stops.forEach((st, si) => {
      const tex = nameTexture(st.name, lineColor);
      const mat = new THREE.MeshBasicMaterial({ map: tex });
      const geo = new THREE.PlaneGeometry(4.2, 0.9);
      for (let i = 0; i < S.n; i++) {
        if (S.station[i] !== si || (i * STEP) % 14 !== 0) continue;
        const yaw = Math.atan2(S.tx[i], S.tz[i]);
        for (const [lat, turn] of [[ST_R - 0.05, Math.PI / 2], [ST_L + 0.05, -Math.PI / 2]]) { // face tournée vers les voies
          const mesh = new THREE.Mesh(geo, mat);
          mesh.position.set(...at(S, i, lat, PLATFORM + 2.9));
          mesh.rotation.y = yaw + turn;
          world.add(mesh);
        }
      }
    });

    // Têtes de station (mur entre le tunnel et la station, plus large) et lumière du jour aux sorties
    for (let i = 1; i < S.n; i++) {
      const enter = S.station[i] >= 0 && S.station[i - 1] < 0 && S.under(i);
      const leave = S.station[i] < 0 && S.station[i - 1] >= 0 && S.under(i);
      if (enter || leave) {
        const k = enter ? i : i - 1;
        for (const [l0, l1, h0, h1] of [[ST_L, WALL_L, FLOOR, ST_CEIL], [WALL_R, ST_R, FLOOR, ST_CEIL], [WALL_L, WALL_R, CEIL, ST_CEIL]]) {
          addQuad(world, at(S, k, l0, h0), at(S, k, l1, h0), at(S, k, l1, h1), at(S, k, l0, h1), 0xd5d8dd);
        }
      }
      if (S.under(i - 1) !== S.under(i)) {
        const k = S.under(i) ? i : i - 1;
        addQuad(world, at(S, k, WALL_L, FLOOR), at(S, k, WALL_R, FLOOR), at(S, k, WALL_R, CEIL), at(S, k, WALL_L, CEIL), 0xe8f0fa, true);
      }
    }
    resize();
  }

  // ---------- Rames ----------
  function trainMesh(colorHex) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(trainGeo.body, trainMat));
    const stripe = new THREE.Mesh(trainGeo.stripe, new THREE.MeshBasicMaterial({ color: colorHex }));
    stripe.position.y = -0.6;
    g.add(stripe);
    // Feux avant / arrière
    const lightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    for (const z of [-13.02, 13.02]) {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.25), z > 0 ? lightMat : new THREE.MeshBasicMaterial({ color: 0xff2a2a }));
      l.position.set(0, -0.9, z);
      l.rotation.y = z > 0 ? 0 : Math.PI;
      g.add(l);
    }
    return g;
  }

  // Place une rame à la distance s du trajet, sur la voie `lat`, tournée dans le sens de la marche (ou à l'envers)
  function place(g, s, lat, reverse) {
    const S = samples;
    const i = Math.max(0, Math.min(S.n - 1, Math.round(s / STEP)));
    g.position.set(...at(S, i, lat, FLOOR + 0.7 + 1.5));
    g.rotation.y = Math.atan2(S.tx[i], S.tz[i]) + (reverse ? Math.PI : 0);
  }

  // others : [{ s, lat, reverse, color }] ; ownColor : rame suivie (visible en vue arrière)
  function setTrains(list) {
    while (trains.length < list.length) { const g = trainMesh(0xffffff); scene.add(g); trains.push(g); }
    trains.forEach((g, k) => {
      const t = list[k];
      g.visible = !!t && !!samples;
      if (!g.visible) return;
      g.children[1].material.color.set(t.color);
      place(g, t.s, t.lat, t.reverse);
    });
  }

  // ---------- Rendu ----------
  // view : { back, alt, ahead } en mètres (caméra derrière l'avant de la rame)
  // look : { yaw, lift } facultatif — regard tourné autour de l'œil (vue conducteur)
  function render(s, view, lookAround = null) {
    if (!samples) return;
    const S = samples;
    const i = Math.max(0, Math.min(S.n - 1, Math.round(s / STEP)));
    const iBack = Math.max(0, Math.min(S.n - 1, Math.round((s - view.back) / STEP)));
    const iLook = Math.max(0, Math.min(S.n - 1, Math.round((s + view.ahead) / STEP)));
    const eye = at(S, iBack, 0, FLOOR + view.alt);
    const look = at(S, iLook, 0, FLOOR + Math.min(view.alt, 3) - 0.3);
    camera.position.set(...eye);
    if (lookAround && (lookAround.yaw || lookAround.lift)) {
      const dx = look[0] - eye[0], dz = look[2] - eye[2];
      const a = -lookAround.yaw * Math.PI / 180;
      const rx = dx * Math.cos(a) - dz * Math.sin(a);
      const rz = dx * Math.sin(a) + dz * Math.cos(a);
      const drop = Math.hypot(dx, dz) * Math.tan(Math.min(45, Math.max(-10, lookAround.lift * 20)) * Math.PI / 180);
      camera.lookAt(eye[0] + rx, look[1] - drop, eye[2] + rz);
    } else {
      camera.lookAt(...look);
    }
    headlight.position.set(...at(S, i, 0, FLOOR + 1.6));
    headlight.target.position.set(...look);
    renderer.render(scene, camera);
  }

  function dispose() {
    if (!world) return;
    world.traverse((o) => {
      o.geometry?.dispose();
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of mats) { m.map?.dispose(); m.dispose(); }
    });
    scene.remove(world);
    world = null;
    samples = null;
  }

  function setFov(v) { if (camera.fov !== v) { camera.fov = v; camera.updateProjectionMatrix(); } }
  return { build, render, resize, setTrains, setFov, isUnder: (alt) => alt < UNDER };
}

function addQuad(group, a, b, c, d, color, basic = false) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([...a, ...b, ...c, ...d], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.computeVertexNormals();
  const m = basic ? new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }) : new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide });
  group.add(new THREE.Mesh(g, m));
}

// Panneau de station : nom en blanc sur fond bleu nuit, liseré à la couleur de la ligne
function nameTexture(name, lineColor) {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 220;
  const g = c.getContext('2d');
  g.fillStyle = '#1b2440';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = lineColor;
  g.fillRect(0, c.height - 22, c.width, 22);
  g.fillStyle = '#ffffff';
  let size = 110;
  g.font = `700 ${size}px system-ui, sans-serif`;
  while (g.measureText(name).width > c.width - 80 && size > 40) { size -= 6; g.font = `700 ${size}px system-ui, sans-serif`; }
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(name, c.width / 2, (c.height - 22) / 2 + 4);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
