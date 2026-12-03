import { NextResponse } from "next/server";
import { buildCurrent } from "@/lib/current";
import { getLiveLocations } from "@/lib/halive";
import { dwellAnchor, resolvePlace } from "@/lib/places";
import { predictIfStale } from "@/lib/predict";

export const dynamic = "force-dynamic";

/**
 * Current best-known position for every member.
 * - Live: read straight from HA (device_tracker.life360_*, ~5s fresh).
 * - Fallback (HA unreachable): latest DB fix, predicted when stale.
 * Every position is place-named via geofences or the cache; a paid Google
 * lookup only runs once a member has stayed put (dwellAnchor), never for a
 * moving or predicted position. Four things poll this every 20-60 s.
 */
export async function GET() {
  try {
    const now = Math.floor(Date.now() / 1000);
    const live = await getLiveLocations(now);
    const base = live ?? buildCurrent(now);

    const enriched = await Promise.all(
      base.map(async (loc) => {
        // If the latest fix is stale, try to predict where they are now.
        const predicted = loc.stale ? predictIfStale(loc.member, now) : null;
        const target = predicted ?? loc;
        const anchor = predicted ? null : dwellAnchor(loc.member, loc.lat, loc.lon, now);

        const place = await resolvePlace({
          lat: anchor?.lat ?? target.lat,
          lon: anchor?.lon ?? target.lon,
          accuracy: null,
          source: target.source,
          stopped: anchor !== null,
        });
        return { ...target, place };
      }),
    );

    return NextResponse.json({ now, live: live !== null, locations: enriched });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message },
      { status: 500 },
    );
  }
}
