// Rendu photoréaliste de la vue 3D : la « 3D Maps » de Google (Maps JavaScript API).
// Chargée seulement à la première activation (chaque chargement compte dans le quota Google).
// Hauteurs : la caméra se règle en mètres au-dessus du niveau de la mer (altitude du sol fournie par l'IGN),
// les véhicules en mètres au-dessus du sol.

const DEG = Math.PI / 180;
const MODEL_HEADING = 180; // le modèle couché pour Google regarde vers l'arrière : demi-tour
const M_LAT = 111_320;
const mLng = (lat) => 111_320 * Math.cos(lat * DEG);
const offset = ([lng, lat], dx, dy) => [lng + dx / mLng(lat), lat + dy / M_LAT];

// Google reconstruit la forme à chaque affectation : on ne touche une propriété que si elle change
function setIfChanged(el, prop, value) {
  if (el[prop] !== value) el[prop] = value;
}

// Contour d'un véhicule (longueur × largeur) orienté selon son cap, à `alt` m au-dessus du sol
function outline(p, bearing, length, width, alt) {
  const r = bearing * DEG;
  const fwd = [Math.sin(r), Math.cos(r)];
  const side = [Math.cos(r), -Math.sin(r)];
  const corner = (f, w) => {
    const q = offset(p, fwd[0] * f + side[0] * w, fwd[1] * f + side[1] * w);
    return { lat: q[1], lng: q[0], altitude: alt };
  };
  const l = length / 2, w = width / 2;
  return [corner(l, -w), corner(l, w), corner(-l, w), corner(-l, -w)];
}

// Modèle 3D du bus au format .glb (même modèle que le rendu simplifié).
// Google n'accepte aucune extension glTF : les matériaux « sans éclairage » (feux, girouette) deviennent émissifs.
// Les modèles sont posés « sur la surface visible » (RELATIVE_TO_MESH) : par rapport au terrain nu
// (RELATIVE_TO_GROUND), un bus sur un pont était dessiné sous le tablier, et ailleurs à moitié enterré
// sous la photo 3D de la chaussée.
// Le fichier n'est fabriqué qu'une fois (pendant que la 3D Google se charge) ; pour chaque couleur de ligne,
// on ne change que la couleur du bandeau dans sa description JSON, sans refaire l'export.
let busTemplate = null; // { json, bin, THREE }
function loadBusTemplate() {
  busTemplate ??= (async () => {
    const [THREE, { createBus }, { GLTFExporter }] = await Promise.all([
      import('/vendor/three/three.module.js'),
      import('/busModel.js'),
      import('/vendor/threeaddons/exporters/GLTFExporter.js'),
    ]);
    const bus = createBus('#ffffff');
    bus.traverse((o) => {
      if (o.isMesh && o.material.isMeshBasicMaterial) {
        const c = o.material.color;
        o.material = new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1 });
      }
    });
    // La 3D Google prend l'axe Z du fichier comme verticale (notre modèle est « Y vers le haut ») :
    // on couche le modèle dans un groupe pivoté pour que son haut corresponde au Z de Google
    const holder = new THREE.Group();
    bus.rotation.x = Math.PI / 2;
    holder.add(bus);
    const glb = new DataView(await new GLTFExporter().parseAsync(holder, { binary: true }));
    const jsonLen = glb.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(glb.buffer, 20, jsonLen)));
    const binLen = glb.getUint32(20 + jsonLen, true);
    const bin = new Uint8Array(glb.buffer, 28 + jsonLen, binLen);
    return { json, bin, THREE };
  })();
  return busTemplate;
}

// Assemble un fichier .glb (en-tête, bloc JSON, bloc binaire, chacun aligné sur 4 octets)
function encodeGlb(json, bin) {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLen = (text.length + 3) & ~3;
  const binLen = (bin.length + 3) & ~3;
  const total = 28 + jsonLen + binLen;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // « glTF »
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // « JSON »
  out.set(text, 20);
  out.fill(0x20, 20 + text.length, 20 + jsonLen);
  dv.setUint32(20 + jsonLen, binLen, true);
  dv.setUint32(24 + jsonLen, 0x004e4942, true); // « BIN »
  out.set(bin, 28 + jsonLen);
  return out;
}

const glbCache = new Map(); // couleur -> promesse de l'adresse « data: » du modèle
function busGlbUrl(color) {
  if (!glbCache.has(color)) {
    glbCache.set(color, loadBusTemplate().then(({ json, bin, THREE }) => {
      const copy = structuredClone(json);
      const rgb = new THREE.Color(color).toArray(); // couleur linéaire, comme l'export glTF
      for (const m of copy.materials ?? []) {
        if (m.name === 'stripe') (m.pbrMetallicRoughness ??= {}).baseColorFactor = [...rgb, 1];
      }
      // Google ne lit pas les adresses « blob: » : on passe le fichier (~45 Ko) en adresse « data: »
      return new Promise((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.readAsDataURL(new Blob([encodeGlb(copy, bin)], { type: 'model/gltf-binary' }));
      });
    }));
  }
  return glbCache.get(color);
}

function loadGoogle(key) {
  if (window.google?.maps?.importLibrary) return Promise.resolve();
  return new Promise((resolve, reject) => {
    window.__gmapsReady = resolve;
    window.gm_authFailure = () => reject(new Error('Clé refusée par Google (Maps JavaScript API non autorisée ?)'));
    const s = document.createElement('script');
    s.async = true;
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=beta&libraries=maps3d&loading=async&callback=__gmapsReady`;
    s.onerror = () => reject(new Error('Impossible de charger Google Maps'));
    document.head.append(s);
  });
}

export function createPhotoView(container, key) {
  let map = null;
  let Polygon3DElement = null;
  let own = null;        // véhicule suivi
  let ownShown = false;
  let ownDrawn = null;
  const pool = [];       // autres véhicules (éléments réutilisés)
  let othersAt = 0;
  let ready = null;
  let fov = 35;
  let Model3DElement = null;
  let model = null;        // modèle 3D du bus suivi
  let modelColor = null;
  let modelShown = false;
  let useModels = true;    // repli sur le bloc coloré si le modèle ne s'affiche pas

  let lib = null;          // bibliothèque « maps3d » de Google, une fois chargée
  let mapLive = false;     // carte créée et initialisée : on peut y ajouter des véhicules

  // Charge la 3D Google (une seule fois) et prépare le modèle du bus en même temps ;
  // renvoie une promesse résolue quand tout est prêt
  function init() {
    ready ??= (async () => {
      loadBusTemplate().catch(() => {}); // en parallèle : le .glb est prêt quand le premier bus s'affiche
      await loadGoogle(key);
      lib = await google.maps.importLibrary('maps3d');
      Polygon3DElement = lib.Polygon3DElement;
      Model3DElement = lib.Model3DElement;
      own = new Polygon3DElement({ altitudeMode: 'RELATIVE_TO_GROUND', extruded: true, fillColor: '#3a7bd5', strokeColor: '#1d2a38', strokeWidth: 1 });
    })();
    return ready;
  }

  // Caméra : point visé (lng, lat, altitude au-dessus de la mer), distance, inclinaison (90 = horizontal), cap.
  // La carte n'est créée qu'au premier placement de la caméra, directement sur le bus : créée plus tôt, elle
  // chargeait d'abord la vue d'ensemble du centre de Lille, puis devait tout recharger autour du bus.
  function setCamera(aim, aimAlt, range, tilt, heading) {
    if (!lib) return;
    const center = { lat: aim[1], lng: aim[0], altitude: aimAlt };
    heading = (heading + 360) % 360;
    if (!map) {
      map = new lib.Map3DElement({
        center, range, tilt, heading,
        mode: 'SATELLITE',      // sans les noms de commerces ni les icônes de Google
        defaultUIHidden: true,
      });
      map.style.cssText = 'width:100%;height:100%;display:block';
      container.append(map);
      // Angle de vue et véhicules attendent l'image suivante : réglés ou ajoutés dans la foulée de la création,
      // Google ne dessinait plus aucun objet sur la carte
      return;
    }
    mapLive = true;
    if (map.fov !== fov) map.fov = fov;
    map.center = center;
    map.range = range;
    map.tilt = tilt;
    map.heading = heading;
  }

  // Véhicule suivi : null pour le masquer (vue conducteur, tunnel)
  // v : { p, bearing, length, width, base (m au-dessus du sol), color }
  function setOwn(v) {
    if (!mapLive || !own) return;
    const asModel = v && v.kind === 'bus' && useModels && Model3DElement;
    if (!asModel && modelShown) { model.remove(); modelShown = false; }
    if (!v) {
      if (ownShown) { own.remove(); ownShown = false; }
      return;
    }
    // Avec le modèle 3D, on garde dessous un bloc un peu plus petit : invisible quand le modèle s'affiche
    // (il est dedans), il prend le relais là où le navigateur n'affiche pas le modèle (Safari sur iPhone)
    const [length, width, height] = asModel ? [11.2, 2.25, 2.7] : [v.length, v.width, 3.1];
    if (asModel) showModel(v);
    setIfChanged(own, 'fillColor', v.color);
    setIfChanged(own, 'extruded', v.base < 1); // sur un viaduc : seulement le toit (pas une colonne jusqu'au sol)
    const moved = !ownDrawn || Math.hypot((v.p[0] - ownDrawn[0]) * 70_800, (v.p[1] - ownDrawn[1]) * M_LAT) > 0.1;
    if (moved || !ownShown || own.dataset.kind !== String(asModel)) {
      ownDrawn = v.p;
      own.dataset.kind = String(asModel);
      own.path = outline(v.p, v.bearing, length, width, v.base + height);
    }
    if (!ownShown) { map.append(own); ownShown = true; }
  }

  function showModel(v) {
    if (!model) {
      model = new Model3DElement({ altitudeMode: 'RELATIVE_TO_MESH', orientation: { heading: 0, tilt: 0, roll: 0 } });
      model.addEventListener('gmp-error', () => { useModels = false; });
    }
    if (modelColor !== v.color) {
      modelColor = v.color;
      busGlbUrl(v.color).then((url) => { if (modelColor === v.color) model.src = url; });
    }
    model.position = { lat: v.p[1], lng: v.p[0], altitude: v.base };
    model.orientation = { heading: (v.bearing + MODEL_HEADING + 360) % 360, tilt: 0, roll: 0 };
    if (!modelShown) { map.append(model); modelShown = true; }
  }

  // Autres véhicules (redessinés au plus 5 fois par seconde) : [{ p, bearing, length, width, base, color }]
  const modelPool = []; // { el, shown, color }
  function setOthers(all, center) {
    if (!mapLive || !Polygon3DElement) return;
    const now = performance.now();
    if (now - othersAt < 200) return;
    othersAt = now;
    // Les 15 bus les plus proches avec le modèle 3D, le reste en blocs (plus léger)
    const d2 = (v) => (center ? ((v.p[0] - center[0]) * 70_800) ** 2 + ((v.p[1] - center[1]) * M_LAT) ** 2 : 0);
    const sorted = [...all].sort((a, b) => d2(a) - d2(b));
    const asModels = useModels && Model3DElement ? sorted.filter((v) => v.kind === 'bus').slice(0, 15) : [];
    const list = [
      ...sorted.filter((v) => !asModels.includes(v)),
      ...asModels.map((v) => ({ ...v, length: 11.2, width: 2.25, height: 2.7 })), // blocs de secours sous les modèles
    ];
    while (modelPool.length < asModels.length) {
      modelPool.push({ el: new Model3DElement({ altitudeMode: 'RELATIVE_TO_MESH', orientation: { heading: 0, tilt: 0, roll: 0 } }), shown: false, color: null });
    }
    modelPool.forEach((slot, i) => {
      const v = asModels[i];
      if (!v) { if (slot.shown) { slot.el.remove(); slot.shown = false; } return; }
      if (slot.color !== v.color) {
        slot.color = v.color;
        busGlbUrl(v.color).then((url) => { if (slot.color === v.color) slot.el.src = url; });
      }
      slot.el.position = { lat: v.p[1], lng: v.p[0], altitude: v.base };
      slot.el.orientation = { heading: (v.bearing + MODEL_HEADING + 360) % 360, tilt: 0, roll: 0 };
      if (!slot.shown) { map.append(slot.el); slot.shown = true; }
    });
    while (pool.length < list.length) {
      pool.push({ el: new Polygon3DElement({ altitudeMode: 'RELATIVE_TO_GROUND', strokeColor: '#1d2a38', strokeWidth: 1 }), shown: false });
    }
    pool.forEach((slot, i) => {
      const v = list[i];
      if (!v) {
        if (slot.shown) { slot.el.remove(); slot.shown = false; }
        return;
      }
      setIfChanged(slot.el, 'fillColor', v.color);
      setIfChanged(slot.el, 'extruded', v.base < 1);
      slot.el.path = outline(v.p, v.bearing, v.length, v.width, v.base + (v.height ?? 3.1));
      if (!slot.shown) { map.append(slot.el); slot.shown = true; }
    });
  }

  // isReady : la bibliothèque est chargée (la carte elle-même naît au premier setCamera)
  return { init, setCamera, setOwn, setOthers, isReady: () => !!lib, setFov: (v) => { fov = Math.min(80, Math.max(5, v)); }, setUseModels: (on) => { useModels = on; } };
}
