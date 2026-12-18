// Modèle 3D de bus urbain (12 m), construit en code : aucun fichier à télécharger, aucune texture.
// ~700 triangles ; la géométrie est partagée par tous les bus, seule la couleur de ligne change.
// Les pièces de même matière sont fusionnées : 9 objets à dessiner par bus au lieu de 23
// (moins d'appels de dessin dans la vue Simplifiée, fichier .glb plus léger pour la 3D Google).
// Repère du modèle : mètres, origine au sol au centre du bus, +Z vers l'avant, +Y vers le haut, +X vers la droite.
import * as THREE from '/vendor/three/three.module.js';

const L = 12, W = 2.55, H = 3.05;      // longueur, largeur, hauteur (hors clim)
const FLOOR = 0.32;                      // bas de caisse
const WHEEL_R = 0.48;
const AXLES = [3.55, -2.45];             // essieux avant / arrière (z)

let shared = null; // géométries et matériaux communs (créés une fois)

// Fusionne des pièces [géométrie, x, y, z] en une seule géométrie indexée (positions et normales seulement :
// le modèle n'a pas de texture, les coordonnées de texture alourdiraient le fichier pour rien)
function merge(parts) {
  const geos = parts.map(([geo, x, y, z]) => geo.clone().translate(x, y, z));
  const nv = geos.reduce((n, g) => n + g.attributes.position.count, 0);
  const ni = geos.reduce((n, g) => n + (g.index ? g.index.count : g.attributes.position.count), 0);
  const pos = new Float32Array(nv * 3);
  const nor = new Float32Array(nv * 3);
  const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let v = 0, i = 0;
  for (const g of geos) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, v * 3);
    nor.set(g.attributes.normal.array, v * 3);
    if (g.index) for (const k of g.index.array) idx[i++] = k + v;
    else for (let k = 0; k < n; k++) idx[i++] = k + v;
    v += n;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

function build() {
  // Profil latéral de la caisse (z, y) : coins arrondis, face avant légèrement inclinée
  const s = new THREE.Shape();
  const r = 0.35;
  s.moveTo(-L / 2, FLOOR + 0.1);
  s.lineTo(L / 2 - 0.25, FLOOR + 0.1);
  s.quadraticCurveTo(L / 2, FLOOR + 0.1, L / 2, FLOOR + 0.5);
  s.lineTo(L / 2 - 0.08, H - r);
  s.quadraticCurveTo(L / 2 - 0.12, H, L / 2 - 0.12 - r, H);
  s.lineTo(-L / 2 + r, H);
  s.quadraticCurveTo(-L / 2, H, -L / 2, H - r);
  s.lineTo(-L / 2, FLOOR + 0.1);
  const body = new THREE.ExtrudeGeometry(s, { depth: W, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 1, curveSegments: 4 });
  body.translate(0, 0, -W / 2);
  body.rotateY(-Math.PI / 2); // profil (x=z du bus) -> longueur sur l'axe Z, épaisseur sur X
  body.computeVertexNormals();

  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const glassSide = box(0.02, 1.15, L - 1.6);      // bandeau vitré latéral
  const door = box(0.02, 2.15, 1.25);
  const lamp = box(0.4, 0.16, 0.03);
  const wheel = new THREE.CylinderGeometry(WHEEL_R, WHEEL_R, 0.32, 14).rotateZ(Math.PI / 2);
  const hub = new THREE.CylinderGeometry(0.22, 0.22, 0.34, 10).rotateZ(Math.PI / 2);
  const wheels = AXLES.flatMap((z) => [-1, 1].map((side) => [side, z]));
  return {
    parts: [
      // [géométrie fusionnée, matière]
      [merge([[body, 0, 0, 0]]), 'body'],
      // Vitres latérales, pare-brise, lunette arrière, portes (côté droit, +X : avant, milieu, arrière)
      [merge([
        ...[-1, 1].map((side) => [glassSide, side * (W / 2 + 0.045), 2.2, -0.3]),
        [box(W - 0.25, 1.55, 0.02), 0, 1.95, L / 2 - 0.02],
        [box(W - 0.5, 0.8, 0.02), 0, 2.3, -L / 2 - 0.045],
        ...[4.9, 0.6, -3.6].map((z) => [door, W / 2 + 0.05, FLOOR + 1.15, z]),
      ]), 'glass'],
      [merge([[box(W - 0.6, 0.28, 0.03), 0, H - 0.3, L / 2 + 0.01]]), 'sign'],   // girouette
      [merge([[box(1.9, 0.32, 3.2), 0, H + 0.2, -1.2]]), 'roof'],               // clim
      [merge([-0.85, 0.85].map((x) => [lamp, x, 0.85, L / 2 + 0.03])), 'head'],  // phares
      [merge([-0.85, 0.85].map((x) => [lamp, x, 1.0, -L / 2 - 0.06])), 'tail'],  // feux arrière
      [merge(wheels.map(([side, z]) => [wheel, side * (W / 2 - 0.12), WHEEL_R, z])), 'tyre'],
      [merge(wheels.map(([side, z]) => [hub, side * (W / 2 - 0.1), WHEEL_R, z])), 'hub'],
    ],
    // Bandeau à la couleur de la ligne en bas de caisse (dépasse un peu de la caisse) : à part, sa matière change
    stripe: merge([[box(W + 0.1, 0.32, L + 0.08), 0, 0.78, 0]]),
    mats: {
      body: new THREE.MeshStandardMaterial({ color: 0xf1f2f4, roughness: 0.45, metalness: 0.1 }),
      glass: new THREE.MeshStandardMaterial({ color: 0x1b2430, roughness: 0.15, metalness: 0.3 }),
      tyre: new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.9 }),
      hub: new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.4, metalness: 0.6 }),
      roof: new THREE.MeshStandardMaterial({ color: 0xd8dade, roughness: 0.6 }),
      sign: new THREE.MeshBasicMaterial({ color: 0xffa31a }),
      head: new THREE.MeshBasicMaterial({ color: 0xfff6dc }),
      tail: new THREE.MeshBasicMaterial({ color: 0xd61f1f }),
    },
  };
}

const lineMats = new Map(); // couleur de ligne -> matériau
function lineMaterial(color) {
  if (!lineMats.has(color)) {
    // Nommé : la vue Photo retrouve ce matériau dans le fichier .glb pour en changer la couleur
    lineMats.set(color, new THREE.MeshStandardMaterial({ name: 'stripe', color, roughness: 0.4, metalness: 0.15 }));
  }
  return lineMats.get(color);
}

// Crée un bus à la couleur de la ligne
export function createBus(color = '#3a7bd5') {
  shared ??= build();
  const bus = new THREE.Group();
  for (const [geo, mat] of shared.parts) bus.add(new THREE.Mesh(geo, shared.mats[mat]));
  bus.userData.stripe = new THREE.Mesh(shared.stripe, lineMaterial(color));
  bus.add(bus.userData.stripe);
  return bus;
}

export function setBusColor(bus, color) {
  bus.userData.stripe.material = lineMaterial(color);
}
