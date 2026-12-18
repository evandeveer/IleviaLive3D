// Lecture du flux GTFS-RT d'Ilévia (horaires recalculés des bus et trams, pas du métro).
// Le flux ne donne, pour chaque course, que les arrêts à venir avec leur heure de départ prévue (à la seconde),
// et marque les arrêts supprimés (déviation, course partielle). D'une lecture à l'autre, on retient l'heure à
// laquelle chaque arrêt a disparu du flux : c'est l'heure de départ observée du bus.
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';

const RT_URL = 'https://proxy.transport.data.gouv.fr/resource/ilevia-lille-gtfs-rt';
const { FeedMessage, TripUpdate, TripDescriptor } = GtfsRealtimeBindings.transit_realtime;
const { SKIPPED, NO_DATA } = TripUpdate.StopTimeUpdate.ScheduleRelationship;
const { CANCELED, DELETED } = TripDescriptor.ScheduleRelationship;
const HISTORY_S = 6 * 3600; // une course absente du flux depuis plus longtemps est oubliée

// tripId -> { stops: Map stop_sequence -> { time (secondes epoch), skipped }, canceled }
let current = new Map();
let fetchedAt = null;
let feedTime = null; // heure des données (en-tête du flux, secondes epoch) : en général 20 à 30 s avant la lecture
// tripId -> { departed: Map stop_sequence -> heure de départ observée, firstSeq, pred, seenAt, goneAt }
const history = new Map();

export const getRealtime = () => ({ trips: current, fetchedAt, feedTime, history });

export async function refreshRealtime() {
  try {
    const res = await fetch(RT_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feed = FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
    const H = Number(feed.header?.timestamp) || Math.round(Date.now() / 1000);
    const trips = new Map();
    for (const e of feed.entity) {
      const tu = e.tripUpdate;
      if (!tu?.trip?.tripId) continue;
      const stops = new Map();
      for (const u of tu.stopTimeUpdate) {
        if (u.stopSequence == null || u.scheduleRelationship === NO_DATA) continue;
        const time = Number(u.departure?.time ?? u.arrival?.time ?? 0);
        const skipped = u.scheduleRelationship === SKIPPED;
        if (time || skipped) stops.set(u.stopSequence, { time, skipped });
      }
      const rel = tu.trip.scheduleRelationship;
      trips.set(tu.trip.tripId, { stops, canceled: rel === CANCELED || rel === DELETED });
    }
    if (H !== feedTime) remember(trips, H);
    current = trips;
    feedTime = H;
    fetchedAt = new Date();
  } catch (e) {
    console.error('Flux temps réel indisponible :', e.message);
  }
}

// Compare la nouvelle lecture à la précédente : les arrêts qui ne sont plus listés ont été quittés entre les deux
// lectures, à l'heure qui était prévue (ramenée dans cet intervalle). Un arrêt qui disparaît alors que le bus
// n'y était attendu que bien plus tard n'est pas retenu : le flux retire parfois un instant le terminus d'une
// course pas encore partie, puis le relisté.
const PLAUSIBLE_EARLY_S = 120; // un bus repart rarement plus de 2 min avant l'heure prévue par Ilévia
function remember(trips, H) {
  for (const [id, rt] of trips) {
    let firstSeq = Infinity;
    const pred = new Map();
    for (const [seq, u] of rt.stops) {
      if (u.skipped) continue;
      pred.set(seq, u.time);
      if (seq < firstSeq) firstSeq = seq;
    }
    const h = history.get(id);
    const departed = h?.departed ?? new Map();
    if (h && h.seenAt === feedTime && firstSeq > h.firstSeq) {
      for (const [seq, time] of h.pred) {
        if (seq < firstSeq && time <= H + PLAUSIBLE_EARLY_S) departed.set(seq, Math.min(H, Math.max(h.seenAt, time)));
      }
    }
    for (const seq of departed.keys()) if (seq >= firstSeq) departed.delete(seq); // arrêt de nouveau listé : pas encore quitté
    history.set(id, { departed, firstSeq, pred, seenAt: H, goneAt: null });
  }
  for (const [id, h] of history) {
    if (trips.has(id)) continue;
    h.goneAt ??= H; // course sortie du flux : terminée (ou supprimée)
    if (H - h.seenAt > HISTORY_S) history.delete(id);
  }
}
