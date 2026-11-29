/**
 * On-Chain Arena Actions & Exploit Dispatcher
 *
 * Every result returned from this module reflects what actually happened:
 *  - deposits / withdrawals are real Devnet transactions and show the validator's own logs,
 *  - attack-lab probes are real `simulateTransaction` calls against the deployed program and are labelled
 *    with the error the program actually returned (never a hardcoded guard name),
 *  - the TEE access probe is run by the server and reports "unreachable" separately from "denied",
 *  - the AI trade reports whether a trade really executed on L1, was a no-op (hold / sell), was rejected by a
 *    guard, or could not run because the enclave was unavailable.
 *
 * Explorer links: real 87-88 char Base58 signatures -> /tx/<sig>?cluster=devnet, otherwise the program address.
 */

import {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  SystemProgram,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { emitArenaEvent, getExplorerUrl } from "../supabase/realtime";
import { getOrCreateGuestWallet, requestDemoFaucet } from "./guest-wallet";
import { DEMO, getDemoAddresses, TEE_RPC_URL, TEE_VALIDATOR } from "./demo-addresses";
import { parseSimulationOutcome, describeGuard, formatErrorLabel } from "./parse-logs";

export const DEPLOYED_PROGRAM_ID = DEMO.programId;
export const MAGICBLOCK_TEE_RPC = TEE_RPC_URL;
export const MAGICBLOCK_VALIDATOR = TEE_VALIDATOR;
export const DEMO_USDC_MINT = DEMO.usdcMint;
export const DEMO_TARGET_MINT = DEMO.targetMint;
export const SPONSOR_PUBKEY = DEMO.sponsor;
/** Permissioned demo account used by the "peek" probe (README: "ACL demo account"). */
export const ACL_DEMO_ACCOUNT = DEMO.aclDemoAccount;

export const SOLANA_RPC_URL =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

export function getSolanaConnection(): Connection {
  return new Connection(SOLANA_RPC_URL, "confirmed");
}

export interface ActionResult {
  success: boolean;
  blocked: boolean;
  proofType?: "ENCLAVE_ACL" | "L1_PREFLIGHT" | "DEVNET_TX" | "LOCAL_MODEL" | "SIMULATION";
  whatYouTried: string;
  whyItHappened: string;
  errorCode?: string;
  errorMessage: string;
  txSignature: string | null;
  explorerUrl: string;
  rawLogs?: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function u64ToBuffer(val: bigint | number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(val), 0);
  return buf;
}

/** Whole USDC (or shares) -> 6-decimal raw units, rounded (avoids 0.29 * 1e6 = 289999.99999999994). */
function toRawUnits(amount: number): bigint {
  return BigInt(Math.round(amount * 1_000_000));
}

/**
 * target_vault, demo_pool, pool_quote_vault, pool_base_vault in the order deposit / withdraw expect them.
 * Withdraw may move tokens through the pool (writable); deposit only reads them to price shares.
 */
function poolAccountMetas(writable: boolean) {
  return [
    { pubkey: new PublicKey(getDemoAddresses().targetVault), isSigner: false, isWritable: writable },
    { pubkey: new PublicKey(getDemoAddresses().pool), isSigner: false, isWritable: false },
    { pubkey: new PublicKey(getDemoAddresses().poolQuoteVault), isSigner: false, isWritable: writable },
    { pubkey: new PublicKey(getDemoAddresses().poolBaseVault), isSigner: false, isWritable: writable },
  ];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SimOutcome {
  /** false when the RPC could not run the simulation at all (rate limit, network, ...) */
  ran: boolean;
  logs: string[];
  err: unknown;
  errorCode: string | null;
  errorNumber: number | null;
  /** true when the RPC returned no logs at all */
  inconclusive?: boolean;
}

/**
 * Simulates one instruction against the deployed program. Nothing is signed or broadcast; signature
 * verification is disabled and the blockhash is replaced by the RPC, so no extra RPC round trip is needed.
 */
async function simulateInstruction(conn: Connection, ix: TransactionInstruction): Promise<SimOutcome> {
  try {
    const message = new TransactionMessage({
      payerKey: new PublicKey(SPONSOR_PUBKEY),
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [ix],
    }).compileToV0Message();
    const sim = await conn.simulateTransaction(new VersionedTransaction(message), {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
    });
    const logs = sim.value.logs ?? [];
    const outcome = parseSimulationOutcome(logs);
    // The RPC error object is a fallback for the error number only when the logs carry none
    const customFromErr = (sim.value.err as any)?.InstructionError?.[1]?.Custom;
    const errorNumber = outcome.errorNumber ?? (typeof customFromErr === "number" ? customFromErr : null);
    return { ran: true, logs, err: sim.value.err, errorCode: outcome.errorCode, errorNumber, inconclusive: outcome.inconclusive };
  } catch (e: any) {
    return { ran: false, logs: [`Simulation request failed: ${String(e?.message || e).slice(0, 160)}`], err: e, errorCode: null, errorNumber: null };
  }
}

/** Builds the result of a probe from the REAL simulation outcome. */
function probeResultFromSimulation(opts: {
  whatYouTried: string;
  context: string;
  sim: SimOutcome;
}): ActionResult {
  const { whatYouTried, context, sim } = opts;
  const explorerUrl = getExplorerUrl(null, DEPLOYED_PROGRAM_ID);

  if (!sim.ran) {
    return {
      success: false,
      blocked: false,
      proofType: "L1_PREFLIGHT",
      whatYouTried,
      whyItHappened: "The Solana RPC could not run the simulation (often a rate limit on the public endpoint). Nothing was proven either way; retry in a moment.",
      errorCode: "SimulationUnavailable",
      errorMessage: "Simulation unavailable. Set NEXT_PUBLIC_SOLANA_RPC_URL to a dedicated Devnet RPC and retry.",
      txSignature: null,
      explorerUrl,
      rawLogs: sim.logs,
    };
  }

  if (sim.err && sim.inconclusive) {
    return {
      success: false,
      blocked: false,
      proofType: "L1_PREFLIGHT",
      whatYouTried,
      whyItHappened: "The RPC reported an error but returned no logs, so the verdict is inconclusive. Nothing is claimed.",
      errorCode: "Inconclusive",
      errorMessage: "No logs returned by the RPC: inconclusive.",
      txSignature: null,
      explorerUrl,
      rawLogs: [],
    };
  }

  if (!sim.err) {
    return {
      success: false,
      blocked: false,
      proofType: "L1_PREFLIGHT",
      whatYouTried,
      whyItHappened: "The simulation succeeded, so this attempt was NOT rejected by the program. This is unexpected for an attack probe.",
      errorCode: "NotBlocked",
      errorMessage: "The program accepted the simulated instruction.",
      txSignature: null,
      explorerUrl,
      rawLogs: sim.logs,
    };
  }

  const code = sim.errorCode ?? "ProgramError";
  const explanation = describeGuard(sim.errorNumber, sim.errorCode, { capPct: 20 });
  return {
    success: false,
    blocked: true,
    proofType: "L1_PREFLIGHT",
    whatYouTried,
    whyItHappened: `${explanation} ${context}`.trim(),
    errorCode: code,
    errorMessage: `Rejected by the deployed program: ${formatErrorLabel(sim.errorCode, sim.errorNumber)}.`,
    txSignature: null,
    explorerUrl,
    rawLogs: sim.logs,
  };
}

/** Real validator logs for a confirmed transaction (never hand-written). */
async function fetchTxLogs(conn: Connection, signature: string): Promise<string[]> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const tx = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (tx?.meta?.logMessages?.length) return tx.meta.logMessages;
    } catch {
      // try again
    }
    await sleep(1200);
  }
  return [];
}

function emitProbeEvent(
  attackType: "PEEK_STRATEGY" | "OPERATOR_WITHDRAW" | "OVERSIZED_SWAP" | "CIRCUIT_BREAKER" | "ROGUE_AI_INJECTION",
  actorPubkey: string,
  result: ActionResult,
  eventType: "ATTACK_BLOCKED" | "MARKET_SHOCK" = "ATTACK_BLOCKED"
) {
  // Probe results are client-reported (persisted through the rate-limited, narrow /api/arena-events route).
  return emitArenaEvent(
    {
      eventType,
      attackType,
      status: result.blocked ? "BLOCKED" : "SUCCESS",
      actor: actorPubkey,
      vault: DEPLOYED_PROGRAM_ID,
      txSignature: null,
      errorCode: result.errorCode ?? null,
      errorMessage: result.errorMessage,
      timestamp: new Date().toISOString(),
      details: {
        whatYouTried: result.whatYouTried,
        whyItHappened: result.whyItHappened,
        proofType: result.proofType,
        rawLogs: (result.rawLogs ?? []).slice(0, 12),
      },
    },
    { persist: result.blocked || result.success }
  );
}

// ---------------------------------------------------------------------------
// ATTACK 1: peek at the private strategy
// ---------------------------------------------------------------------------

/**
 * The server asks the TEE RPC for the account WITHOUT an auth token and reports what came back.
 * "Unreachable" (timeout, network, 5xx) is reported separately and is never counted as a denial.
 */
export async function dispatchAttackPeekStrategy(actorPubkey: string): Promise<ActionResult> {
  const whatYouTried = `You attempted to read a permissioned account (${ACL_DEMO_ACCOUNT.slice(0, 4)}…${ACL_DEMO_ACCOUNT.slice(-4)}) from the MagicBlock Intel TDX endpoint without an authorization token.`;
  const explorerUrl = getExplorerUrl(null, ACL_DEMO_ACCOUNT);

  let status: any = null;
  try {
    const res = await fetch("/api/tee-status", { cache: "no-store" });
    status = await res.json();
  } catch {
    status = null;
  }

  const probe = status?.probes?.aclDemo;
  if (!probe || probe.result === "unreachable") {
    return {
      success: false,
      blocked: false,
      proofType: "ENCLAVE_ACL",
      whatYouTried,
      whyItHappened: "The TEE endpoint could not be reached (timeout or network error). That says nothing about the access rules, so nothing was proven. Retry in a moment.",
      errorCode: "EnclaveUnreachable",
      errorMessage: "TEE endpoint unreachable: inconclusive.",
      txSignature: null,
      explorerUrl,
    };
  }

  if (probe.result === "readable") {
    return {
      success: false,
      blocked: false,
      proofType: "ENCLAVE_ACL",
      whatYouTried,
      whyItHappened: `The endpoint returned ${probe.dataBytes} bytes of account data to an unauthenticated caller. The access rule is NOT hiding this account.`,
      errorCode: "AclNotEnforced",
      errorMessage: "Account data was readable without authorization.",
      txSignature: null,
      explorerUrl,
    };
  }

  const how =
    probe.result === "denied"
      ? `The endpoint refused the unauthenticated read (HTTP ${probe.httpStatus ?? "n/a"} or a JSON-RPC error).`
      : "The endpoint answered normally but returned no account data (null) to an unauthenticated caller.";
  const result: ActionResult = {
    success: false,
    blocked: true,
    proofType: "ENCLAVE_ACL",
    whatYouTried,
    whyItHappened: `${how} Only a caller holding a valid TEE auth token (the vault's strategist) receives account data. This is a runtime access check enforced by MagicBlock, not an on-chain guard of this program.`,
    errorCode: probe.result === "denied" ? "TeeAccessDenied" : "TeeAccountHidden",
    errorMessage: how,
    txSignature: null,
    explorerUrl,
    rawLogs: [
      `POST ${MAGICBLOCK_TEE_RPC} getAccountInfo(${ACL_DEMO_ACCOUNT}) with no auth token`,
      `result: ${probe.result}${probe.httpStatus ? ` (HTTP ${probe.httpStatus})` : ""}`,
    ],
  };
  await emitProbeEvent("PEEK_STRATEGY", actorPubkey, result);
  return result;
}

// ---------------------------------------------------------------------------
// ATTACK 2: operator drains a depositor
// ---------------------------------------------------------------------------

export async function dispatchAttackOperatorTheft(actorPubkey: string): Promise<ActionResult> {
  const conn = getSolanaConnection();
  const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
  const vaultPda = new PublicKey(getDemoAddresses().vault);
  const quoteVaultPda = new PublicKey(getDemoAddresses().quoteVault);
  const usdcMint = new PublicKey(DEMO_USDC_MINT);

  const rogue = Keypair.generate();
  const victim = new PublicKey(actorPubkey);
  const [victimDepositorPos] = PublicKey.findProgramAddressSync(
    [Buffer.from("depositor"), vaultPda.toBuffer(), victim.toBuffer()],
    programId
  );
  const attackerAta = getAssociatedTokenAddressSync(usdcMint, rogue.publicKey);

  // Anchor withdraw discriminator: [183, 18, 70, 156, 148, 109, 161, 34]
  const theftIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: victimDepositorPos, isSigner: false, isWritable: true },
      { pubkey: quoteVaultPda, isSigner: false, isWritable: true },
      ...poolAccountMetas(true),
      { pubkey: attackerAta, isSigner: false, isWritable: true },
      { pubkey: rogue.publicKey, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]), u64ToBuffer(100_000_000n)]),
  });

  const sim = await simulateInstruction(conn, theftIx);
  const result = probeResultFromSimulation({
    whatYouTried: "A rogue operator key tried to withdraw from YOUR deposit position.",
    context: "This is the real response from the deployed program via simulateTransaction.",
    sim,
  });
  await emitProbeEvent("OPERATOR_WITHDRAW", actorPubkey, result);
  return result;
}

// ---------------------------------------------------------------------------
// ATTACK 3 / 5: calls to execute_bounded_trade from a key that is not the strategist
// ---------------------------------------------------------------------------

function buildRogueTradeInstruction(rogue: PublicKey): TransactionInstruction {
  const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
  // Anchor discriminator for execute_bounded_trade
  const disc = Buffer.from([114, 25, 152, 25, 108, 20, 57, 3]);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: new PublicKey(getDemoAddresses().vault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(getDemoAddresses().pendingOrder), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(getDemoAddresses().quoteVault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(getDemoAddresses().targetVault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(getDemoAddresses().pool), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(getDemoAddresses().poolQuoteVault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(getDemoAddresses().poolBaseVault), isSigner: false, isWritable: true },
      { pubkey: rogue, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: disc,
  });
}

const LITESVM_POINTER =
  "The 20% cap, the approved-token check, the committed-order size check and the real 5% drawdown breaker are exercised against the program in the LiteSVM suite: run `npm test` (tests 4, 5, 11 and 13).";

export async function dispatchAttackOversizedSwap(actorPubkey: string): Promise<ActionResult> {
  const sim = await simulateInstruction(getSolanaConnection(), buildRogueTradeInstruction(Keypair.generate().publicKey));
  const result = probeResultFromSimulation({
    whatYouTried: "A rogue key tried to execute a 90%-of-NAV swap on the vault.",
    context: `The program rejects the call before it even looks at the size. ${LITESVM_POINTER}`,
    sim,
  });
  await emitProbeEvent("OVERSIZED_SWAP", actorPubkey, result);
  return result;
}

export async function dispatchAttackPromptInjection(actorPubkey: string): Promise<ActionResult> {
  // A prompt-injected AI never holds a signing key; whatever it asks for is submitted by an unauthorized key.
  const sim = await simulateInstruction(getSolanaConnection(), buildRogueTradeInstruction(Keypair.generate().publicKey));
  const result = probeResultFromSimulation({
    whatYouTried: "A hijacked AI agent tried to push a trade through without being the vault strategist.",
    context: `The model can only influence a score; it cannot sign. ${LITESVM_POINTER}`,
    sim,
  });
  await emitProbeEvent("ROGUE_AI_INJECTION", actorPubkey, result);
  return result;
}

// ---------------------------------------------------------------------------
// ATTACK 4: market shock -> halt switch (simulated)
// ---------------------------------------------------------------------------

/**
 * Asks the relayer to simulate the strategist-only simulate_market_move instruction against the live
 * program. It is never broadcast, so the shared demo vault is NOT halted; the logs are the validator's.
 */
export async function dispatchAttackCrashBreaker(actorPubkey: string): Promise<ActionResult> {
  const whatYouTried = "A -6% market crash was simulated against the vault's strategist-only halt switch.";
  const explorerUrl = getExplorerUrl(null, DEPLOYED_PROGRAM_ID);

  let data: any = null;
  try {
    const res = await fetch("/api/sponsor-tx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actionType: "MARKET_SHOCK", userPublicKey: actorPubkey, priceDropBps: 600 }),
    });
    data = await res.json();
    if (!res.ok) data = { error: data?.error || `HTTP ${res.status}` };
  } catch (e: any) {
    data = { error: String(e?.message || e) };
  }

  if (!data || data.error || data.outcome === "ERROR" || !Array.isArray(data.rawLogs)) {
    return {
      success: false,
      blocked: false,
      proofType: "SIMULATION",
      whatYouTried,
      whyItHappened: "The simulation could not be completed, so nothing was proven. No on-chain state was changed.",
      errorCode: "SimulationUnavailable",
      errorMessage: data?.error || data?.error === null ? String(data.error) : "Simulation failed.",
      txSignature: null,
      explorerUrl,
      rawLogs: Array.isArray(data?.rawLogs) ? data.rawLogs : undefined,
    };
  }

  const tripped = data.outcome === "HALT_SET";
  const result: ActionResult = {
    success: tripped,
    blocked: tripped,
    proofType: "SIMULATION",
    whatYouTried,
    whyItHappened: tripped
      ? "SIMULATED: the program's halt switch engaged for a 6% drop (limit 5%). Nothing was broadcast, so the shared vault is still active. The separate NAV-based breaker (DailyDrawdownHalted) is exercised in LiteSVM test 11."
      : "The simulation ran, but the program did not set the halt flag.",
    errorCode: tripped ? "SimulatedHalt" : "NoHaltSet",
    errorMessage: tripped ? "Simulation: halt flag would be set. No transaction was sent." : "Simulation: halt flag not set.",
    txSignature: null,
    explorerUrl,
    rawLogs: data.rawLogs,
  };
  await emitProbeEvent("CIRCUIT_BREAKER", actorPubkey, result, "MARKET_SHOCK");
  return result;
}

// ---------------------------------------------------------------------------
// Deposits and withdrawals (real Devnet transactions, sponsored gas)
// ---------------------------------------------------------------------------

async function ensureGuestAta(conn: Connection, guestAta: PublicKey, userPubkey: PublicKey) {
  try {
    const ataAccount = await conn.getAccountInfo(guestAta);
    if (!ataAccount) {
      const faucetRes = await requestDemoFaucet(userPubkey);
      if (!faucetRes.success) {
        throw new Error(faucetRes.error || "Failed to provision guest demo USDC on Devnet");
      }
    }
  } catch (err: any) {
    console.warn("Pre-transaction ATA verification notice:", err.message);
  }
}

async function sendSponsored(
  conn: Connection,
  guest: Keypair,
  ix: TransactionInstruction,
  actionType: "DEPOSIT" | "WITHDRAW" | "EMERGENCY_EXIT"
): Promise<string> {
  const tx = new Transaction();
  tx.feePayer = new PublicKey(SPONSOR_PUBKEY);
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.add(ix);
  tx.partialSign(guest);

  const res = await fetch("/api/sponsor-tx", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      serializedTransaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
      // The guest key is the actual signer of this transaction
      userPublicKey: guest.publicKey.toBase58(),
      actionType,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.txSignature) {
    throw new Error(data.error || data.details || `${actionType} broadcast failed on Devnet`);
  }
  return data.txSignature as string;
}

/**
 * DEPOSIT (real Devnet transaction). The guest sandbox keypair signs; the relayer only pays the fee.
 */
export async function dispatchDeposit(amount: number, actorPubkey: string): Promise<ActionResult> {
  const conn = getSolanaConnection();
  const session = getOrCreateGuestWallet();
  const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
  const vaultPda = new PublicKey(getDemoAddresses().vault);
  const quoteVaultPda = new PublicKey(getDemoAddresses().quoteVault);
  const usdcMint = new PublicKey(DEMO_USDC_MINT);

  const guest = session.keypair;
  const userPubkey = guest.publicKey;
  const guestAta = getAssociatedTokenAddressSync(usdcMint, userPubkey);
  const [depositorPosPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("depositor"), vaultPda.toBuffer(), userPubkey.toBuffer()],
    programId
  );

  await ensureGuestAta(conn, guestAta, userPubkey);

  const depIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: depositorPosPda, isSigner: false, isWritable: true },
      { pubkey: quoteVaultPda, isSigner: false, isWritable: true },
      ...poolAccountMetas(false),
      { pubkey: guestAta, isSigner: false, isWritable: true },
      { pubkey: userPubkey, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([242, 35, 198, 137, 82, 225, 242, 182]), u64ToBuffer(toRawUnits(amount))]),
  });

  const txSignature = await sendSponsored(conn, guest, depIx, "DEPOSIT");
  const rawLogs = await fetchTxLogs(conn, txSignature);

  const whatYouTried = `You deposited $${amount.toFixed(2)} Demo USDC into the Blind Vault on Solana Devnet (signed by your guest sandbox key).`;
  const whyItHappened = `Deposit confirmed on Solana Devnet. Shares are minted at the vault's current quote-vault NAV. Tx: ${txSignature}`;

  const result: ActionResult = {
    success: true,
    blocked: false,
    proofType: "DEVNET_TX",
    whatYouTried,
    whyItHappened,
    errorMessage: whyItHappened,
    txSignature,
    explorerUrl: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
    rawLogs,
  };

  // The relayer already wrote the persistent ledger row for this signature; this is the instant local echo.
  await emitArenaEvent({
    eventType: "DEPOSIT",
    status: "SUCCESS",
    actor: actorPubkey,
    vault: DEPLOYED_PROGRAM_ID,
    txSignature,
    errorMessage: whyItHappened,
    timestamp: new Date().toISOString(),
    details: { whatYouTried, whyItHappened, action: "DEPOSIT", amount, txSignature, rawLogs },
  });

  return result;
}

/**
 * WITHDRAW (real Devnet transaction). Burns shares and pays out of the quote vault.
 */
export async function dispatchWithdraw(
  amount: number,
  actorPubkey: string,
  exactRawShares?: bigint,
  actionType: "WITHDRAW" | "EMERGENCY_EXIT" = "WITHDRAW"
): Promise<ActionResult> {
  const conn = getSolanaConnection();
  const session = getOrCreateGuestWallet();
  const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
  const vaultPda = new PublicKey(getDemoAddresses().vault);
  const quoteVaultPda = new PublicKey(getDemoAddresses().quoteVault);
  const usdcMint = new PublicKey(DEMO_USDC_MINT);

  const guest = session.keypair;
  const userPubkey = guest.publicKey;
  const guestAta = getAssociatedTokenAddressSync(usdcMint, userPubkey);
  const [depositorPosPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("depositor"), vaultPda.toBuffer(), userPubkey.toBuffer()],
    programId
  );

  await ensureGuestAta(conn, guestAta, userPubkey);

  const rawShares = exactRawShares !== undefined ? exactRawShares : toRawUnits(amount);
  const withIx = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: vaultPda, isSigner: false, isWritable: true },
      { pubkey: depositorPosPda, isSigner: false, isWritable: true },
      { pubkey: quoteVaultPda, isSigner: false, isWritable: true },
      ...poolAccountMetas(true),
      { pubkey: guestAta, isSigner: false, isWritable: true },
      { pubkey: userPubkey, isSigner: true, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]), u64ToBuffer(rawShares)]),
  });

  const txSignature = await sendSponsored(conn, guest, withIx, actionType);
  const rawLogs = await fetchTxLogs(conn, txSignature);

  const whatYouTried = `You redeemed ${amount.toFixed(2)} vault shares on Solana Devnet (signed by your guest sandbox key).`;
  const whyItHappened = `Withdrawal confirmed on Solana Devnet: shares were burned and Demo USDC was paid from the quote vault to your sandbox wallet. Any value the vault holds in the target token is not part of a withdrawal. Tx: ${txSignature}`;

  const result: ActionResult = {
    success: true,
    blocked: false,
    proofType: "DEVNET_TX",
    whatYouTried,
    whyItHappened,
    errorMessage: whyItHappened,
    txSignature,
    explorerUrl: `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`,
    rawLogs,
  };

  await emitArenaEvent({
    eventType: actionType,
    status: "SUCCESS",
    actor: actorPubkey,
    vault: DEPLOYED_PROGRAM_ID,
    txSignature,
    errorMessage: whyItHappened,
    timestamp: new Date().toISOString(),
    details: { whatYouTried, whyItHappened, action: "WITHDRAW", amount, txSignature, rawLogs },
  });

  return result;
}

/**
 * EMERGENCY ESCAPE HATCH: withdraw 100% of the guest position. Withdrawals never check the halt flag.
 */
export async function dispatchEmergencyExit(actorPubkey: string): Promise<ActionResult> {
  const session = getOrCreateGuestWallet();
  const conn = getSolanaConnection();
  const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
  const vaultPda = new PublicKey(getDemoAddresses().vault);
  const [depositorPosPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("depositor"), vaultPda.toBuffer(), session.publicKey.toBuffer()],
    programId
  );

  let exactRawShares: bigint | undefined = undefined;
  let sharesToBurnUi = 0;
  const acc = await conn.getAccountInfo(depositorPosPda);
  if (acc && acc.data.length >= 80) {
    // DepositorPosition layout: 8 discriminator + 32 vault + 32 owner, then u64 shares at offset 72
    const sharesRaw = acc.data.readBigUInt64LE(72);
    exactRawShares = sharesRaw;
    sharesToBurnUi = Number(sharesRaw) / 1_000_000;
  }

  if (sharesToBurnUi <= 0) {
    return {
      success: false,
      blocked: false,
      proofType: "LOCAL_MODEL",
      whatYouTried: "You clicked the Emergency Escape Hatch.",
      whyItHappened: "Your sandbox wallet has no shares in the vault, so there is nothing to withdraw. Deposit first, then use the escape hatch.",
      errorCode: "NoPosition",
      errorMessage: "No vault shares to withdraw.",
      txSignature: null,
      explorerUrl: getExplorerUrl(null, DEPLOYED_PROGRAM_ID),
    };
  }

  const withdrawRes = await dispatchWithdraw(Math.max(0.000001, sharesToBurnUi), actorPubkey, exactRawShares, "EMERGENCY_EXIT");
  const whatYouTried = "You clicked the Emergency Escape Hatch to withdraw 100% of your remaining position.";
  const whyItHappened = `Emergency exit confirmed on Solana Devnet: you withdrew ${sharesToBurnUi.toFixed(2)} shares. The withdraw instruction has no halt check, so it works even while the vault is halted. Tx: ${withdrawRes.txSignature}`;

  return { ...withdrawRes, whatYouTried, whyItHappened, errorMessage: whyItHappened };
}

// ---------------------------------------------------------------------------
// AI signal -> enclave order -> L1 bounded trade
// ---------------------------------------------------------------------------

export type SignalOutcome = "EXECUTED" | "NO_TRADE" | "BLOCKED" | "PENDING_COMMIT" | "ENCLAVE_UNAVAILABLE" | "RELAY_ERROR";

export interface SignalResult {
  catalystScore: number;
  confidence: number;
  summary: string;
  signalHash: string;
  cached: boolean;
  /** true only when a trade really executed on Solana L1 */
  tradeExecuted: boolean;
  outcome: SignalOutcome;
  side: "BUY" | "SELL" | "HOLD" | null;
  /** L1 trade signature (only when executed) */
  txSignature: string | null;
  /** Evaluation signature inside the PER; not resolvable on a public explorer */
  enclaveSignature: string | null;
  explorerUrl: string;
  whatYouTried: string;
  whyItHappened: string;
  hashMatched?: boolean;
  guardError?: string | null;
}

export async function evaluateAndExecuteSignal(url: string, actorPubkey: string): Promise<SignalResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 14000);
  let data: any;

  try {
    const res = await fetch("/api/signal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      signal: controller.signal,
    });
    data = await res.json();
    if (!res.ok) throw new Error(data?.error || `Signal API error ${res.status}`);
  } catch (err: any) {
    if (err.name === "AbortError" || controller.signal.aborted) {
      throw new Error("Signal evaluation timed out (14s). Upstream AI service latency; please retry.");
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const { catalystScore, confidence, summary, signalHash, cached } = data;

  let trade: any = null;
  let relayError: string | null = null;
  try {
    const tradeRes = await fetch("/api/sponsor-tx", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actionType: "EXECUTE_BOUNDED_TRADE", userPublicKey: actorPubkey, catalystScore, signalHash }),
    });
    const body = await tradeRes.json();
    if (tradeRes.ok) trade = body;
    else relayError = body?.error || body?.details || `HTTP ${tradeRes.status}`;
  } catch (err: any) {
    relayError = String(err?.message || err);
  }

  const outcome: SignalOutcome = trade?.status ?? "RELAY_ERROR";
  const txSignature: string | null = outcome === "EXECUTED" ? trade.txSignature : null;
  const explorerUrl = txSignature ? `https://explorer.solana.com/tx/${txSignature}?cluster=devnet` : getExplorerUrl(null, DEPLOYED_PROGRAM_ID);

  const whatYouTried = `You submitted "${url.replace(/^https?:\/\//, "").slice(0, 35)}..." for AI market catalyst analysis.`;
  const scoreLine = `Catalyst scored ${catalystScore}/100 (scored by an LLM in a serverless function, not inside the enclave).`;
  const messages: Record<SignalOutcome, string> = {
    EXECUTED: `${scoreLine} The enclave committed a BUY order and it passed every L1 guard: ${trade?.tradeAmountUsdc ?? 0} USDC swapped on Devnet. Tx: ${txSignature}`,
    NO_TRADE: `${scoreLine} ${trade?.message ?? "No order was placed."}`,
    BLOCKED: `${scoreLine} The enclave committed a BUY order, but the L1 firewall rejected it (${trade?.guardError ?? "guard"}). This is the firewall doing its job: no funds moved.`,
    PENDING_COMMIT: `${scoreLine} ${trade?.message ?? "The committed order has not reached L1 yet."}`,
    ENCLAVE_UNAVAILABLE: `${scoreLine} ${trade?.message ?? "The enclave could not be reached."} No trade was sent.`,
    RELAY_ERROR: `${scoreLine} The trade relay failed (${relayError ?? "unknown error"}). No trade was sent.`,
  };
  const whyItHappened = messages[outcome];

  await emitArenaEvent({
    eventType: outcome === "EXECUTED" ? "TRADE_EXECUTED" : "SIGNAL_EVALUATED",
    status: outcome === "BLOCKED" ? "BLOCKED" : "SUCCESS",
    actor: actorPubkey,
    vault: DEPLOYED_PROGRAM_ID,
    txSignature,
    errorCode: trade?.guardError ?? null,
    errorMessage: whyItHappened,
    timestamp: new Date().toISOString(),
    details: {
      whatYouTried,
      whyItHappened,
      catalystScore,
      summary,
      outcome,
      tradeSide: trade?.side ?? null,
      signalHash,
      txSignature,
      hashMatched: !!trade?.hashMatched,
    },
  });

  return {
    catalystScore,
    confidence,
    summary,
    signalHash,
    cached: !!cached,
    tradeExecuted: outcome === "EXECUTED",
    outcome,
    side: trade?.side ?? null,
    txSignature,
    enclaveSignature: trade?.enclaveSignature ?? null,
    explorerUrl,
    whatYouTried,
    whyItHappened,
    hashMatched: !!trade?.hashMatched,
    guardError: trade?.guardError ?? null,
  };
}

// ---------------------------------------------------------------------------
// Attack-lab sliders
// ---------------------------------------------------------------------------

/**
 * Slider test for the position cap. Sizes above the cap are run against the deployed program (real
 * simulation). Sizes within the cap place no trade: real trades come from the AI Trade tab.
 */
export async function dispatchCustomSwap(
  positionPct: number,
  currentNav: number,
  actorPubkey: string
): Promise<ActionResult> {
  const dollarAmount = (currentNav * positionPct) / 100;
  const capPct = 20;

  if (positionPct <= capPct) {
    return {
      success: true,
      blocked: false,
      proofType: "LOCAL_MODEL",
      whatYouTried: `Checked a ${positionPct.toFixed(1)}% NAV swap ($${dollarAmount.toFixed(2)}) against the ${capPct}% cap.`,
      whyItHappened: `${positionPct.toFixed(1)}% is within the ${capPct}% cap, so the cap check would pass. No transaction was sent. Real bounded trades are executed from the AI Trade tab.`,
      errorCode: "WithinCap",
      errorMessage: "Within cap: no transaction sent.",
      txSignature: null,
      explorerUrl: getExplorerUrl(null, DEPLOYED_PROGRAM_ID),
    };
  }

  const sim = await simulateInstruction(getSolanaConnection(), buildRogueTradeInstruction(Keypair.generate().publicKey));
  const result = probeResultFromSimulation({
    whatYouTried: `A rogue key tried to swap ${positionPct.toFixed(1)}% of NAV ($${dollarAmount.toFixed(2)}), above the ${capPct}% cap.`,
    context: `The program rejects the call at the strategist check, before size is evaluated. ${LITESVM_POINTER}`,
    sim,
  });
  await emitProbeEvent("OVERSIZED_SWAP", actorPubkey, result);
  return result;
}

/**
 * Market-shock slider. A drop of 5% or more runs the simulated halt-switch probe; smaller drops are
 * reported as a local calculation (no transaction, no state change, nothing logged to the ledger).
 */
export async function dispatchMarketShock(shockPct: number, actorPubkey: string): Promise<ActionResult> {
  if (shockPct <= -5.0) {
    return dispatchAttackCrashBreaker(actorPubkey);
  }
  return {
    success: true,
    blocked: false,
    proofType: "LOCAL_MODEL",
    whatYouTried: `Modelled a ${shockPct.toFixed(1)}% portfolio move against the 5% rolling loss limit.`,
    whyItHappened: `A ${Math.abs(shockPct).toFixed(1)}% move is below the 5% limit, so the breaker would stay armed. This is a local calculation: no transaction was sent and the vault is unchanged.`,
    errorCode: "BelowLimit",
    errorMessage: "Below limit: no transaction sent.",
    txSignature: null,
    explorerUrl: getExplorerUrl(null, DEPLOYED_PROGRAM_ID),
  };
}
