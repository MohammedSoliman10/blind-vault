/**
 * In-Memory Sliding Window Rate Limiter
 * Enforces per-IP request limits (Default: 10 requests per minute).
 */

interface RateLimitRecord {
  timestamps: number[];
}

const store = new Map<string, RateLimitRecord>();
const MAX_TRACKED_KEYS = 10_000;

/**
 * The client IP to rate-limit on. The LEFTMOST x-forwarded-for entry is whatever the caller sent, so it is
 * never used. We prefer x-real-ip (set by the Vercel edge) and otherwise the RIGHTMOST x-forwarded-for hop
 * (appended by the closest trusted proxy). With neither header present everything shares the "unknown" bucket
 * on purpose, rather than silently granting each request its own.
 */
export function getTrustedClientIp(headers: { get(name: string): string | null }): string {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded.split(",").map((h) => h.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return "unknown";
}

/** @deprecated use getTrustedClientIp */
export const getClientIp = getTrustedClientIp;

export function checkRateLimit(
  ip: string,
  limit: number = 10,
  windowMs: number = 60_000
): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const windowStart = now - windowMs;

  if (store.size > MAX_TRACKED_KEYS) {
    for (const [key, rec] of store) {
      if (rec.timestamps.every((ts) => ts <= windowStart)) store.delete(key);
    }
  }

  let record = store.get(ip);
  if (!record) {
    record = { timestamps: [] };
    store.set(ip, record);
  }

  // Purge expired timestamps
  record.timestamps = record.timestamps.filter((ts) => ts > windowStart);

  if (record.timestamps.length >= limit) {
    const oldest = record.timestamps[0];
    const resetIn = Math.max(0, Math.ceil((oldest + windowMs - now) / 1000));
    return {
      allowed: false,
      remaining: 0,
      resetIn,
    };
  }

  record.timestamps.push(now);
  const remaining = Math.max(0, limit - record.timestamps.length);
  return {
    allowed: true,
    remaining,
    resetIn: Math.ceil(windowMs / 1000),
  };
}

/**
 * Resets the in-memory store (used for test isolation).
 */
export function resetRateLimitStore(): void {
  store.clear();
  memoryGrants.clear();
  memoryBuckets.clear();
  injectedStore = undefined;
}

import { getSupabaseAdminClient } from "../supabase/client";

// ---------------------------------------------------------------------------
// Durable limiter (Supabase) with an in-memory fallback
// ---------------------------------------------------------------------------

export interface DurableLimitResult {
  allowed: boolean;
  remaining: number;
  resetIn: number;
  /** true when the durable store could not be used and the decision came from the fallback policy */
  degraded?: boolean;
}

export interface DurableStore {
  bump(bucket: string, limit: number, windowSeconds: number): Promise<DurableLimitResult>;
  /** Idempotent faucet grant: "granted" the first time for a pubkey, "exists" afterwards. */
  claimFaucetGrant(pubkey: string): Promise<"granted" | "exists">;
}

let injectedStore: DurableStore | null | undefined;

/** Tests inject a store (or a failing one); pass undefined to restore the default. */
export function setDurableStoreForTests(store: DurableStore | null | undefined): void {
  injectedStore = store;
}

const memoryGrants = new Set<string>();
const memoryBuckets = new Map<string, { windowStart: number; count: number }>();

const memoryStore: DurableStore = {
  async bump(bucket, limit, windowSeconds) {
    const now = Date.now();
    let rec = memoryBuckets.get(bucket);
    if (!rec || now - rec.windowStart >= windowSeconds * 1000) {
      rec = { windowStart: now, count: 0 };
      memoryBuckets.set(bucket, rec);
    }
    rec.count += 1;
    const resetIn = Math.max(0, Math.ceil((rec.windowStart + windowSeconds * 1000 - now) / 1000));
    return { allowed: rec.count <= limit, remaining: Math.max(0, limit - rec.count), resetIn };
  },
  async claimFaucetGrant(pubkey) {
    if (memoryGrants.has(pubkey)) return "exists";
    memoryGrants.add(pubkey);
    return "granted";
  },
};

function supabaseStore(): DurableStore | null {
  const supabase = getSupabaseAdminClient();
  if (!supabase) return null;
  return {
    async bump(bucket, limit, windowSeconds) {
      const { data, error } = await supabase.rpc("bump_rate_limit", {
        p_bucket: bucket,
        p_limit: limit,
        p_window_seconds: windowSeconds,
      });
      if (error) throw new Error(error.message);
      const row = Array.isArray(data) ? data[0] : data;
      return { allowed: !!row.allowed, remaining: Number(row.remaining), resetIn: Number(row.reset_in) };
    },
    async claimFaucetGrant(pubkey) {
      const { error } = await supabase.from("faucet_grants").insert({ pubkey });
      if (!error) return "granted";
      if ((error as { code?: string }).code === "23505") return "exists";
      throw new Error(error.message);
    },
  };
}

function activeStore(): DurableStore {
  if (injectedStore) return injectedStore;
  return supabaseStore() ?? memoryStore;
}

/**
 * Atomic fixed-window limiter shared by every serverless instance (Supabase `bump_rate_limit`), falling back
 * to process memory when Supabase is not configured (local dev, tests).
 *
 * FAILURE MODE (decided explicitly): when the durable store errors,
 *   - `failClosed: true`  (money path: faucet mints, paid scrapes) -> the request is DENIED,
 *   - otherwise (read-only / cheap routes)                          -> the request is ALLOWED with a logged warning.
 * Silently failing open on the money path is what made the original finding worse.
 */
export async function checkRateLimitDurable(
  key: string,
  limit: number,
  windowMs: number,
  options: { failClosed?: boolean } = {}
): Promise<DurableLimitResult> {
  try {
    return await activeStore().bump(key, limit, Math.max(1, Math.ceil(windowMs / 1000)));
  } catch (err: any) {
    console.warn(`Durable rate-limit store error for "${key}": ${err?.message || err}`);
    return options.failClosed
      ? { allowed: false, remaining: 0, resetIn: 60, degraded: true }
      : { allowed: true, remaining: limit, resetIn: 60, degraded: true };
  }
}

/** "granted" on the first claim for a pubkey, "exists" afterwards; throws if the store is unavailable. */
export async function claimFaucetGrant(pubkey: string): Promise<"granted" | "exists"> {
  return activeStore().claimFaucetGrant(pubkey);
}
