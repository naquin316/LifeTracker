import { cached, cacheGet, cacheSet, countToday } from "./cache";
import { PLACE_LOOKUPS_PER_DAY, STAY_MIN_SECONDS, STAY_RADIUS_M } from "./config";
import { gridKey, haversineMeters } from "./geo";
import { matchGeofence } from "./geofences";
import { hasGoogleKey, nearbyPlaces, reverseGeocode } from "./google";
import type { LocationSource, ResolvedPlace } from "./types";

// Address types that mean we pinned an exact spot rather than a vague area.
const PRECISE_TYPES = new Set([
  "street_address",
  "premise",
  "subpremise",
  "establishment",
  "point_of_interest",
]);

// POI types worth naming as a "venue" (vs a plain road/locality).
const VENUE_TYPES = new Set([
  "store",
  "restaurant",
  "food",
  "gym",
  "school",
  "church",
  "park",
  "shopping_mall",
  "supermarket",
  "lodging",
  "cafe",
  "bar",
  "gas_station",
  "hospital",
  "doctor",
  "pharmacy",
  "bank",
  "library",
  "movie_theater",
  "stadium",
  "tourist_attraction",
  "amusement_park",
]);

// Sub-POIs / noise we never want as the headline name (an ATM inside a store,
// a parking lot, a single product listing, etc.).
const JUNK_TYPES = new Set([
  "atm",
  "parking",
  "post_box",
  "finance",
  "storage",
  "real_estate_agency",
]);

// A named venue must be at least this close to count as "where they are".
const VENUE_MAX_DISTANCE_M = 70;

export interface ResolveArgs {
  lat: number;
  lon: number;
  accuracy: number | null;
  source: LocationSource;
  /** The person has stopped here (a stay, or a live dwell). Only then may a paid
   *  Google lookup run; otherwise only the cache is read. Default: false. */
  stopped?: boolean;
}

const PLACE_MAX_AGE = 30 * 24 * 3600; // place names are stable; refresh monthly
const FAILED_RETRY_SEC = 3600; // a refused/failed lookup is retried at most hourly per cell

class CapReached extends Error {}

/** Where a member has been sitting, for live positions. Reset when they move
 *  more than STAY_RADIUS_M from it. In memory: a restart just delays naming. */
const dwells = new Map<string, { lat: number; lon: number; since: number }>();

/**
 * The spot a member has stayed at for at least STAY_MIN_SECONDS (within
 * STAY_RADIUS_M), or null while they are moving. Returning the first fix of
 * the dwell, not the latest, keeps GPS jitter from landing in a new cache
 * cell (a new paid lookup) on every poll.
 */
export function dwellAnchor(
  member: string,
  lat: number,
  lon: number,
  nowTs: number,
): { lat: number; lon: number } | null {
  const d = dwells.get(member);
  if (!d || haversineMeters(d.lat, d.lon, lat, lon) > STAY_RADIUS_M) {
    dwells.set(member, { lat, lon, since: nowTs });
    return null;
  }
  return nowTs - d.since >= STAY_MIN_SECONDS ? { lat: d.lat, lon: d.lon } : null;
}

/** Paid Google lookup, counted against the daily cap. Throws CapReached past it. */
function paidLookup(lat: number, lon: number): Promise<ResolvedPlace | null> {
  if (countToday("place-lookups", 0) >= PLACE_LOOKUPS_PER_DAY) {
    const refused = countToday("place-refused");
    if (refused === 1 || refused % 100 === 0) {
      console.warn(
        `[places] daily cap of ${PLACE_LOOKUPS_PER_DAY} paid lookups reached; refused ${refused} today (UTC)`,
      );
    }
    throw new CapReached();
  }
  countToday("place-lookups");
  return lookup(lat, lon);
}

/**
 * Best-guess place for a coordinate. Combines a nearby-POI lookup (to name a
 * venue) with reverse-geocoding (for a street address), caches the result by
 * ~11m grid cell (empty answers too), and tags how confident the naming is.
 * Every paid Google call in the app goes through here: see `mayPay`.
 *
 * Returns null when there's no Google key configured (UI falls back to coords).
 */
export async function resolvePlace(
  args: ResolveArgs,
): Promise<ResolvedPlace | null> {
  // User-defined geofences win over Google (fixes mislabeled spots, no API call).
  const fence = matchGeofence(args.lat, args.lon);
  if (fence) {
    const guessed = args.source === "interpolated" || args.source === "predicted";
    return {
      name: fence.name,
      address: fence.address ?? null,
      placeId: null,
      confidence: guessed ? "guessed" : "real",
      source: "geofence",
      alternatives: [],
    };
  }

  if (!hasGoogleKey()) return null;

  const key = gridKey(args.lat, args.lon, 4);
  const guessed = args.source === "interpolated" || args.source === "predicted";
  // Pay only for a recorded fix where someone has stopped, never for a moving
  // or synthesized position, and not again within an hour of a failure.
  const mayPay =
    args.stopped === true &&
    !guessed &&
    cacheGet("place-failed", key, FAILED_RETRY_SEC) === null;

  let resolved: ResolvedPlace | null = null;
  if (!mayPay) {
    resolved = cacheGet<ResolvedPlace>("place", key, PLACE_MAX_AGE);
  } else {
    try {
      resolved = await cached<ResolvedPlace | null>(
        "place",
        key,
        () => paidLookup(args.lat, args.lon),
        PLACE_MAX_AGE,
      );
    } catch (err) {
      if (!(err instanceof CapReached)) {
        cacheSet("place-failed", key, (err as Error).message);
        console.warn(`[places] lookup failed at ${key}: ${(err as Error).message}`);
      }
    }
  }
  if (!resolved) return null;

  // A synthesized position can never yield a "real" place, regardless of cache.
  if (guessed) {
    return { ...resolved, confidence: "guessed", source: args.source };
  }
  return resolved;
}

/** Today's and yesterday's paid-lookup counts (UTC days), for the cost watch. */
export function placeUsage(now = new Date()) {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const y = new Date(now.getTime() - 86400_000);
  const read = (d: Date) => ({
    day: day(d),
    lookups: cacheGet<number>("place-lookups", day(d)) ?? 0,
    refused: cacheGet<number>("place-refused", day(d)) ?? 0,
  });
  return { cap: PLACE_LOOKUPS_PER_DAY, today: read(now), yesterday: read(y) };
}

async function lookup(lat: number, lon: number): Promise<ResolvedPlace | null> {
  const [places, geo] = await Promise.all([
    nearbyPlaces(lat, lon),
    reverseGeocode(lat, lon),
  ]);

  // Real, close, non-junk venues only — nearest first.
  const venues = places
    .map((p) => ({ p, dist: haversineMeters(lat, lon, p.lat, p.lon) }))
    .filter(
      ({ p, dist }) =>
        dist <= VENUE_MAX_DISTANCE_M &&
        p.types.some((t) => VENUE_TYPES.has(t)) &&
        !p.types.some((t) => JUNK_TYPES.has(t)),
    )
    .sort((a, b) => a.dist - b.dist);

  const best = venues[0]?.p ?? null;
  const address = geo?.address ?? best?.vicinity ?? null;

  if (best) {
    // A genuine venue right here → name it. Very close ⇒ "real".
    return {
      name: best.name,
      address,
      placeId: best.placeId ?? geo?.placeId ?? null,
      confidence: venues[0].dist <= 40 ? "real" : "guessed",
      source: "places_match",
      alternatives: venues
        .slice(1, 4)
        .map(({ p }) => ({ name: p.name, placeId: p.placeId })),
    };
  }

  // No venue here (e.g. a home) → use the street address.
  if (address) {
    const precise = geo?.types.some((t) => PRECISE_TYPES.has(t)) ?? false;
    return {
      name: null,
      address,
      placeId: geo?.placeId ?? null,
      confidence: precise ? "real" : "guessed",
      source: "places_match",
      alternatives: [],
    };
  }

  return null;
}
