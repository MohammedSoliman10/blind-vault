/**
 * Server-Side Solana Relayer & Security Validation
 * Validates program allowlist, co-signs as fee-payer, and sponsors Devnet gas.
 */

import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  SystemProgram,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import * as anchor from "@coral-xyz/anchor";
import { getAuthToken } from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import idl from "../solana/idl/blind_vault.json";
import { DEMO, getDemoAddresses, DELEGATION_PROGRAM_ID, TEE_RPC_URL } from "../solana/demo-addresses";
import { validateSponsoredTransaction, PolicyResult } from "./relay-policy";
import { parseSimulationOutcome, formatErrorLabel } from "../solana/parse-logs";

// Addresses come from the single derivation module (lib/solana/demo-addresses.ts).
export const DEFAULT_PROGRAM_ID = DEMO.programId;
export { DELEGATION_PROGRAM_ID, TEE_RPC_URL };

export interface ValidationResult {
  valid: boolean;
  error?: string;
  code?: PolicyResult["code"];
  disallowedProgramId?: string;
  feePayer?: string;
  isVersioned: boolean;
  parsedTransaction: Transaction | VersionedTransaction;
}

export interface AllowlistOptions {
  /** The relayer / fee-payer key. */
  sponsor: PublicKey;
  /** The wallet the request says is acting (body.userPublicKey). */
  expectedUser: PublicKey;
  demoUsdcMint: PublicKey;
  programId?: PublicKey;
  maxUserSystemLamports?: number;
}

/**
 * Validates a client-built transaction before the relayer co-signs it. Delegates to the instruction-semantic
 * policy in relay-policy.ts (program allowlist, decoded System / Token / ATA / blind_vault instructions,
 * fee payer, signers, no address-table lookups).
 *
 * Invariant: the relayer only pays fees for instructions that can only move value from the requesting user
 * into the vault, never out of the sponsor's accounts.
 */
export function validateTransactionAllowlist(serializedBase64: string, options: AllowlistOptions): ValidationResult {
  const result = validateSponsoredTransaction(serializedBase64, {
    programId: options.programId ?? new PublicKey(DEMO.programId),
    sponsor: options.sponsor,
    expectedUser: options.expectedUser,
    demoUsdcMint: options.demoUsdcMint,
    maxUserSystemLamports: options.maxUserSystemLamports ?? 10_000_000,
  });
  return {
    valid: result.valid,
    error: result.error,
    code: result.code,
    disallowedProgramId: result.disallowedProgramId,
    feePayer: result.feePayer,
    isVersioned: result.isVersioned,
    parsedTransaction: result.tx as Transaction | VersionedTransaction,
  };
}

/**
 * Safely loads the Devnet sponsor fee-payer keypair from environment variables.
 * Never logs or exposes secret keys.
 */
export function getSponsorKeypair(): Keypair | null {
  const secret = process.env.SPONSOR_KEYPAIR_SECRET;
  if (!secret) {
    return null;
  }

  try {
    const trimmed = secret.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const rawBytes = JSON.parse(trimmed);
      return Keypair.fromSecretKey(Uint8Array.from(rawBytes));
    }
    // Assume Base58 string
    return Keypair.fromSecretKey(bs58.decode(trimmed));
  } catch (err) {
    console.error("Failed to parse SPONSOR_KEYPAIR_SECRET from environment");
    return null;
  }
}

/**
 * Mints 1,000 Demo USDC directly on Solana Devnet to the user's ATA,
 * funded and co-signed by the sponsor fee-payer.
 */
export async function mintDemoTokensToUser(
  connection: Connection,
  sponsorKeypair: Keypair,
  userPubkey: PublicKey,
  amountUi: number = 1000
): Promise<{ signature: string; userAta: string; explorerUrl: string }> {
  const usdcMint = new PublicKey(DEMO.usdcMint);
  const userAta = getAssociatedTokenAddressSync(usdcMint, userPubkey);
  const tx = new Transaction();

  // Create user ATA if not exists and mint demo USDC
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      sponsorKeypair.publicKey,
      userAta,
      userPubkey,
      usdcMint,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
    createMintToInstruction(
      usdcMint,
      userAta,
      sponsorKeypair.publicKey,
      BigInt(Math.floor(amountUi * 1_000_000)),
      [],
      TOKEN_PROGRAM_ID
    ),
    // Airdrop 0.005 SOL gas reserve to guest for rent-exempt account creation
    SystemProgram.transfer({
      fromPubkey: sponsorKeypair.publicKey,
      toPubkey: userPubkey,
      lamports: 5_000_000,
    })
  );

  tx.feePayer = sponsorKeypair.publicKey;
  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latestBlockhash.blockhash;
  tx.sign(sponsorKeypair);

  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
  await connection.confirmTransaction(
    { signature, ...latestBlockhash },
    "confirmed"
  );

  return {
    signature,
    userAta: userAta.toBase58(),
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
  };
}

export type TradeOutcome = "EXECUTED" | "NO_TRADE" | "BLOCKED" | "PENDING_COMMIT" | "ENCLAVE_UNAVAILABLE";

export interface SponsoredTradeResult {
  /** Signature of the evaluation inside the PER. It exists only on the TEE RPC and is NOT resolvable on an L1 explorer. */
  evaluationSignature: string | null;
  /** Real Solana L1 signature of the bounded trade; null unless it executed. */
  tradeSignature: string | null;
  tradeStatus: "executed" | "rejected" | "not_attempted";
  /** Parsed program error, e.g. "VaultIsHalted (6000)". */
  rejectReason: string | null;
  tradeAmountUsdc: number;
  hashMatched: boolean;
  /** RPC that produced the trade result. */
  rpcUsed: "tee" | "l1";
  // Extra detail for the UI
  outcome: TradeOutcome;
  side: "BUY" | "SELL" | "HOLD" | null;
  orderNonce: number | null;
  explorerUrl: string | null;
  message: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseSignalHash(signalHash: string): number[] | null {
  const clean = (signalHash || "").replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) return null;
  return Array.from(Buffer.from(clean, "hex"));
}

/**
 * Maps an error thrown by `execute_bounded_trade` to an honest "rejected" payload. A guard rejection is a
 * legitimate demo outcome (HTTP 200), never a server error and never a fallback to the evaluation signature.
 */
export function tradeRejectionFromError(err: any): Pick<SponsoredTradeResult, "tradeStatus" | "tradeSignature" | "rejectReason"> {
  const logs: string[] = [...(err?.logs ?? err?.transactionLogs ?? [])];
  if (err?.message) logs.push(String(err.message));
  const parsed = parseSimulationOutcome(logs);
  const anchorCode = err?.error?.errorCode;
  const name = anchorCode?.code ?? parsed.errorCode;
  const number = anchorCode?.number ?? parsed.errorNumber;
  return {
    tradeStatus: "rejected",
    tradeSignature: null,
    rejectReason: name ? formatErrorLabel(name, number ?? null) : String(err?.message || "Rejected by the program").slice(0, 160),
  };
}

function guardErrorName(err: any): string {
  const code = err?.error?.errorCode?.code;
  if (code) return code;
  const text = [err?.message, ...(err?.logs ?? [])].filter(Boolean).join(" ");
  const named = text.match(/Error Code: (\w+)/);
  if (named) return named[1];
  const custom = text.match(/custom program error: (0x[0-9a-fA-F]+)/);
  if (custom) return custom[1];
  return String(err?.message || "UnknownError").slice(0, 160);
}

/**
 * Runs one signal through the real pipeline:
 *   1. evaluate_signal_private + publish_order inside the MagicBlock Intel TDX PER (private thresholds stay there),
 *   2. wait for the committed PendingOrder to appear on Solana L1,
 *   3. only if the committed order is a BUY, send execute_bounded_trade to L1 where the Anchor guards run.
 * Every outcome is reported honestly; no signature is returned unless it is an L1 transaction.
 */
export async function executeSponsoredTradeOnDevnet(
  connection: Connection,
  sponsorKeypair: Keypair,
  catalystScore: number,
  signalHash: string
): Promise<SponsoredTradeResult> {
  const base: SponsoredTradeResult = {
    evaluationSignature: null,
    tradeSignature: null,
    tradeStatus: "not_attempted",
    rejectReason: null,
    tradeAmountUsdc: 0,
    hashMatched: false,
    rpcUsed: "l1",
    outcome: "NO_TRADE",
    side: null,
    orderNonce: null,
    explorerUrl: null,
    message: "",
  };

  const hashBytes = parseSignalHash(signalHash);
  if (!hashBytes) {
    return { ...base, message: "Invalid signal hash (expected 64 hex characters)." };
  }

  const wallet = new anchor.Wallet(sponsorKeypair);
  const program = new anchor.Program(
    idl as any,
    new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" })
  );

  const vaultPda = new PublicKey(getDemoAddresses().vault);
  const strategyPda = new PublicKey(getDemoAddresses().strategy);
  const pendingOrderPda = new PublicKey(getDemoAddresses().pendingOrder);
  const quoteVaultPda = new PublicKey(getDemoAddresses().quoteVault);
  const targetVaultPda = new PublicKey(getDemoAddresses().targetVault);
  const demoPoolPda = new PublicKey(getDemoAddresses().pool);
  const poolQuoteVault = new PublicKey(getDemoAddresses().poolQuoteVault);
  const poolBaseVault = new PublicKey(getDemoAddresses().poolBaseVault);

  // A halted vault cannot trade: say so up front (and link the vault, not a transaction)
  try {
    const vaultInfo = await connection.getAccountInfo(vaultPda, "confirmed");
    if (vaultInfo) {
      const vaultState: any = program.coder.accounts.decode("vaultState", vaultInfo.data);
      if (vaultState.isHalted) {
        return {
          ...base,
          tradeStatus: "rejected",
          rejectReason: "VaultIsHalted (6000)",
          outcome: "BLOCKED",
          explorerUrl: `https://explorer.solana.com/address/${vaultPda.toBase58()}?cluster=devnet`,
          message: "The vault is halted: the circuit breaker rejects trades. No evaluation was sent.",
        };
      }
    }
  } catch {
    // fall through: the program itself enforces the halt flag
  }

  const qBalance = await connection.getTokenAccountBalance(quoteVaultPda);
  const quoteRaw = Number(qBalance.value.amount);
  if (!(quoteRaw > 0)) {
    return { ...base, message: "The vault has no liquid Demo USDC to trade. Deposit first." };
  }

  // --- 1. Evaluate privately in the PER and commit the resulting order -------------------------------
  let teeConn: Connection;
  try {
    const signStrategist = async (msg: Uint8Array) => nacl.sign.detached(msg, sponsorKeypair.secretKey);
    const auth = await getAuthToken(TEE_RPC_URL, sponsorKeypair.publicKey, signStrategist);
    if (!auth?.token) throw new Error("No auth token returned");
    teeConn = new Connection(`${TEE_RPC_URL}?token=${auth.token}`, "confirmed");
  } catch (teeErr: any) {
    return {
      ...base,
      outcome: "ENCLAVE_UNAVAILABLE",
      message: `MagicBlock TEE endpoint unreachable (${String(teeErr?.message || teeErr).slice(0, 120)}). No order was evaluated and no trade was sent.`,
    };
  }

  let evaluationSignature: string;
  try {
    const evalIx = await program.methods
      .evaluateSignalPrivate(catalystScore, hashBytes, new anchor.BN(quoteRaw))
      .accounts({ strategy: strategyPda, pendingOrder: pendingOrderPda, vault: vaultPda, strategist: sponsorKeypair.publicKey })
      .instruction();
    const publishIx = await program.methods
      .publishOrder()
      .accounts({ vault: vaultPda, pendingOrder: pendingOrderPda, strategist: sponsorKeypair.publicKey })
      .instruction();

    const tx = new Transaction().add(evalIx, publishIx);
    tx.feePayer = sponsorKeypair.publicKey;
    const { blockhash, lastValidBlockHeight } = await teeConn.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    tx.sign(sponsorKeypair);
    evaluationSignature = await teeConn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    const confirmation = await teeConn.confirmTransaction({ signature: evaluationSignature, blockhash, lastValidBlockHeight }, "confirmed");
    if (confirmation.value.err) {
      return {
        ...base,
        evaluationSignature,
        outcome: "ENCLAVE_UNAVAILABLE",
        message: `The enclave rejected the evaluation: ${JSON.stringify(confirmation.value.err).slice(0, 160)}`,
      };
    }
  } catch (evalErr: any) {
    return {
      ...base,
      outcome: "ENCLAVE_UNAVAILABLE",
      message: `Enclave evaluation failed (${String(evalErr?.message || evalErr).slice(0, 140)}). No trade was sent.`,
    };
  }

  // --- 2. Wait for the committed order to show up on L1 ----------------------------------------------
  let order: any = null;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const info = await connection.getAccountInfo(pendingOrderPda, "confirmed");
    if (info) {
      try {
        const decoded = program.coder.accounts.decode("pendingOrder", info.data);
        if (Buffer.from(decoded.signalHash).equals(Buffer.from(hashBytes))) {
          order = decoded;
          break;
        }
      } catch {
        // account not yet decodable; keep polling
      }
    }
    await sleep(1000);
  }

  if (!order) {
    return {
      ...base,
      evaluationSignature,
      outcome: "PENDING_COMMIT",
      message: "The enclave evaluated the signal, but its order has not been committed to Solana L1 yet. Try again in a few seconds.",
    };
  }

  const side = order.side === 1 ? "BUY" : order.side === 2 ? "SELL" : "HOLD";
  const orderNonce = Number(order.nonce.toString());
  const common = { ...base, side: side as "BUY" | "SELL" | "HOLD", evaluationSignature, hashMatched: true, orderNonce };

  if (order.side === 0) {
    return { ...common, outcome: "NO_TRADE", message: "Neutral signal: the enclave committed HOLD, so nothing was traded." };
  }

  // --- 3. L1 firewall: execute the committed order (side and size come from the order, not from us) -----
  const tradeAmountUsdc = Number(order.amount.toString()) / 1_000_000;
  try {
    const tradeSignature = await program.methods
      .executeBoundedTrade()
      .accounts({
        vault: vaultPda,
        pendingOrder: pendingOrderPda,
        quoteVault: quoteVaultPda,
        targetVault: targetVaultPda,
        demoPool: demoPoolPda,
        poolQuoteVault,
        poolBaseVault,
        strategist: sponsorKeypair.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    return {
      ...common,
      tradeSignature,
      tradeStatus: "executed",
      outcome: "EXECUTED",
      tradeAmountUsdc,
      explorerUrl: `https://explorer.solana.com/tx/${tradeSignature}?cluster=devnet`,
      message: `Committed ${side} order passed every L1 guard and executed on Solana Devnet.`,
    };
  } catch (tradeErr: any) {
    const rejection = tradeRejectionFromError(tradeErr);
    return {
      ...common,
      ...rejection,
      outcome: "BLOCKED",
      tradeAmountUsdc,
      message: `The L1 firewall rejected the trade: ${rejection.rejectReason}. No funds moved.`,
    };
  }
}

export interface MarketShockResult {
  rawLogs: string[];
  unitsConsumed: number | null;
  outcome: "HALT_SET" | "NO_EFFECT" | "ERROR";
  error: string | null;
}

/**
 * Runs simulate_market_move against the live Devnet program via simulateTransaction.
 * The strategist is the sponsor key (the instruction is strategist-only). The transaction is never
 * broadcast, so the shared demo vault is NOT halted. Logs are the validator's own simulation logs;
 * nothing is fabricated, and an error is thrown if the RPC returns no logs.
 */
export async function executeMarketShockOnDevnet(
  connection: Connection,
  sponsorKeypair: Keypair,
  priceDropBps: number = 600
): Promise<MarketShockResult> {
  const program = new anchor.Program(
    idl as any,
    new anchor.AnchorProvider(connection, new anchor.Wallet(sponsorKeypair), { commitment: "confirmed" })
  );

  const ix = await program.methods
    .simulateMarketMove(priceDropBps)
    .accounts({ vault: new PublicKey(getDemoAddresses().vault), strategist: sponsorKeypair.publicKey })
    .instruction();

  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  const messageV0 = new TransactionMessage({
    payerKey: sponsorKeypair.publicKey,
    recentBlockhash: latestBlockhash.blockhash,
    instructions: [ix],
  }).compileToV0Message();

  const sim = await connection.simulateTransaction(new VersionedTransaction(messageV0), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
  });

  const rawLogs = sim.value?.logs;
  if (!rawLogs || rawLogs.length === 0) {
    throw new Error("The RPC returned no simulation logs; refusing to invent any.");
  }

  const error = sim.value.err ? JSON.stringify(sim.value.err) : null;
  const halted = rawLogs.some((line) => line.includes("Circuit breaker activated"));
  return {
    rawLogs,
    unitsConsumed: sim.value.unitsConsumed ?? null,
    outcome: error ? "ERROR" : halted ? "HALT_SET" : "NO_EFFECT",
    error,
  };
}

/**
 * Co-signs transaction with sponsor keypair as fee-payer and broadcasts to Solana Devnet.
 */
export async function coSignAndBroadcastTransaction(
  validation: ValidationResult,
  sponsorKeypair: Keypair,
  connection: Connection
): Promise<{ signature: string; explorerUrl: string }> {
  if (validation.isVersioned) {
    const vTx = validation.parsedTransaction as VersionedTransaction;
    vTx.sign([sponsorKeypair]);
    const rawWire = vTx.serialize();
    const signature = await connection.sendRawTransaction(rawWire, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    return {
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    };
  } else {
    const lTx = validation.parsedTransaction as Transaction;
    lTx.partialSign(sponsorKeypair);
    const rawWire = lTx.serialize();
    const signature = await connection.sendRawTransaction(rawWire, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    const latestBlockhash = await connection.getLatestBlockhash("confirmed");
    await connection.confirmTransaction(
      { signature, ...latestBlockhash },
      "confirmed"
    ).catch(() => {});
    return {
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    };
  }
}
