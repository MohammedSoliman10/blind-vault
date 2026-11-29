/**
 * Relayer co-sign policy.
 *
 * INVARIANT: the relayer only pays fees for instructions that can only move value from the requesting
 * user into the vault, never out of the sponsor's accounts.
 *
 * The sponsor key is the fee payer, the Demo USDC mint authority and the vault strategist at once, so a
 * co-signature from it must never be reachable from inside an instruction. Every rule below is evaluated
 * on instructions decoded with the real decoders (System, SPL Token, Anchor), never on raw byte offsets.
 */

import {
  ComputeBudgetProgram,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  decodeTransferCheckedInstruction,
  decodeTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import * as anchor from "@coral-xyz/anchor";
import idl from "../solana/idl/blind_vault.json";

export const MAX_SPONSORED_INSTRUCTIONS = 8;

export interface RelayPolicy {
  programId: PublicKey;
  sponsor: PublicKey;
  expectedUser: PublicKey;
  demoUsdcMint: PublicKey;
  /** Cap for System transfers / createAccount funded by the USER's own SOL (never the sponsor's). */
  maxUserSystemLamports: number;
}

export interface PolicyResult {
  valid: boolean;
  error?: string;
  /** Machine-readable reason, used for ledger rows and tests. */
  code?:
    | "MALFORMED"
    | "ADDRESS_LOOKUP_TABLE"
    | "INSTRUCTION_COUNT"
    | "DISALLOWED_PROGRAM"
    | "FEE_PAYER"
    | "SIGNER"
    | "SPONSOR_REFERENCED"
    | "SYSTEM_INSTRUCTION"
    | "TOKEN_INSTRUCTION"
    | "ATA_INSTRUCTION"
    | "PROGRAM_INSTRUCTION"
    | "COMPUTE_BUDGET";
  disallowedProgramId?: string;
  feePayer?: string;
  isVersioned: boolean;
  tx?: VersionedTransaction | Transaction;
}

const coder = new anchor.BorshInstructionCoder(idl as anchor.Idl);
/** The only blind_vault instructions a client-built, relayer-sponsored transaction may contain. */
const ALLOWED_VAULT_INSTRUCTIONS = new Set(["deposit", "withdraw"]);
const norm = (name: string) => name.replace(/_/g, "").toLowerCase();

interface Decoded {
  tx: VersionedTransaction | Transaction;
  isVersioned: boolean;
  instructions: TransactionInstruction[];
  feePayer: string | undefined;
  requiredSigners: string[];
  lookupCount: number;
}

function decodeTransaction(serializedBase64: string): Decoded | null {
  let buf: Buffer;
  try {
    buf = Buffer.from(serializedBase64, "base64");
    if (buf.length === 0) return null;
  } catch {
    return null;
  }

  try {
    const vtx = VersionedTransaction.deserialize(buf);
    const msg = vtx.message;
    const keys = msg.staticAccountKeys;
    const instructions = msg.compiledInstructions.map(
      (ix) =>
        new TransactionInstruction({
          programId: keys[ix.programIdIndex],
          keys: ix.accountKeyIndexes.map((i) => ({
            pubkey: keys[i],
            isSigner: msg.isAccountSigner(i),
            isWritable: msg.isAccountWritable(i),
          })),
          data: Buffer.from(ix.data),
        })
    );
    return {
      tx: vtx,
      isVersioned: true,
      instructions,
      feePayer: keys[0]?.toBase58(),
      requiredSigners: keys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58()),
      lookupCount: msg.addressTableLookups.length,
    };
  } catch {
    // fall through to legacy
  }

  try {
    const ltx = Transaction.from(buf);
    return {
      tx: ltx,
      isVersioned: false,
      instructions: ltx.instructions,
      feePayer: ltx.feePayer?.toBase58(),
      requiredSigners: ltx.signatures.map((s) => s.publicKey.toBase58()),
      lookupCount: 0,
    };
  } catch {
    return null;
  }
}

const fail = (
  code: NonNullable<PolicyResult["code"]>,
  error: string,
  d: Decoded | null,
  extra: Partial<PolicyResult> = {}
): PolicyResult => ({
  valid: false,
  code,
  error,
  isVersioned: d?.isVersioned ?? false,
  tx: d?.tx,
  feePayer: d?.feePayer,
  ...extra,
});

export function validateSponsoredTransaction(serializedBase64: string, policy: RelayPolicy): PolicyResult {
  const d = decodeTransaction(serializedBase64);
  if (!d) return fail("MALFORMED", "Failed to parse Solana transaction", null);

  const sponsor = policy.sponsor.toBase58();
  const user = policy.expectedUser.toBase58();
  const allowedPrograms = new Set<string>([
    policy.programId.toBase58(),
    SystemProgram.programId.toBase58(),
    TOKEN_PROGRAM_ID.toBase58(),
    ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
    ComputeBudgetProgram.programId.toBase58(),
  ]);

  if (d.lookupCount > 0) {
    return fail("ADDRESS_LOOKUP_TABLE", "Address lookup tables are not accepted on sponsored transactions", d);
  }
  if (d.instructions.length === 0 || d.instructions.length > MAX_SPONSORED_INSTRUCTIONS) {
    return fail("INSTRUCTION_COUNT", `Transaction must contain 1-${MAX_SPONSORED_INSTRUCTIONS} instructions`, d);
  }

  // 1. Program-ID pass (the allowlist stays fully static)
  for (const ix of d.instructions) {
    const pid = ix.programId.toBase58();
    if (!allowedPrograms.has(pid)) {
      return fail("DISALLOWED_PROGRAM", `Transaction contains disallowed program ID: ${pid}`, d, { disallowedProgramId: pid });
    }
  }

  // 2. Fee payer and signers
  if (d.feePayer !== sponsor) {
    return fail("FEE_PAYER", "The relayer's public key must be the transaction fee payer", d);
  }
  for (const signer of d.requiredSigners) {
    if (signer !== sponsor && signer !== user) {
      return fail("SIGNER", `Unexpected required signer ${signer}; only the relayer (fee payer) and the requesting user may sign`, d);
    }
  }

  // 3. Instruction semantics
  const userUsdcAta = getAssociatedTokenAddressSync(policy.demoUsdcMint, policy.expectedUser);

  for (const ix of d.instructions) {
    const pid = ix.programId.toBase58();
    const touchesSponsor = ix.keys.some((k) => k.pubkey.toBase58() === sponsor);

    if (pid === ComputeBudgetProgram.programId.toBase58()) {
      // 0x02 = SetComputeUnitLimit, 0x03 = SetComputeUnitPrice
      if (!(ix.data.length > 0 && (ix.data[0] === 2 || ix.data[0] === 3))) {
        return fail("COMPUTE_BUDGET", "Only setComputeUnitLimit and setComputeUnitPrice are allowed", d);
      }
      continue;
    }

    if (pid === SystemProgram.programId.toBase58()) {
      let type: string;
      try {
        type = SystemInstruction.decodeInstructionType(ix);
      } catch {
        return fail("SYSTEM_INSTRUCTION", "Undecodable System Program instruction", d);
      }
      if (type === "Transfer") {
        const t = SystemInstruction.decodeTransfer(ix);
        // The source must be the requesting user's own SOL: it costs the sponsor nothing but the fee.
        if (t.fromPubkey.toBase58() !== user) {
          return fail("SYSTEM_INSTRUCTION", "System transfer source must be the requesting user", d);
        }
        if (t.toPubkey.toBase58() === sponsor) {
          return fail("SYSTEM_INSTRUCTION", "System transfer to the relayer is not allowed", d);
        }
        if (t.lamports > BigInt(policy.maxUserSystemLamports)) {
          return fail("SYSTEM_INSTRUCTION", "System transfer exceeds the per-transaction lamport cap", d);
        }
      } else if (type === "Create") {
        const c = SystemInstruction.decodeCreateAccount(ix);
        if (c.fromPubkey.toBase58() !== user) {
          return fail("SYSTEM_INSTRUCTION", "createAccount payer must be the requesting user", d);
        }
        if (c.lamports > policy.maxUserSystemLamports) {
          return fail("SYSTEM_INSTRUCTION", "createAccount exceeds the per-transaction lamport cap", d);
        }
      } else {
        return fail("SYSTEM_INSTRUCTION", `System instruction "${type}" is not allowed on sponsored transactions`, d);
      }
      if (touchesSponsor) {
        return fail("SPONSOR_REFERENCED", "A System instruction references the relayer's account", d);
      }
      continue;
    }

    if (pid === TOKEN_PROGRAM_ID.toBase58()) {
      if (touchesSponsor) {
        return fail("SPONSOR_REFERENCED", "An SPL Token instruction references the relayer's account", d);
      }
      const tag = ix.data[0];
      let authority: string;
      let source: string;
      try {
        if (tag === 3) {
          const t = decodeTransferInstruction(ix, TOKEN_PROGRAM_ID);
          authority = t.keys.owner.pubkey.toBase58();
          source = t.keys.source.pubkey.toBase58();
        } else if (tag === 12) {
          const t = decodeTransferCheckedInstruction(ix, TOKEN_PROGRAM_ID);
          authority = t.keys.owner.pubkey.toBase58();
          source = t.keys.source.pubkey.toBase58();
        } else {
          return fail("TOKEN_INSTRUCTION", "Only SPL Token transfer / transferChecked are allowed", d);
        }
      } catch {
        return fail("TOKEN_INSTRUCTION", "Undecodable SPL Token instruction", d);
      }
      if (authority !== user || source !== userUsdcAta.toBase58()) {
        return fail("TOKEN_INSTRUCTION", "Token transfers must spend the requesting user's own Demo USDC account", d);
      }
      continue;
    }

    if (pid === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
      // data: empty or [0] = create, [1] = createIdempotent. keys: payer, ata, owner, mint, system, token
      const tag = ix.data.length === 0 ? 0 : ix.data[0];
      if (!(tag === 0 || tag === 1) || ix.keys.length < 6) {
        return fail("ATA_INSTRUCTION", "Only associated-token-account create / createIdempotent are allowed", d);
      }
      const [payer, ata, owner, mint] = ix.keys;
      if (payer.pubkey.toBase58() !== sponsor) {
        return fail("ATA_INSTRUCTION", "ATA payer must be the relayer", d);
      }
      if (owner.pubkey.toBase58() !== user) {
        return fail("ATA_INSTRUCTION", "ATA owner must be the requesting user", d);
      }
      if (mint.pubkey.toBase58() !== policy.demoUsdcMint.toBase58()) {
        return fail("ATA_INSTRUCTION", "ATA mint must be the Demo USDC mint", d);
      }
      if (ata.pubkey.toBase58() !== userUsdcAta.toBase58()) {
        return fail("ATA_INSTRUCTION", "ATA address does not match the derived address", d);
      }
      continue;
    }

    if (pid === policy.programId.toBase58()) {
      const decoded = coder.decode(ix.data);
      const allowedInstruction = !!decoded && [...ALLOWED_VAULT_INSTRUCTIONS].some((n) => norm(n) === norm(decoded.name));
      if (!allowedInstruction) {
        return fail("PROGRAM_INSTRUCTION", "Only blind_vault deposit and withdraw may be sponsored", d);
      }
      if (touchesSponsor) {
        return fail("SPONSOR_REFERENCED", "A blind_vault instruction references the relayer's account", d);
      }
      for (const k of ix.keys) {
        if (k.isSigner && k.pubkey.toBase58() !== user) {
          return fail("SIGNER", "Every signer inside a blind_vault instruction must be the requesting user", d);
        }
      }
      continue;
    }
  }

  return { valid: true, isVersioned: d.isVersioned, tx: d.tx, feePayer: d.feePayer };
}
