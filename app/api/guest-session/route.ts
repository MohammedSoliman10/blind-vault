import { NextRequest, NextResponse } from "next/server";
import { checkRateLimitDurable, getTrustedClientIp } from "../../../lib/server/rate-limit";
import { mintGuestToken } from "../../../lib/server/guest-session";

export const dynamic = "force-dynamic";

const PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Issues a 2-hour HMAC token bound to a pubkey. Used to authenticate client-reported ledger events. */
export async function POST(req: NextRequest) {
  const limit = await checkRateLimitDurable(`guest-session:${getTrustedClientIp(req.headers)}`, 20, 60_000);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": String(limit.resetIn) } });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }
  const pubkey = typeof body?.pubkey === "string" ? body.pubkey : "";
  if (!PUBKEY_PATTERN.test(pubkey)) {
    return NextResponse.json({ error: "pubkey must be a base58 address" }, { status: 400 });
  }

  const session = mintGuestToken(pubkey);
  if (!session) {
    return NextResponse.json({ error: "Guest sessions are not configured (GUEST_SESSION_SECRET missing)" }, { status: 503 });
  }
  return NextResponse.json(session);
}
