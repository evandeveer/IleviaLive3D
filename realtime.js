// Lecture du flux GTFS-RT d'Ilévia (horaires recalculés des bus et trams, pas du métro).
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';

const RT_URL = 'https://proxy.transport.data.gouv.fr/resource/ilevia-lille-gtfs-rt';
const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;

// Map tripId -> Map stop_sequence -> heure prévue réelle (secondes epoch)
let current = new Map();
let fetchedAt = null;

export const getRealtime = () => ({ trips: current, fetchedAt });

export async function refreshRealtime() {
  try {
    const res = await fetch(RT_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feed = FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
    const trips = new Map();
    for (const e of feed.entity) {
      const tu = e.tripUpdate;
      if (!tu?.trip?.tripId) continue;
      const byStop = new Map();
      for (const u of tu.stopTimeUpdate) {
        const time = Number(u.departure?.time ?? u.arrival?.time ?? 0);
        if (time && u.stopSequence != null) byStop.set(u.stopSequence, time);
      }
      trips.set(tu.trip.tripId, byStop);
    }
    current = trips;
    fetchedAt = new Date();
  } catch (e) {
    console.error('Flux temps réel indisponible :', e.message);
  }
}
