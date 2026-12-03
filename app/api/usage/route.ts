import { NextResponse } from "next/server";
import { placeUsage } from "@/lib/places";

export const dynamic = "force-dynamic";

/** Paid Google place lookups today and yesterday (UTC), read by the Mac's daily cost watch. */
export function GET() {
  return NextResponse.json(placeUsage());
}
