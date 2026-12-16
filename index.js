// Point d'entrée Firebase (Cloud Functions) : la fonction « app » sert la page et l'API.
// Le dossier du code est en lecture seule : le cache (GTFS, tracés) est copié dans /tmp au réveil.
import fs from 'node:fs';
import path from 'node:path';
import { onRequest } from 'firebase-functions/v2/https';

const BUNDLED = path.join(import.meta.dirname, 'cache');
process.env.CACHE_DIR ??= '/tmp/cache';
process.env.OFFLINE_SHAPES ??= '1'; // tracés déjà calculés et envoyés avec le site : pas d'appel à Overpass / OSRM
fs.mkdirSync(process.env.CACHE_DIR, { recursive: true });
// Copie récursive (cache/trees/… compris), en gardant les dates d'origine (pour savoir quand retélécharger le GTFS)
function copyCache(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, f.name);
    const dst = path.join(to, f.name);
    if (f.isDirectory()) { copyCache(src, dst); continue; }
    if (fs.existsSync(dst)) continue;
    fs.copyFileSync(src, dst);
    const { atime, mtime } = fs.statSync(src);
    fs.utimesSync(dst, atime, mtime);
  }
}
if (fs.existsSync(BUNDLED)) copyCache(BUNDLED, process.env.CACHE_DIR);

const { handle } = await import('./handler.js');

export const app = onRequest(
  { region: 'europe-west1', memory: '1GiB', timeoutSeconds: 120, maxInstances: 2, concurrency: 80 },
  (req, res) => handle(req, res),
);
