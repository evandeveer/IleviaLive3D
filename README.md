# Ilévia en direct

Une carte pour voir où sont, en ce moment, les métros et les bus Ilévia de la métropole lilloise, connaître les
prochains passages à son arrêt, et suivre un bus en 3D comme si on était à bord.

![La carte du réseau en direct](docs/screenshots/carte.jpg)

## Voir le réseau en direct

- Les métros et les bus avancent sur la carte en temps réel, le long de leur vrai parcours.
- Les bus démarrent et freinent aux arrêts, ralentissent dans les virages et marquent l'arrêt aux feux rouges
  quand leur horaire montre qu'ils ont dû attendre.
- Le trafic en direct est pris en compte : dans un bouchon, le bus avance au pas, là où ça bouchonne.
- Une carte claire et épurée, sans publicités ni commerces, pour ne voir que les lignes.
- Chaque arrêt est indiqué par son pictogramme : **M** pour le métro, **B** pour le bus.
- Les bus en retard ou en avance sont pris en compte grâce aux informations publiées par Ilévia.

## Choisir ses lignes

- Toutes les lignes du réseau sont disponibles : métro, Lianes, Citadines, Corolles, Express, lignes de nuit, scolaires…
- Mets tes lignes habituelles en favoris avec l'étoile, et affiche-les toutes d'un geste.
- Pour chaque ligne, le nombre de véhicules en circulation.
- Tes choix sont gardés d'une visite à l'autre.

<p align="center">
  <img src="docs/screenshots/mobile-carte.jpg" alt="La carte sur téléphone" width="270">
  &nbsp;&nbsp;
  <img src="docs/screenshots/mobile-lignes.jpg" alt="Le choix des lignes sur téléphone" width="270">
</p>

## Les prochains passages

- Touche un arrêt pour voir les prochains passages, ligne par ligne et direction par direction.
- Chaque arrêt de bus a son côté de la rue : tu ne vois que les bus qui partent dans ta direction.
- En vert, l'horaire tient compte du trafic en temps réel ; en gris, c'est l'horaire prévu.
- Le bouton **Suivre** t'emmène directement dans le bus qui arrive.

![Les prochains passages à une station](docs/screenshots/horaires.jpg)

## Trouver son arrêt

- Cherche un arrêt par son nom, même sans les accents. Quand deux arrêts portent le même nom, la commune est indiquée.
- Le bouton de localisation te place sur la carte et ouvre les horaires de l'arrêt le plus proche.

## Suivre un bus en 3D

- Monte à bord d'un vrai bus en circulation et regarde-le rouler dans les rues de la métropole, en 3D.
- Trois points de vue : à la place du conducteur, derrière le bus, ou vu du ciel.
- Les prochains arrêts avec leur heure de passage, les correspondances, et l'annonce « Prochain arrêt » à voix haute.
- Une mini-carte pour voir les bus autour et passer de l'un à l'autre.
- Le décor suit l'heure réelle : jour, coucher de soleil ou nuit.
- La nuit, quand plus rien ne roule, une simulation parcourt la ligne à la place.

![Un bus de la Liane 5 suivi en 3D](docs/screenshots/3d-bus.jpg)

En rendu **Photo**, le bus roule dans la vraie ville en 3D, avec les bâtiments, les arbres et les routes tels qu'ils sont.

![Un bus de la ligne 14 dans le centre de Lille, en rendu Photo](docs/screenshots/3d-photo.webp)

Dans le métro, on roule dans le tunnel, on entre dans les stations souterraines et on sort sur les viaducs.

![Une rame de la ligne 1 entre en station Rihour](docs/screenshots/3d-metro.jpg)

## Sur ton téléphone

Le site s'installe comme une application, en plein écran :

- **iPhone** : ouvre le site dans Safari → bouton Partager → **Sur l'écran d'accueil**.
- **Android** : ouvre le site dans Chrome → menu ⋮ → **Installer l'application**.

## Bon à savoir

Ilévia ne publie pas la position GPS de ses véhicules. Leur place sur la carte est estimée à partir des horaires,
corrigés des retards annoncés pour les bus. Pour le métro, seuls les horaires prévus sont connus.

Ce site est un projet personnel, sans lien avec Ilévia.
