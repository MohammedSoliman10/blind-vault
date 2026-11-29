import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { verifyTeeRpcIntegrity } from "@magicblock-labs/ephemeral-rollups-sdk";
import { DEMO, getDemoAddresses, DELEGATION_PROGRAM_ID, TEE_RPC_URL, TEE_VALIDATOR } from "../../../lib/solana/demo-addresses";


export const dynamic = "force-dynamic";
export const maxDuration = 20;

let cachedQuoteStatus: {
  verified: boolean;
  timestamp: number;
  error?: string;
} | null = null;

/** Permissioned demo account created by the gate script (see README: "ACL demo account"). */
const ACL_DEMO_ACCOUNT = DEMO.aclDemoAccount;

export type ProbeResult = "denied" | "hidden" | "readable" | "unreachable";

/**
 * Reads an account from the TEE RPC WITHOUT an auth token and reports exactly what came back:
 *  - denied:      HTTP 401/403 or a JSON-RPC error (the endpoint refused the unauthenticated read)
 *  - hidden:      the endpoint answered normally but returned no account data (null)
 *  - readable:    account data was returned to an unauthenticated caller
 *  - unreachable: network error, timeout or a 5xx (this says NOTHING about the ACL)
 */
async function probeTeeAccount(address: string): Promise<{ address: string; result: ProbeResult; httpStatus: number | null; dataBytes: number }> {
  try {
    const res = await fetch(TEE_RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [address, { encoding: "base64" }] }),
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401 || res.status === 403) {
      return { address, result: "denied", httpStatus: res.status, dataBytes: 0 };
    }
    if (!res.ok) {
      return { address, result: "unreachable", httpStatus: res.status, dataBytes: 0 };
    }
    const json = await res.json();
    if (json?.error) return { address, result: "denied", httpStatus: res.status, dataBytes: 0 };
    if (json?.result?.value === null || json?.result?.value === undefined) {
      return { address, result: "hidden", httpStatus: res.status, dataBytes: 0 };
    }
    const b64: string = json.result.value.data?.[0] || "";
    return { address, result: "readable", httpStatus: res.status, dataBytes: Math.floor((b64.length * 3) / 4) };
  } catch {
    return { address, result: "unreachable", httpStatus: null, dataBytes: 0 };
  }
}

async function isStrategyDelegated(): Promise<boolean | null> {
  try {
    const rpc = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
    const info = await new Connection(rpc, "confirmed").getAccountInfo(new PublicKey(getDemoAddresses().strategy));
    if (!info) return null;
    return info.owner.toBase58() === DELEGATION_PROGRAM_ID;
  } catch {
    return null;
  }
}

export async function GET() {
  const now = Date.now();
  let quoteVerified = false;
  let quoteError: string | null = null;

  // Cache quote verification for 60 seconds to avoid spamming the hardware attestation RPC
  if (cachedQuoteStatus && now - cachedQuoteStatus.timestamp < 60_000) {
    quoteVerified = cachedQuoteStatus.verified;
    quoteError = cachedQuoteStatus.error || null;
  } else {
    try {
      await verifyTeeRpcIntegrity(TEE_RPC_URL);
      quoteVerified = true;
      cachedQuoteStatus = { verified: true, timestamp: now };
    } catch (err: any) {
      quoteVerified = false;
      quoteError = err.message;
      cachedQuoteStatus = { verified: false, timestamp: now, error: err.message };
    }
  }

  const [aclDemo, strategy, delegated] = await Promise.all([
    probeTeeAccount(ACL_DEMO_ACCOUNT),
    probeTeeAccount(getDemoAddresses().strategy),
    isStrategyDelegated(),
  ]);

  return NextResponse.json({
    success: true,
    quoteVerified,
    quoteError,
    enclaveValidator: TEE_VALIDATOR,
    teeRpcUrl: TEE_RPC_URL,
    attestationEngine: "MagicBlock Intel TDX PER",
    sealedStrategyPda: getDemoAddresses().strategy,
    aclDemoAccount: ACL_DEMO_ACCOUNT,
    delegated, // true / false / null (null = Solana RPC unavailable)
    probes: { aclDemo, strategy },
    // Back-compat summary: true only when the endpoint actually refused or hid the account.
    aclBlocked: aclDemo.result === "denied" || aclDemo.result === "hidden",
    tdxAccountDataLength: aclDemo.dataBytes,
    timestamp: new Date().toISOString(),
  });
}
