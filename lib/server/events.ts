/**
 * Server-side ledger writer. The server is the only writer for on-chain actions (deposit, withdraw, faucet,
 * trade, blocked transactions) because it knows the real transaction signature. Rows are tagged
 * source = "server", verified = true. Rows with a signature are deduplicated by the unique index (migration 002).
 */

import { getSupabaseAdminClient } from "../supabase/client";

export interface ServerArenaEvent {
  event_type: string;
  status: "SUCCESS" | "BLOCKED" | "HALTED";
  actor_pubkey: string;
  vault_pubkey: string;
  tx_signature?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  details?: Record<string, unknown>;
}

export async function recordArenaEvent(row: ServerArenaEvent): Promise<void> {
  try {
    const supabase = getSupabaseAdminClient();
    if (!supabase) return;

    // Every row written here is server-originated and verified (migration 002 adds the columns).
    const withProvenance = { ...row, tx_signature: row.tx_signature ?? null, source: "server", verified: true };
    const withoutProvenance = { ...row, tx_signature: row.tx_signature ?? null };

    const write = async (record: Record<string, unknown>) => {
      if (record.tx_signature) {
        return supabase.from("arena_events").upsert(record, { onConflict: "tx_signature", ignoreDuplicates: true });
      }
      return supabase.from("arena_events").insert(record);
    };

    let { error } = await write(withProvenance);
    const code = (error as { code?: string } | null)?.code;
    // 42703 undefined column / PGRST204 unknown column: migration 002 not applied yet. 42P10: no unique index yet.
    if (error && (code === "42703" || code === "PGRST204" || code === "42P10")) {
      ({ error } = await (code === "42P10"
        ? supabase.from("arena_events").insert(withProvenance)
        : write(withoutProvenance)));
    }
  } catch {
    // Telemetry must never break a user action
  }
}
