/**
 * Single source of truth for every Devnet address the app uses. Browser- and server-safe (no secrets).
 *
 * Everything except the two mints, the sponsor pubkey and the ACL demo account is DERIVED from
 * (program id, vault id), so the constants can never drift from the program's PDA seeds. The derivation
 * is checked against the previously hardcoded addresses in tests/api.spec.ts.
 */
import { PublicKey } from "@solana/web3.js";

export const DEFAULT_PROGRAM_ID = "6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N";
export const DEFAULT_DEMO_VAULT_ID = 1001;
export const DEFAULT_USDC_MINT = "7vhu7vaAnwXpF1pt2e6o157zaL6jEvsoRN3gqQz6s5i4";
export const DEFAULT_TARGET_MINT = "hTxJzGpNB9J7KD9s11btBz45bN1Esk6b7NerSfwPDNf";
export const DEFAULT_SPONSOR_PUBKEY = "3a23o9KvE5aiJ9rC5F1BpuzAjrSjL2627QgtKBYzwbrK";
/** Permissioned account used only by the "peek" probe (README: "ACL demo account"). */
export const DEFAULT_ACL_DEMO_ACCOUNT = "AAQunvudNxbpcLUz2rbTuV3Z6Ga7PQbni3Q7n6xW275A";
/** MagicBlock delegation program. */
export const DELEGATION_PROGRAM_ID = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
export const TEE_RPC_URL = process.env.NEXT_PUBLIC_MAGICBLOCK_TEE_RPC_URL || "https://devnet-tee.magicblock.app";
export const TEE_VALIDATOR = process.env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR || "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo";

export interface DemoAddresses {
  programId: string;
  vaultId: number;
  vault: string;
  strategy: string;
  pendingOrder: string;
  quoteVault: string;
  targetVault: string;
  pool: string;
  poolQuoteVault: string;
  poolBaseVault: string;
  usdcMint: string;
  targetMint: string;
  sponsor: string;
  aclDemoAccount: string;
}

function pda(programId: PublicKey, ...seeds: (string | Buffer)[]): PublicKey {
  return PublicKey.findProgramAddressSync(
    seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s)),
    programId
  )[0];
}

export function deriveDemoAddresses(opts: {
  programId?: string;
  vaultId?: number;
  usdcMint?: string;
  targetMint?: string;
  sponsor?: string;
  aclDemoAccount?: string;
} = {}): DemoAddresses {
  const programIdStr = opts.programId || DEFAULT_PROGRAM_ID;
  const vaultId = opts.vaultId ?? DEFAULT_DEMO_VAULT_ID;
  const usdcMint = opts.usdcMint || DEFAULT_USDC_MINT;
  const targetMint = opts.targetMint || DEFAULT_TARGET_MINT;

  const programId = new PublicKey(programIdStr);
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64LE(BigInt(vaultId));

  const vault = pda(programId, "vault", idBytes);
  const pool = pda(programId, "demo_pool", new PublicKey(usdcMint).toBuffer(), new PublicKey(targetMint).toBuffer());

  return {
    programId: programIdStr,
    vaultId,
    vault: vault.toBase58(),
    strategy: pda(programId, "strategy", vault.toBuffer()).toBase58(),
    pendingOrder: pda(programId, "order", vault.toBuffer()).toBase58(),
    quoteVault: pda(programId, "quote_vault", vault.toBuffer()).toBase58(),
    targetVault: pda(programId, "target_vault", vault.toBuffer()).toBase58(),
    pool: pool.toBase58(),
    poolQuoteVault: pda(programId, "pool_quote_vault", pool.toBuffer()).toBase58(),
    poolBaseVault: pda(programId, "pool_base_vault", pool.toBuffer()).toBase58(),
    usdcMint,
    targetMint,
    sponsor: opts.sponsor || DEFAULT_SPONSOR_PUBKEY,
    aclDemoAccount: opts.aclDemoAccount || DEFAULT_ACL_DEMO_ACCOUNT,
  };
}

/** The addresses for this deployment (env overrides use NEXT_PUBLIC_* so browser and server agree). */
export const DEMO = deriveDemoAddresses({
  programId: process.env.NEXT_PUBLIC_PROGRAM_ID,
  vaultId: process.env.NEXT_PUBLIC_DEMO_VAULT_ID ? Number(process.env.NEXT_PUBLIC_DEMO_VAULT_ID) : undefined,
  usdcMint: process.env.NEXT_PUBLIC_DEMO_USDC_MINT || process.env.DEMO_USDC_MINT,
  targetMint: process.env.NEXT_PUBLIC_DEMO_TARGET_MINT || process.env.DEMO_TARGET_MINT,
  sponsor: process.env.NEXT_PUBLIC_SPONSOR_PUBKEY,
  aclDemoAccount: process.env.NEXT_PUBLIC_ACL_DEMO_ACCOUNT,
});

/** All demo addresses for this deployment, derived (never hardcoded). */
export function getDemoAddresses(): DemoAddresses {
  return DEMO;
}
