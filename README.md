# Ilévia en direct

Carte des métros et bus Ilévia (Lille), avec choix des lignes à afficher.
Carte : [MapLibre GL JS](https://maplibre.org) + tuiles gratuites [OpenFreeMap](https://openfreemap.org), avec un fond épuré
dessiné dans `public/mapStyle.js` (couleurs, routes, textes, cartouches A/E/N).
Toutes les lignes de métro et de bus sont chargées. Favoris par défaut (affichés au premier lancement) : **M1, M2, 84, 87, L4, L91, P2** ; les autres lignes sont masquées.

## D'où viennent les positions

Aucune position n'est un GPS : Ilévia ne publie la position d'aucun véhicule.
Chaque véhicule est placé entre deux arrêts selon ses horaires, et la page recalcule sa position à chaque image.

- **Bus et trams** : les horaires du GTFS statique (`https://media.ilevia.fr/opendata/gtfs.zip`) sont corrigés avec
  les retards du flux temps réel GTFS-RT (`https://proxy.transport.data.gouv.fr/resource/ilevia-lille-gtfs-rt`), relu toutes les 30 s.
  Un bus absent du flux temps réel est affiché en transparence, sur son horaire théorique.
- **Tracés des bus** : le GTFS d'Ilévia ne contient pas le dessin des itinéraires (pas de `shapes.txt`).
  Au premier lancement, le serveur récupère les itinéraires des lignes Ilévia cartographiés dans OpenStreetMap
  (relations `route=bus`, via l'API Overpass) et en découpe la portion entre chaque arrêt. C'est le vrai parcours du bus.
  Pour une ligne ou un tronçon absent d'OpenStreetMap, l'itinéraire est calculé par [OSRM](https://project-osrm.org/)
  (le plus court en voiture, qui peut différer du parcours réel). Les bus avancent le long de ces tracés.
  Tout est gardé dans `cache/` (`osm-routes.json` est rafraîchi chaque semaine). Supprime ces fichiers pour tout recalculer.
- **Métro** : le flux temps réel ne contient pas le métro. La position est estimée d'après les horaires théoriques uniquement.

## Lancer

```powershell
npm install
copy .env.example .env   # puis mets ta clé dans .env
npm start
```

Ouvre ensuite http://localhost:3000.

## Réglages (`.env`)

- `GOOGLE_MAPS_API_KEY` / `GOOGLE_TILES_KEY` : seulement pour le rendu « Photo » de la vue 3D (la carte principale n'en a pas besoin).
- `LINES` : les lignes à charger, noms courts Ilévia séparés par des virgules (par défaut `M1,M2,BUS`, `BUS` = toutes les lignes de bus).
  Exemple : `LINES=M1,M2,L1,C2`. Les lignes introuvables sont signalées dans la console au démarrage.
- `FAVORITES` : les favoris proposés au premier affichage (par défaut `M1,M2,84,87,L4,L91,P2`).
- `PORT` : 3000 par défaut.

## Utilisation

- **Lignes** : les favoris sont en haut, puis toutes les lignes rangées par famille (Lianes, Citadines, Corolles, Express,
  Lignes, Proximo, F, nuit, scolaires). Un clic sur une pastille affiche ou masque la ligne ; l'étoile l'ajoute aux favoris
  ou l'en retire. Le chiffre est le nombre de véhicules en circulation. Le champ « Filtrer les lignes » cherche par numéro
  ou par nom (ex. « Roubaix »). « Favoris » n'affiche que les favoris, « Aucune » masque tout.
  Les choix sont mémorisés dans le navigateur ; tracés et véhicules ne sont chargés que pour les lignes affichées.
- **Recherche** : tape une partie du nom d'un arrêt (accents facultatifs), flèches + Entrée ou clic ;
  la carte s'y centre et ouvre ses prochains passages.
- **Bouton de localisation** (à droite) : affiche ta position et les prochains passages de l'arrêt le plus proche
  parmi les lignes affichées.
- Sur mobile, le panneau se range en bas de l'écran ; la flèche le déplie.
- L'interface suit le thème clair ou sombre de l'appareil.

Un clic sur un arrêt ou une station affiche ses prochains passages (toutes lignes chargées, 90 prochaines minutes),
en vert quand l'horaire tient compte du temps réel, en gris quand il est théorique.

## Structure

- `server.js` : serveur HTTP (fichiers statiques et API)
  - `GET /api/network` : lignes (avec favoris par défaut), familles et arrêts (un par arrêt parent, pour la recherche)
  - `GET /api/shapes?routes=ID,…` : tracés et quais des lignes demandées
  - `GET /api/vehicles?routes=ID,…` : véhicules des lignes demandées, avec leurs prochains arrêts et horaires (+ nombre en circulation par ligne)
  - `GET /api/departures?stop=<nom>[&place=<arrêt parent>][&quai=<stop_id>]` : prochains passages à un arrêt
    (tous ses quais, ou un seul côté de la rue ; `place` sépare deux arrêts homonymes de communes différentes)
- `gtfs.js` : lecture du GTFS et calcul des horaires corrigés
- `realtime.js` : lecture du flux temps réel GTFS-RT
- `shapes.js` : calcul et cache des tracés routiers des bus
- `public/` : la page (carte MapLibre, `mapStyle.js` pour le fond de carte, panneau de choix)

## Vue 3D

Page `http://localhost:3000/3d.html?ligne=L4` : vue 3D d'un bus qui roule sur le vrai tracé de sa ligne, au milieu
des bâtiments OpenStreetMap en 3D (gris, sans texture), avec trois vues (conducteur, derrière, drone).

- **En direct** (par défaut) : on suit un vrai bus en circulation, choisi dans la liste « Bus » (ceux suivis en temps
  réel d'abord). Sa position vient de ses horaires corrigés par le flux temps réel d'Ilévia, réinterrogés toutes les 15 s ;
  le bus affiché rattrape en douceur sa nouvelle position, sans jamais reculer. Au terminus, on passe à un autre bus.
  Ilévia ne donnant qu'une heure par arrêt, chaque inter-arrêt commence par un court arrêt en station, puis le bus
  accélère, roule et freine pour arriver à l'heure prévue.
- **Simulation** : un bus fictif parcourt la ligne, avec accélération ×3 / ×10 et barre de progression. La page y passe
  d'elle-même quand aucun bus de la ligne ne roule (nuit, lignes scolaires…).
- **Environnement** (`public/env3d.js`), volontairement simplifié :
  - routes à leur largeur réelle selon leur type (de 4 m pour une desserte à 16 m pour une voie rapide), trottoirs,
    ligne médiane discontinue ; les tunnels sont masqués ;
  - arbres OpenStreetMap (`natural=tree`) dans une bande de 45 m autour du tracé, tronc + houppier aux tailles et
    teintes variées (`GET /api/trees?route=ID`, gardés 30 jours dans `cache/trees/` ; la première demande d'une ligne
    prend jusqu'à une minute, le temps qu'Overpass réponde) ;
  - un abribus à chaque arrêt (toit, parois vitrées, totem à la couleur de la ligne) ;
  - les autres bus et trams en circulation dans un rayon de 1,5 km, aux couleurs de leur ligne avec leur numéro
    (`GET /api/nearby?lng=&lat=` : position sur la route maintenant et dans 8 s, la page interpole entre les deux) ;
  - ciel, lumière et couleurs selon la position réelle du soleil sur Lille ; le bouton « ☀ » force jour, crépuscule ou nuit.
- **Métro (M1, M2)** : la rame suit la vraie voie du VAL d'après OpenStreetMap (`metro.js`, relations
  `route=subway` du réseau Ilévia, gardées 30 jours dans `cache/metro-tracks.json`), avec pour chaque portion
  tunnel, viaduc ou sol (les « tunnels » de moins de 200 m sous un pont routier et les ponts de moins de 80 m sont ignorés).
  - En surface : viaducs (tablier, garde-corps, piles tous les 30 m), plateforme au sol, quais et auvent des stations aériennes.
  - Sous terre : vrai tunnel en 3D (`public/tunnel3d.js`, Three.js servi depuis `node_modules`) : tunnel à deux voies
    avec pistes de roulement et barres de guidage, luminaires tous les 16 m, stations avec quais, portes palières,
    bandeaux lumineux et panneaux au nom de la station, lumière du jour aux sorties, autres rames de la ligne.
    La vue drone reste au-dessus de la ville.
  - Ilévia ne publie pas de temps réel pour le métro : la position vient des horaires théoriques.
- **Modèle 3D des bus** (`public/busModel.js`) : bus de 12 m construit en code (~1 000 triangles, aucun fichier
  ni texture) : caisse arrondie, vitres, pare-brise, portes, roues, climatisation, girouette, feux, bandeau à la
  couleur de la ligne. Rendu simplifié : dessiné dans la carte par un calque Three.js (`public/vehicles3d.js`).
  Rendu photo : exporté en .glb (~40 Ko, adresse « data: » car Google ne lit pas les « blob: »), pour le bus suivi
  et les 15 bus les plus proches ; les autres véhicules restent des blocs colorés.
- **Rendu « Simplifié » ou « Photo »** (bouton en bas, choix mémorisé) :
  - Simplifié : la ville stylisée décrite ci-dessus (MapLibre + OpenStreetMap), gratuite.
  - Photo : la vraie ville en 3D de Google (« 3D Maps » de la Maps JavaScript API, `public/photo.js`), chargée seulement
    quand on choisit ce rendu. Clé dédiée `GOOGLE_TILES_KEY` dans `.env` (projet Google Cloud avec Maps JavaScript API,
    quota plafonné). Facturé au chargement de carte (5 000 gratuits par mois). La caméra est placée en altitude
    au-dessus de la mer grâce à l'altitude du sol de l'IGN (`elevation.js`, `?elev=1` sur `/api/trip` et `/api/route`).
    Le métro sous terre reste dans le tunnel en 3D. Les « Photorealistic 3D Tiles » (Map Tiles API) ne sont pas
    disponibles pour les comptes facturés dans l'Espace économique européen.
- **Tableau de bord** (`public/dashboard.js`) :
  - mini-carte ronde orientée dans le sens de la marche, avec la ligne, ses arrêts et les bus autour ; agrandie (⤢),
    un clic sur un bus le fait suivre, même s'il est d'une autre ligne ;
  - prochains arrêts avec l'heure de passage corrigée et le temps restant, arrêts passés grisés, progression de la course ;
  - correspondances au prochain arrêt (autres lignes, une par direction, avec le temps d'attente ; ● = temps réel) ;
  - annonce « Prochain arrêt » à 150 m de chaque arrêt, lue à voix haute si « 🔊 Annonces » est activé ;
  - sur écran étroit, le panneau des arrêts se replie (bouton « ☰ Arrêts ») et la mini-carte passe en haut.
- Carte : [MapLibre GL JS](https://maplibre.org) (servi depuis `node_modules`) + tuiles gratuites [OpenFreeMap](https://openfreemap.org).
- `GET /api/trip?id=TRIP` : une course complète (arrêts, heures corrigées, retard à chaque arrêt, tracé routier).
- `GET /api/route?route=ID` : tracé routier de la ligne, sens par sens (mode simulation).

## Application sur téléphone

Le site est une application web installable (manifeste `public/manifest.webmanifest`, icônes `public/icons/`,
service worker `public/sw.js` qui garde en cache les bibliothèques pour un lancement rapide, jamais les données).
- iPhone : ouvrir https://ilevia-live-map.web.app dans **Safari** → bouton Partager → **Sur l'écran d'accueil**.
- Android : Chrome → menu ⋮ → **Installer l'application**.
L'application s'ouvre en plein écran ; le bouton « 3D » de la carte et les liens des bulles ouvrent la vue 3D
dans l'application (« ← Carte » pour revenir).

Mise en ligne : `npm run deploy` (projet Firebase `ilevia-live-map`, compte lié au dossier). Les tracés, voies du
métro et arbres déjà en cache (`cache/`) sont envoyés avec le site ; en ligne, le serveur n'interroge pas OpenStreetMap.
Pour la vue Photo en ligne, la clé `GOOGLE_TILES_KEY` doit autoriser `https://ilevia-live-map.web.app/*`.
