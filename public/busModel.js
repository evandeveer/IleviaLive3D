// Modèle 3D de bus urbain (12 m), construit en code : aucun fichier à télécharger, aucune texture.
// ~1 000 triangles ; la géométrie est partagée par tous les bus, seule la couleur de ligne change.
// Repère du modèle : mètres, origine au sol au centre du bus, +Z vers l'avant, +Y vers le haut, +X vers la droite.
import * as THREE from '/vendor/three/three.module.js';

const L = 12, W = 2.55, H = 3.05;      // longueur, largeur, hauteur (hors clim)
const FLOOR = 0.32;                      // bas de caisse
const WHEEL_R = 0.48;
const AXLES = [3.55, -2.45];             // essieux avant / arrière (z)

let shared = null; // géométries et matériaux communs (créés une fois)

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
  return {
    body,
    glassSide: box(0.02, 1.15, L - 1.6),      // bandeau vitré latéral
    windshield: box(W - 0.25, 1.55, 0.02),
    rearWindow: box(W - 0.5, 0.8, 0.02),
    door: box(0.02, 2.15, 1.25),
    stripe: box(W + 0.1, 0.32, L + 0.08),     // bandeau à la couleur de la ligne (dépasse un peu de la caisse)
    sign: box(W - 0.6, 0.28, 0.03),           // girouette
    lamp: box(0.4, 0.16, 0.03),
    roofUnit: box(1.9, 0.32, 3.2),
    wheel: new THREE.CylinderGeometry(WHEEL_R, WHEEL_R, 0.32, 14).rotateZ(Math.PI / 2),
    hub: new THREE.CylinderGeometry(0.22, 0.22, 0.34, 10).rotateZ(Math.PI / 2),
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
  if (!lineMats.has(color)) lineMats.set(color, new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.15 }));
  return lineMats.get(color);
}

// Crée un bus à la couleur de la ligne
export function createBus(color = '#3a7bd5') {
  shared ??= build();
  const g = shared;
  const m = g.mats;
  const bus = new THREE.Group();
  const add = (geo, mat, x, y, z) => { const o = new THREE.Mesh(geo, mat); o.position.set(x, y, z); bus.add(o); return o; };

  add(g.body, m.body, 0, 0, 0);
  // Vitres latérales, pare-brise, lunette arrière
  for (const side of [-1, 1]) add(g.glassSide, m.glass, side * (W / 2 + 0.045), 2.2, -0.3);
  add(g.windshield, m.glass, 0, 1.95, L / 2 - 0.02);
  add(g.rearWindow, m.glass, 0, 2.3, -L / 2 - 0.045);
  // Portes (côté droit, +X) : avant, milieu, arrière
  for (const z of [4.9, 0.6, -3.6]) add(g.door, m.glass, W / 2 + 0.05, FLOOR + 1.15, z);
  // Bandeau de ligne en bas de caisse, girouette, clim
  bus.userData.stripe = add(g.stripe, lineMaterial(color), 0, 0.78, 0);
  add(g.sign, m.sign, 0, H - 0.3, L / 2 + 0.01);
  add(g.roofUnit, m.roof, 0, H + 0.2, -1.2);
  // Phares et feux arrière
  for (const x of [-0.85, 0.85]) {
    add(g.lamp, m.head, x, 0.85, L / 2 + 0.03);
    add(g.lamp, m.tail, x, 1.0, -L / 2 - 0.06);
  }
  // Roues
  for (const z of AXLES) for (const side of [-1, 1]) {
    add(g.wheel, m.tyre, side * (W / 2 - 0.12), WHEEL_R, z);
    add(g.hub, m.hub, side * (W / 2 - 0.1), WHEEL_R, z);
  }
  return bus;
}

export function setBusColor(bus, color) {
  bus.userData.stripe.material = lineMaterial(color);
}
