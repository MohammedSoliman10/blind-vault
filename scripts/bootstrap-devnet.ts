/**
 * Idempotent Devnet bootstrap for the shared demo vault.
 *
 * DRY RUN BY DEFAULT: it only reads the chain and prints what it WOULD do.
 *   npm run bootstrap:devnet                 # print the plan
 *   npm run bootstrap:devnet -- --execute    # perform the missing steps
 *
 * Needs SPONSOR_KEYPAIR_SECRET (the vault strategist key) and, optionally, NEXT_PUBLIC_SOLANA_RPC_URL.
 * Run it AFTER upgrading the program with the new instructions (`anchor build && anchor upgrade ...`).
 *
 * Steps (each skipped when already satisfied):
 *   1. init_pending_order      create the public PendingOrder slot for the vault
 *   2. delegate_pending_order  delegate that slot to the same TDX validator as the SealedStrategy
 *   3. reset_breaker           clear a halt left behind by earlier probes (only if the vault is halted)
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import idl from "../lib/solana/idl/blind_vault.json";
import { getDemoAddresses, DELEGATION_PROGRAM_ID } from "../lib/solana/demo-addresses";
import { getSponsorKeypair } from "../lib/server/solana";

async function main() {
  const execute = process.argv.includes("--execute");
  const strategist = getSponsorKeypair();
  if (!strategist) throw new Error("SPONSOR_KEYPAIR_SECRET is not set (it must be the vault strategist key).");

  const a = getDemoAddresses();
  const rpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const program = new anchor.Program(
    idl as any,
    new anchor.AnchorProvider(connection, new anchor.Wallet(strategist), { commitment: "confirmed" })
  );

  const vault = new PublicKey(a.vault);
  const pendingOrder = new PublicKey(a.pendingOrder);
  const programId = new PublicKey(a.programId);

  console.log(`Mode:        ${execute ? "EXECUTE" : "DRY RUN (add --execute to apply)"}`);
  console.log(`RPC:         ${rpc}`);
  console.log(`Strategist:  ${strategist.publicKey.toBase58()}`);
  console.log(`Program:     ${a.programId}`);
  console.log(`Vault:       ${a.vault}`);
  console.log(`PendingOrder ${a.pendingOrder}`);

  const programInfo = await connection.getAccountInfo(programId);
  if (!programInfo?.executable) throw new Error("The program is not deployed on this cluster.");

  const vaultInfo = await connection.getAccountInfo(vault);
  if (!vaultInfo) throw new Error("The demo vault account does not exist.");
  const vaultState: any = program.coder.accounts.decode("vaultState", vaultInfo.data);
  if (vaultState.strategist.toBase58() !== strategist.publicKey.toBase58()) {
    throw new Error(`The configured key is not this vault's strategist (vault strategist: ${vaultState.strategist.toBase58()}).`);
  }
  console.log(`\nVault state: is_halted=${vaultState.isHalted} trade_nonce=${vaultState.tradeNonce.toString()} total_shares=${vaultState.totalShares.toString()}`);

  const plan: Array<{ name: string; reason: string; run: () => Promise<string> }> = [];

  const orderInfo = await connection.getAccountInfo(pendingOrder);
  if (!orderInfo) {
    plan.push({
      name: "init_pending_order",
      reason: "PendingOrder account does not exist",
      run: () =>
        program.methods
          .initPendingOrder()
          .accounts({ vault, pendingOrder, strategist: strategist.publicKey, systemProgram: SystemProgram.programId })
          .rpc(),
    });
  }
  const delegationProgram = new PublicKey(DELEGATION_PROGRAM_ID);
  const alreadyDelegated = !!orderInfo && orderInfo.owner.equals(delegationProgram);
  if (!alreadyDelegated) {
    plan.push({
      name: "delegate_pending_order",
      reason: "PendingOrder is not delegated to the TDX validator yet",
      run: () =>
        program.methods
          .delegatePendingOrder()
          .accounts({
            vault,
            orderAccount: pendingOrder,
            bufferPendingOrder: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(pendingOrder, programId),
            delegationRecordPendingOrder: delegationRecordPdaFromDelegatedAccount(pendingOrder),
            delegationMetadataPendingOrder: delegationMetadataPdaFromDelegatedAccount(pendingOrder),
            pendingOrder,
            strategist: strategist.publicKey,
            ownerProgram: programId,
            delegationProgram,
            systemProgram: SystemProgram.programId,
          })
          .rpc(),
    });
  }
  if (vaultState.isHalted) {
    plan.push({
      name: "reset_breaker",
      reason: "The vault is halted (probably by an earlier simulate_market_move call)",
      run: () =>
        program.methods
          .resetBreaker()
          .accounts({
            vault,
            quoteVault: new PublicKey(a.quoteVault),
            targetVault: new PublicKey(a.targetVault),
            demoPool: new PublicKey(a.pool),
            poolQuoteVault: new PublicKey(a.poolQuoteVault),
            poolBaseVault: new PublicKey(a.poolBaseVault),
            strategist: strategist.publicKey,
          })
          .rpc(),
    });
  }

  if (plan.length === 0) {
    console.log("\nNothing to do: PendingOrder exists and is delegated, and the vault is not halted.");
    return;
  }

  console.log("\nPlan:");
  plan.forEach((step, i) => console.log(`  ${i + 1}. ${step.name}: ${step.reason}`));

  if (!execute) {
    console.log("\nDry run only. Re-run with --execute to apply these steps.");
    return;
  }
  for (const step of plan) {
    console.log(`\nRunning ${step.name}...`);
    console.log(`  tx: ${await step.run()}`);
  }
  console.log("\nDone.");
}

main().catch((err) => {
  console.error("bootstrap failed:", err?.message || err);
  process.exit(1);
});
