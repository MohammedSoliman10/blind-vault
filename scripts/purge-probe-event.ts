/**
 * Deletes ONE Proof Ledger row by id (for example a forged or mistaken probe event).
 * DRY RUN BY DEFAULT.
 *   npm run purge:event -- <event-uuid>             # shows the row
 *   npm run purge:event -- <event-uuid> --execute   # deletes it
 * Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 */
import { getSupabaseAdminClient } from "../lib/supabase/client";

async function main() {
  const id = process.argv[2];
  const execute = process.argv.includes("--execute");
  if (!id || id.startsWith("--")) throw new Error("Usage: purge:event -- <event-uuid> [--execute]");

  const supabase = getSupabaseAdminClient();
  if (!supabase) throw new Error("Supabase is not configured (service-role key missing).");

  const { data, error } = await supabase.from("arena_events").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    console.log("No row with that id.");
    return;
  }
  console.log("Row:", JSON.stringify(data, null, 2));
  if (!execute) {
    console.log("\nDry run. Re-run with --execute to delete this row.");
    return;
  }
  const del = await supabase.from("arena_events").delete().eq("id", id);
  if (del.error) throw new Error(del.error.message);
  console.log("Deleted.");
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
