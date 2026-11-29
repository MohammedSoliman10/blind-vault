import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdminClient } from "../../../lib/supabase/client";
import { checkRateLimitDurable } from "../../../lib/server/rate-limit";
import { verifyGuestToken } from "../../../lib/server/guest-session";

export const dynamic = "force-dynamic";

/**
 * Client-reported ledger telemetry. The server is the only VERIFIED writer (relay routes insert with
 * source = 'server', verified = true). This endpoint stays for things only the browser can observe, and it is
 * narrow on purpose:
 *   - Origin/Referer must match this deployment (403),
 *   - a guest-session token bound to actor_pubkey is required (401),
 *   - 30 events / minute / pubkey,
 *   - an event-type allowlist, no transaction signature, clamped string and payload sizes,
 *   - rows are stored as source = 'client', verified = false.
 */
const CLIENT_EVENT_TYPES = new Set(["ATTACK_BLOCKED", "TDX_ATTESTATION", "CIRCUIT_BREAKER_TRIPPED", "MARKET_SHOCK"]);
const CLIENT_STATUSES = new Set(["BLOCKED", "SUCCESS", "HALTED"]);
const PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_DETAILS_CHARS = 3500;

function originMatchesDeployment(req: NextRequest): boolean {
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host;
  const candidate = req.headers.get("origin") || req.headers.get("referer");
  if (!candidate || !host) return false;
  try {
    return new URL(candidate).host === host;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  if (!originMatchesDeployment(req)) {
    return NextResponse.json({ error: "Origin not allowed" }, { status: 403 });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const { event_type, status, actor_pubkey, vault_pubkey, error_code, error_message, details } = body || {};

  if (typeof actor_pubkey !== "string" || !PUBKEY_PATTERN.test(actor_pubkey)) {
    return NextResponse.json({ error: "actor_pubkey must be a base58 address" }, { status: 400 });
  }
  if (!verifyGuestToken(actor_pubkey, req.headers.get("x-guest-token"), req.headers.get("x-guest-expires"))) {
    return NextResponse.json({ error: "Missing or invalid guest session token for actor_pubkey" }, { status: 401 });
  }

  const limit = await checkRateLimitDurable(`events:${actor_pubkey}`, 30, 60_000);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": String(limit.resetIn) } });
  }

  if (!event_type || !status || !vault_pubkey) {
    return NextResponse.json({ error: "Missing required fields: event_type, status, actor_pubkey, vault_pubkey" }, { status: 400 });
  }
  if (!CLIENT_EVENT_TYPES.has(String(event_type))) {
    return NextResponse.json({ error: "Unsupported event_type for client reporting" }, { status: 400 });
  }
  if (!CLIENT_STATUSES.has(String(status))) {
    return NextResponse.json({ error: "Unsupported status" }, { status: 400 });
  }
  if (!PUBKEY_PATTERN.test(String(vault_pubkey))) {
    return NextResponse.json({ error: "vault_pubkey must be a base58 address" }, { status: 400 });
  }

  let safeDetails: Record<string, unknown> =
    details && typeof details === "object" && !Array.isArray(details) ? { ...details } : {};
  if (JSON.stringify(safeDetails).length > MAX_DETAILS_CHARS) {
    safeDetails = { truncated: true };
  }
  safeDetails.source = "client-reported";
  delete safeDetails.txSignature;

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    // Supabase not configured (local development): the UI keeps working with local events only
    return NextResponse.json({ success: true, localOnly: true });
  }

  const row = {
    event_type: String(event_type),
    status: String(status),
    actor_pubkey,
    vault_pubkey: String(vault_pubkey),
    tx_signature: null,
    error_code: error_code ? String(error_code).slice(0, 50) : null,
    error_message: error_message ? String(error_message).slice(0, 500) : null,
    details: safeDetails,
  };

  try {
    let { data, error } = await supabase
      .from("arena_events")
      .insert({ ...row, source: "client", verified: false })
      .select("id, created_at")
      .single();
    const code = (error as { code?: string } | null)?.code;
    if (error && (code === "42703" || code === "PGRST204")) {
      // migration 002 not applied yet
      ({ data, error } = await supabase.from("arena_events").insert(row).select("id, created_at").single());
    }
    if (error) {
      console.warn("Supabase insert into arena_events warning:", error.message);
      return NextResponse.json({ success: true, warning: error.message });
    }
    return NextResponse.json({ success: true, event: data });
  } catch (err: any) {
    console.warn("Server error logging arena event:", err.message);
    return NextResponse.json({ success: true, warning: err.message });
  }
}
