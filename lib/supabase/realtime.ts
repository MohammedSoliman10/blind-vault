/**
 * Supabase Realtime Telemetry & Live Event Subscription Handler (T022)
 *
 * Subscribes to the `arena_events` table over Supabase Realtime WebSocket replication
 * and manages spectator Presence tracking. Client writes are routed to /api/arena-events
 * so that browser clients never attempt unauthorized direct table mutations.
 */

import { getSupabaseClient } from "./client";
import { DEMO } from "../solana/demo-addresses";

export type ArenaEventType =
  | "ATTACK_BLOCKED"
  | "TRADE_EXECUTED"
  | "DEPOSIT"
  | "WITHDRAW"
  | "CIRCUIT_BREAKER_TRIPPED"
  | "EMERGENCY_EXIT"
  | "EMERGENCY_EXIT_EXECUTED"
  | "MARKET_SHOCK"
  | "GUEST_FAUCET"
  | "SIGNAL_EVALUATED"
  | "CONTRACT_INITIALIZED"
  | "TDX_ATTESTATION";

export interface ArenaEvent {
  id: string;
  eventType: ArenaEventType;
  attackType?: "PEEK_STRATEGY" | "OPERATOR_WITHDRAW" | "OVERSIZED_SWAP" | "CIRCUIT_BREAKER" | "ROGUE_AI_INJECTION";
  status: "BLOCKED" | "SUCCESS" | "HALTED";
  actor: string;
  vault: string;
  txSignature: string | null;
  errorCode?: string | null;
  errorMessage?: string;
  timestamp: string;
  explorerUrl: string;
  proofType?: "ENCLAVE_ACL" | "L1_PREFLIGHT" | "DEVNET_TX" | "SYSTEM" | "LOCAL_MODEL" | "SIMULATION";
  /** true only for rows the relayer wrote itself (it knows the real signature); browser-reported rows are false */
  verified?: boolean;
  source?: "server" | "client" | "local";
  details?: Record<string, any>;
}

type EventListener = (event: ArenaEvent) => void;
type PresenceListener = (count: number) => void;

const localListeners: Set<EventListener> = new Set();
const presenceListeners: Set<PresenceListener> = new Set();
let activePresenceCount = 1;

export const DEFAULT_PROGRAM_ID =
  DEMO.programId;

/**
 * Validates whether a signature string is an authentic 87-88 character Base58 Solana tx signature.
 */
export function isRealSolanaTxSignature(sig?: string | null): boolean {
  if (!sig || typeof sig !== "string") return false;
  return /^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(sig.trim());
}

/**
 * Returns a valid Solana Explorer URL:
 * - If a real Devnet tx signature is present: links to /tx/<sig>?cluster=devnet
 * - Otherwise: links to the deployed Program ID /address/<progId>?cluster=devnet
 */
export function getExplorerUrl(sig?: string | null, programId = DEFAULT_PROGRAM_ID): string {
  if (isRealSolanaTxSignature(sig)) {
    return `https://explorer.solana.com/tx/${sig!.trim()}?cluster=devnet`;
  }
  return `https://explorer.solana.com/address/${programId}?cluster=devnet`;
}

/**
 * Normalizes database row or payload to strongly typed ArenaEvent.
 */
export function normalizeEvent(row: any): ArenaEvent {
  const sig = row.tx_signature || row.signature || row.txSignature || null;
  const isReal = isRealSolanaTxSignature(sig);
  const cleanSig = isReal ? sig : null;
  const vault = row.vault_pubkey || row.vault || DEFAULT_PROGRAM_ID;

  let proofType: "ENCLAVE_ACL" | "L1_PREFLIGHT" | "DEVNET_TX" | "SYSTEM" | "LOCAL_MODEL" | "SIMULATION" = "L1_PREFLIGHT";
  if (isReal) {
    proofType = "DEVNET_TX";
  } else if (
    row.error_code === "TeeAccessDenied" ||
    row.error_code === "TeeAccountHidden" ||
    row.error_code === "IntelTDXHardwareAcl" ||
    row.attack_type === "PEEK_STRATEGY" ||
    (row.details && row.details.attackType === "PEEK_STRATEGY")
  ) {
    proofType = "ENCLAVE_ACL";
  }

  return {
    id: row.id?.toString() || "evt-" + Math.random().toString(36).substring(2, 9),
    eventType: (row.event_type || row.eventType || "ATTACK_BLOCKED") as ArenaEventType,
    attackType: row.details?.attackType || row.metadata?.attackType || row.attackType,
    status: row.status || (row.error_code ? "BLOCKED" : "SUCCESS"),
    actor: row.actor_pubkey || row.actor || "AnonymousGuest",
    vault,
    txSignature: cleanSig,
    errorCode: row.error_code || row.errorCode || null,
    errorMessage: row.error_message || row.errorMessage || "Action verified",
    timestamp: row.created_at || row.timestamp || new Date().toISOString(),
    explorerUrl: getExplorerUrl(cleanSig, vault),
    proofType,
    verified: row.verified === true,
    source: row.source === "client" ? "client" : row.source === "server" ? "server" : "local",
    details: row.details || row.metadata || {},
  };
}

/**
 * Subscribes to real-time arena events streamed from Supabase.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeToArenaEvents(onEvent: EventListener): () => void {
  localListeners.add(onEvent);

  const supabase = getSupabaseClient();
  if (!supabase) {
    return () => localListeners.delete(onEvent);
  }

  const channel = supabase
    .channel("realtime:arena")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "arena_events" },
      (payload) => {
        const event = normalizeEvent(payload.new);
        onEvent(event);
      }
    )
    .subscribe();

  return () => {
    localListeners.delete(onEvent);
    supabase.removeChannel(channel);
  };
}

/**
 * Subscribes to active spectator Presence tracking.
 */
export function subscribeToPresence(userPubkey: string, onCountChange: PresenceListener): () => void {
  presenceListeners.add(onCountChange);
  onCountChange(activePresenceCount);

  const supabase = getSupabaseClient();
  if (!supabase) {
    return () => presenceListeners.delete(onCountChange);
  }

  const presenceChannel = supabase.channel("realtime:arena-presence", {
    config: { presence: { key: userPubkey || "guest-" + Math.random().toString(36).slice(2, 6) } },
  });

  presenceChannel
    .on("presence", { event: "sync" }, () => {
      const state = presenceChannel.presenceState();
      const count = Math.max(1, Object.keys(state).length);
      activePresenceCount = count;
      presenceListeners.forEach((fn) => fn(count));
    })
    .subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        await presenceChannel.track({ online_at: new Date().toISOString() });
      }
    });

  return () => {
    presenceListeners.delete(onCountChange);
    supabase.removeChannel(presenceChannel);
  };
}

const guestTokens = new Map<string, { token: string; expiresAt: number }>();

/** Guest-session token (HMAC bound to the pubkey), cached in memory only. */
async function getGuestToken(pubkey: string): Promise<{ token: string; expiresAt: number } | null> {
  const cached = guestTokens.get(pubkey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached;
  try {
    const res = await fetch("/api/guest-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pubkey }),
    });
    if (!res.ok) return null;
    const session = await res.json();
    guestTokens.set(pubkey, session);
    return session;
  } catch {
    return null;
  }
}

/**
 * Records an arena event.
 *  1. Always broadcasts locally to in-browser listeners for instant UI updates.
 *  2. Only when `persist` is true (attack-lab results that the browser itself observed) is it also posted to
 *     /api/arena-events with a guest-session token. That row is stored as client-reported / unverified.
 *     On-chain actions (deposit, withdraw, faucet, trade) are written to the ledger by the relayer, which
 *     knows the real transaction signature, so they are NOT posted from the browser.
 */
export async function emitArenaEvent(
  eventInput: Omit<ArenaEvent, "id" | "explorerUrl">,
  options: { persist?: boolean } = {}
): Promise<ArenaEvent> {
  const event = normalizeEvent({
    ...eventInput,
    id: "evt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
  });
  // A browser-originated event is never "verified"
  event.verified = false;
  event.source = "local";

  localListeners.forEach((fn) => {
    try {
      fn(event);
    } catch (err) {
      console.warn("Error in local event subscriber:", err);
    }
  });

  if (options.persist && typeof window !== "undefined") {
    getGuestToken(event.actor)
      .then((session) => {
        if (!session) return;
        return fetch("/api/arena-events", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-guest-token": session.token,
            "x-guest-expires": String(session.expiresAt),
          },
          body: JSON.stringify({
            event_type: event.eventType,
            status: event.status,
            actor_pubkey: event.actor,
            vault_pubkey: DEMO.programId,
            error_code: event.errorCode,
            error_message: event.errorMessage,
            details: {
              attackType: event.attackType,
              ...(event.details || {}),
            },
          }),
        });
      })
      .catch((err) => {
        console.warn("Non-fatal error logging event to /api/arena-events:", err?.message);
      });
  }

  return event;
}
