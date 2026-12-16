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

// Modèle 3D du bus au format .glb (même modèle que le rendu simplifié), un par couleur de ligne.
// Google n'accepte aucune extension glTF : les matériaux « sans éclairage » (feux, girouette) deviennent émissifs.
// Les modèles sont posés « sur la surface visible » (RELATIVE_TO_MESH) : par rapport au terrain nu
// (RELATIVE_TO_GROUND), un bus sur un pont était dessiné sous le tablier, et ailleurs à moitié enterré
// sous la photo 3D de la chaussée.
const glbCache = new Map();
async function busGlbUrl(color) {
  if (glbCache.has(color)) return glbCache.get(color);
  const promise = (async () => {
    const THREE = await import('/vendor/three/three.module.js');
    const { createBus } = await import('/busModel.js');
    const { GLTFExporter } = await import('/vendor/threeaddons/exporters/GLTFExporter.js');
    const bus = createBus(color);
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
    const buf = await new GLTFExporter().parseAsync(holder, { binary: true });
    // Google ne lit pas les adresses « blob: » : on passe le fichier (~40 Ko) en adresse « data: »
    return new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.readAsDataURL(new Blob([buf], { type: 'model/gltf-binary' }));
    });
  })();
  glbCache.set(color, promise);
  return promise;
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

  // Crée la carte 3D (une seule fois) ; renvoie une promesse résolue quand elle est prête
  function init() {
    ready ??= (async () => {
      await loadGoogle(key);
      const lib = await google.maps.importLibrary('maps3d');
      Polygon3DElement = lib.Polygon3DElement;
      Model3DElement = lib.Model3DElement;
      map = new lib.Map3DElement({
        center: { lat: 50.6365, lng: 3.0632, altitude: 300 }, range: 600, tilt: 60, heading: 0,
        mode: 'SATELLITE',      // sans les noms de commerces ni les icônes de Google
        defaultUIHidden: true,
      });
      map.style.cssText = 'width:100%;height:100%;display:block';
      container.append(map);
      own = new Polygon3DElement({ altitudeMode: 'RELATIVE_TO_GROUND', extruded: true, fillColor: '#3a7bd5', strokeColor: '#1d2a38', strokeWidth: 1 });
    })();
    return ready;
  }

  // Caméra : point visé (lng, lat, altitude au-dessus de la mer), distance, inclinaison (90 = horizontal), cap
  function setCamera(aim, aimAlt, range, tilt, heading) {
    if (!map) return;
    if (map.fov !== fov) map.fov = fov;
    map.center = { lat: aim[1], lng: aim[0], altitude: aimAlt };
    map.range = range;
    map.tilt = tilt;
    map.heading = (heading + 360) % 360;
  }

  // Véhicule suivi : null pour le masquer (vue conducteur, tunnel)
  // v : { p, bearing, length, width, base (m au-dessus du sol), color }
  function setOwn(v) {
    if (!map || !own) return;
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
    if (!map || !Polygon3DElement) return;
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

  return { init, setCamera, setOwn, setOthers, isReady: () => !!map, setFov: (v) => { fov = Math.min(80, Math.max(5, v)); }, setUseModels: (on) => { useModels = on; } };
}
