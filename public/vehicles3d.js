// Calque MapLibre qui dessine les bus avec le modèle 3D (Three.js) dans la carte simplifiée.
// Il partage le tampon de profondeur de la carte : les bâtiments cachent correctement les bus.
// Les positions sont exprimées en mètres autour du centre de la carte (pas de tremblement à hauteur de rue).
import * as THREE from '/vendor/three/three.module.js';
import { createBus, setBusColor } from '/busModel.js';

export function createVehicleLayer(maplibregl) {
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a8a, 1.8));
  const sun = new THREE.DirectionalLight(0xffffff, 1.7);
  sun.position.set(0.4, -0.6, 1); // repère : x est, y nord, z haut
  scene.add(sun);
  const camera = new THREE.Camera();

  // Un « socle » par bus : rotation verticale (cap) ; le modèle dedans est redressé (son +Y devient le haut)
  const makeSlot = () => {
    const holder = new THREE.Group();
    const bus = createBus();
    bus.rotation.x = Math.PI / 2;
    holder.add(bus);
    holder.visible = false;
    scene.add(holder);
    return { holder, bus, color: null };
  };
  const own = makeSlot();
  const pool = [];
  let wanted = { own: null, others: [] };
  let map = null;
  let renderer = null;

  function place(slot, v, origin, s) {
    if (!v) { slot.holder.visible = false; return; }
    const mc = maplibregl.MercatorCoordinate.fromLngLat({ lng: v.p[0], lat: v.p[1] }, 0);
    slot.holder.position.set((mc.x - origin.x) / s, -(mc.y - origin.y) / s, v.base ?? 0);
    slot.holder.rotation.z = Math.PI - (v.bearing * Math.PI) / 180;
    if (slot.color !== v.color) { setBusColor(slot.bus, v.color); slot.color = v.color; }
    slot.holder.visible = true;
  }

  const layer = {
    id: 'vehicles-3d',
    type: 'custom',
    renderingMode: '3d',
    onAdd(m, gl) {
      map = m;
      renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl, antialias: true });
      renderer.autoClear = false;
    },
    render(gl, args) {
      const c = map.getCenter();
      const origin = maplibregl.MercatorCoordinate.fromLngLat(c, 0);
      const s = origin.meterInMercatorCoordinateUnits();
      place(own, wanted.own, origin, s);
      while (pool.length < wanted.others.length) pool.push(makeSlot());
      pool.forEach((slot, i) => place(slot, wanted.others[i], origin, s));

      const proj = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix);
      const local = new THREE.Matrix4().makeTranslation(origin.x, origin.y, origin.z).scale(new THREE.Vector3(s, -s, s));
      camera.projectionMatrix = proj.multiply(local);
      renderer.resetState();
      renderer.render(scene, camera);
    },
  };

  return {
    layer,
    // v : { p: [lng, lat], bearing, color, base } ou null
    setOwn(v) { wanted.own = v; },
    setOthers(list) { wanted.others = list; },
  };
}
