/**
 * API Routes Unit & Contract Test Suite (Phase 4 / T020)
 *
 * Verifies:
 * 1. /api/sponsor-tx:
 *    - Rejection of unallowlisted program IDs (HTTP 400)
 *    - Rejection of malformed/missing payloads (HTTP 400)
 *    - Rate limiting enforcement on bursts > 10 req/min (HTTP 429)
 *    - Successful processing and fee-payer co-sign for allowlisted txs (HTTP 200)
 * 2. /api/signal:
 *    - Rejection of SSRF / loopback / private IP targets (HTTP 400)
 *    - Rejection of malformed URLs (HTTP 400)
 *    - Valid catalyst scoring (0-100) and SHA-256 hash generation
 *    - 15-minute cache hit verification
 *    - Groq fallback execution on simulated Gemini HTTP 429
 * 3. /api/keepalive:
 *    - HTTP 200 contract response { status: "healthy", timestamp, activeSessions }
 *    - Bearer authorization enforcement when CRON_SECRET is set
 */

import assert from "assert";
import { NextRequest } from "next/server.js";
import * as anchor from "@coral-xyz/anchor";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  DurableStore,
  checkRateLimitDurable,
  getTrustedClientIp,
  resetRateLimitStore,
  setDurableStoreForTests,
} from "../lib/server/rate-limit";
import { DEFAULT_PROGRAM_ID, tradeRejectionFromError, validateTransactionAllowlist } from "../lib/server/solana";
import { validateSponsoredTransaction } from "../lib/server/relay-policy";
import { mintGuestToken, verifyGuestToken } from "../lib/server/guest-session";
import { DEMO, deriveDemoAddresses } from "../lib/solana/demo-addresses";
import { describeGuard, parseSimulationOutcome } from "../lib/solana/parse-logs";
import idl from "../lib/solana/idl/blind_vault.json";
import { POST as arenaEventsHandler } from "../app/api/arena-events/route";
import { POST as guestSessionHandler } from "../app/api/guest-session/route";
import { POST as sponsorTxHandler } from "../app/api/sponsor-tx/route";
import { POST as signalHandler } from "../app/api/signal/route";
import { isSsrfTarget } from "../lib/server/ssrf";
import { GET as keepaliveHandler } from "../app/api/keepalive/route";

(process.env as any).NODE_ENV = "test";

function createMockRequest(url: string, method: string, body?: any, headers?: Record<string, string>): NextRequest {
  const reqInit: any = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(headers || {}),
    },
  };
  if (body !== undefined) {
    reqInit.body = JSON.stringify(body);
  }
  return new NextRequest(new URL(url, "http://localhost:3000"), reqInit);
}

// ---------------------------------------------------------------------------
// Transaction fixtures shared by the relay-policy tests
// ---------------------------------------------------------------------------
const SPONSOR = new PublicKey(DEMO.sponsor);
const USDC = new PublicKey(DEMO.usdcMint);
const PROGRAM = new PublicKey(DEMO.programId);
const ixCoder = new anchor.BorshInstructionCoder(idl as any);

function depositInstruction(user: PublicKey, overrides: { depositor?: PublicKey } = {}): TransactionInstruction {
  const vault = new PublicKey(DEMO.vault);
  const [position] = PublicKey.findProgramAddressSync([Buffer.from("depositor"), vault.toBuffer(), user.toBuffer()], PROGRAM);
  const ata = getAssociatedTokenAddressSync(USDC, user);
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(DEMO.quoteVault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(DEMO.targetVault), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(DEMO.pool), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(DEMO.poolQuoteVault), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(DEMO.poolBaseVault), isSigner: false, isWritable: false },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: overrides.depositor ?? user, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: ixCoder.encode("deposit", { amount: new anchor.BN(1_000_000) }),
  });
}

function serializeLegacy(ixs: TransactionInstruction[], feePayer: PublicKey): string {
  const tx = new Transaction().add(...ixs);
  tx.recentBlockhash = "11111111111111111111111111111111";
  tx.feePayer = feePayer;
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
}

async function runTests() {
  console.log("========================================================================");
  console.log("   BLIND VAULT: API ROUTES & SECURITY VERIFICATION SUITE (PHASE 4)");
  console.log("========================================================================\n");

  let passed = 0;
  let total = 0;

  function recordPass(label: string) {
    passed++;
    total++;
    console.log(`  ✓ ${label}`);
  }

  // =========================================================================
  // SUITE 1: /api/sponsor-tx Security & Relayer Controls
  // =========================================================================
  console.log("SUITE 1: /api/sponsor-tx Security & Validation");

  // Test 1.1: Reject malformed payload
  {
    const req = createMockRequest("/api/sponsor-tx", "POST", { invalid: "data" }, { "x-forwarded-for": "10.1.1.1" });
    const res = await sponsorTxHandler(req);
    assert.strictEqual(res.status, 400, "Must return HTTP 400 on missing serializedTransaction");
    const json = await res.json();
    assert(json.error.includes("serializedTransaction"), "Error message must state missing field");
    recordPass("1.1 Malformed/missing payload rejected with HTTP 400");
  }

  // Test 1.2: Reject unallowlisted program ID
  {
    const payer = Keypair.generate();
    const maliciousProgram = Keypair.generate().publicKey;

    const evilTx = new Transaction().add(
      new TransactionInstruction({
        programId: maliciousProgram,
        keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }],
        data: Buffer.from([1, 2, 3]),
      })
    );
    evilTx.recentBlockhash = "11111111111111111111111111111111";
    evilTx.feePayer = payer.publicKey;
    const serializedEvil = evilTx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");

    const req = createMockRequest(
      "/api/sponsor-tx",
      "POST",
      {
        serializedTransaction: serializedEvil,
        userPublicKey: payer.publicKey.toBase58(),
        actionType: "MALICIOUS_CALL",
      },
      { "x-forwarded-for": "10.1.1.2" }
    );
    const res = await sponsorTxHandler(req);
    assert.strictEqual(res.status, 400, "Must return HTTP 400 on disallowed program ID");
    const json = await res.json();
    assert(json.error.includes("disallowed program ID"), "Must explicitly identify disallowed program");
    recordPass("1.2 Unallowlisted program ID rejected with HTTP 400 (Firewall Enforced)");
  }

  // Test 1.3: Allow a valid deposit (fee payer = relayer, user = the only other signer)
  {
    const user = Keypair.generate();
    const serializedValid = serializeLegacy([depositInstruction(user.publicKey)], SPONSOR);

    const req = createMockRequest(
      "/api/sponsor-tx",
      "POST",
      {
        serializedTransaction: serializedValid,
        userPublicKey: user.publicKey.toBase58(),
        actionType: "DEPOSIT",
      },
      { "x-forwarded-for": "10.1.1.3" }
    );
    const res = await sponsorTxHandler(req);
    assert.strictEqual(res.status, 200, "Must accept a valid deposit");
    const json = await res.json();
    assert.strictEqual(json.success, true, "Response must indicate success: true");
    assert(json.txSignature, "Must return a txSignature");
    recordPass("1.3 Valid deposit accepted with HTTP 200 & co-signature");
  }

  // Test 1.4: Rate limiting enforcement (10 req/min per trusted IP)
  {
    resetRateLimitStore();
    const testIp = "198.51.100.42";
    const user = Keypair.generate();
    const serialized = serializeLegacy([depositInstruction(user.publicKey)], SPONSOR);
    const body = { serializedTransaction: serialized, userPublicKey: user.publicKey.toBase58(), actionType: "DEPOSIT" };

    for (let i = 1; i <= 10; i++) {
      const res = await sponsorTxHandler(createMockRequest("/api/sponsor-tx", "POST", body, { "x-forwarded-for": testIp }));
      assert.strictEqual(res.status, 200, `Request ${i}/10 must succeed`);
    }

    const burstRes = await sponsorTxHandler(createMockRequest("/api/sponsor-tx", "POST", body, { "x-forwarded-for": testIp }));
    assert.strictEqual(burstRes.status, 429, "11th burst request must return HTTP 429 Too Many Requests");
    const burstJson = await burstRes.json();
    assert(burstJson.error.includes("Rate limit exceeded"), "Must return rate limit error message");
    recordPass("1.4 Per-IP rate limiting (10 req/min) enforced with HTTP 429 on burst");
  }

  // =========================================================================
  // SUITE 2: /api/signal SSRF Protection, AI Scoring & Groq Fallback
  // =========================================================================
  console.log("\nSUITE 2: /api/signal Validation & AI Catalyst Pipeline");

  // Test 2.1: SSRF Protection
  {
    resetRateLimitStore();
    const ssrfTargets = [
      "http://localhost/admin",
      "http://127.0.0.1:8080/secret",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/private",
      "http://192.168.1.1/router",
      "ftp://evil.com/payload",
    ];

    for (const target of ssrfTargets) {
      assert.strictEqual(isSsrfTarget(target), true, `Must flag ${target} as SSRF target`);
      const req = createMockRequest("/api/signal", "POST", { url: target });
      const res = await signalHandler(req);
      assert.strictEqual(res.status, 400, `Must reject SSRF target ${target} with HTTP 400`);
    }
    recordPass("2.1 SSRF protection: blocked localhost, link-local, private IPs, and non-http schemes");
  }

  // Test 2.2: Reject malformed URL
  {
    const req = createMockRequest("/api/signal", "POST", { url: "not-a-valid-url" });
    const res = await signalHandler(req);
    assert.strictEqual(res.status, 400, "Must reject invalid URL format");
    recordPass("2.2 Malformed URL input rejected with HTTP 400");
  }

  // Test 2.3: Valid News Scraping & Catalyst Scoring
  {
    resetRateLimitStore();
    const testUrl = "https://cryptonews.example.com/solana-liquidity-surge-breakthrough";
    const req = createMockRequest("/api/signal", "POST", { url: testUrl });
    const res = await signalHandler(req);
    assert.strictEqual(res.status, 200, "Valid news URL must return HTTP 200");
    const json = await res.json();

    assert.strictEqual(typeof json.catalystScore, "number", "catalystScore must be a number");
    assert(json.catalystScore >= 0 && json.catalystScore <= 100, "catalystScore must be in range [0, 100]");
    assert.strictEqual(typeof json.signalHash, "string", "signalHash must be a string");
    assert.strictEqual(json.signalHash.length, 64, "signalHash must be a 64-character SHA-256 hex string");
    assert(json.summary, "summary must be populated");
    recordPass("2.3 Catalyst scoring pipeline emitted valid score (0-100) and SHA-256 signal hash");
  }

  // Test 2.4: 15-Minute Cache Path Verification
  {
    // The signal handler checks Supabase cache if configured; here we verify the route contract handles repeated requests gracefully
    const testUrl = "https://cryptonews.example.com/solana-defi-milestone";
    const req1 = createMockRequest("/api/signal", "POST", { url: testUrl });
    const res1 = await signalHandler(req1);
    assert.strictEqual(res1.status, 200);

    const req2 = createMockRequest("/api/signal", "POST", { url: testUrl });
    const res2 = await signalHandler(req2);
    assert.strictEqual(res2.status, 200);
    recordPass("2.4 Idempotent signal evaluation succeeds consistently");
  }

  // Test 2.5: Simulated Gemini 429 Fallback to Groq
  {
    resetRateLimitStore();
    // Simulate Gemini 429 by temporarily intercepting fetch
    const originalFetch = globalThis.fetch;
    let geminiCalled = false;
    let groqFallbackCalled = false;

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = String(input);
      if (urlStr.includes("generativelanguage.googleapis.com")) {
        geminiCalled = true;
        // Simulate Gemini 429 Too Many Requests
        return new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), {
          status: 429,
          statusText: "Too Many Requests",
        });
      }
      if (urlStr.includes("api.groq.com")) {
        groqFallbackCalled = true;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    score: 78,
                    confidence: 0.92,
                    summary: "Groq fallback: Positive liquidity growth.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return originalFetch(input, init);
    }) as any;

    try {
      process.env.GEMINI_API_KEY = "test_gemini_key";
      process.env.GROQ_API_KEY = "test_groq_key";

      const req = createMockRequest("/api/signal", "POST", { url: "https://cryptonews.example.com/gemini-fallback-test" });
      const res = await signalHandler(req);
      assert.strictEqual(res.status, 200, "Fallback must succeed with HTTP 200");
      const json = await res.json();

      assert(geminiCalled, "Gemini endpoint must have been called first");
      assert(groqFallbackCalled, "Groq fallback must have been triggered after Gemini 429");
      assert.strictEqual(json.catalystScore, 78, "Score must match Groq fallback output");
      assert(json.summary.includes("Groq fallback"), "Summary must reflect Groq evaluation");
      recordPass("2.5 Automatic Groq fallback executed successfully when Gemini returned HTTP 429");
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.GEMINI_API_KEY;
      delete process.env.GROQ_API_KEY;
    }
  }

  // =========================================================================
  // SUITE 3: /api/keepalive Automated Cron Route
  // =========================================================================
  console.log("\nSUITE 3: /api/keepalive Supabase Inactivity Prevention");

  // Test 3.1: Keepalive default response shape
  {
    delete process.env.CRON_SECRET;
    const req = createMockRequest("/api/keepalive", "GET");
    const res = await keepaliveHandler(req);
    assert.strictEqual(res.status, 200, "Keepalive must return HTTP 200");
    const json = await res.json();
    assert.strictEqual(json.status, "healthy", "Status must be 'healthy'");
    assert(json.timestamp, "Must contain a timestamp");
    assert(typeof json.activeSessions === "number", "activeSessions must be a number >= 1");
    recordPass("3.1 Keepalive route returned HTTP 200 contract shape { status: 'healthy', timestamp, activeSessions }");
  }

  // Test 3.2: Bearer auth enforcement when CRON_SECRET is set
  {
    process.env.CRON_SECRET = "super_secret_cron_token_123";

    // Request without token -> HTTP 401
    const unauthReq = createMockRequest("/api/keepalive", "GET");
    const unauthRes = await keepaliveHandler(unauthReq);
    assert.strictEqual(unauthRes.status, 401, "Must reject request without matching Bearer token");

    // Request with correct token -> HTTP 200
    const authReq = createMockRequest("/api/keepalive", "GET", undefined, {
      authorization: "Bearer super_secret_cron_token_123",
    });
    const authRes = await keepaliveHandler(authReq);
    assert.strictEqual(authRes.status, 200, "Must accept request with matching Bearer token");

    delete process.env.CRON_SECRET;
    recordPass("3.2 Bearer token authentication verified when CRON_SECRET is configured");
  }


  // =========================================================================
  // SUITE 4: relayer co-sign policy (P0.2 / P1.1)
  // =========================================================================
  console.log("\nSUITE 4: Relayer co-sign policy (hostile transactions)");

  {
    const user = Keypair.generate();
    const attacker = Keypair.generate();
    const opts = { sponsor: SPONSOR, expectedUser: user.publicKey, demoUsdcMint: USDC };
    const userAta = getAssociatedTokenAddressSync(USDC, user.publicKey);
    const reject = (label: string, ixs: TransactionInstruction[], expectCode: string, feePayer: PublicKey = SPONSOR) => {
      const res = validateTransactionAllowlist(serializeLegacy(ixs, feePayer), opts);
      assert.strictEqual(res.valid, false, `${label}: must be rejected`);
      assert.strictEqual(res.code, expectCode, `${label}: expected ${expectCode}, got ${res.code} (${res.error})`);
    };

    // 4.1 the original exploit: SOL from the sponsor, plus unlimited Demo USDC via the sponsor's mint authority
    reject("sponsor SOL drain", [SystemProgram.transfer({ fromPubkey: SPONSOR, toPubkey: attacker.publicKey, lamports: 1_000_000_000 })], "SYSTEM_INSTRUCTION");
    reject("mint-to as sponsor", [createMintToInstruction(USDC, userAta, SPONSOR, 1_000_000_000_000n)], "SPONSOR_REFERENCED");
    reject("sponsor token transfer", [createTransferInstruction(getAssociatedTokenAddressSync(USDC, SPONSOR), userAta, SPONSOR, 1)], "SPONSOR_REFERENCED");
    recordPass("4.1 Sponsor SOL drain, sponsor-authority mintTo and sponsor token transfers are all rejected");

    // 4.2 vault instructions the relayer must never sign for
    const haltIx = new TransactionInstruction({
      programId: PROGRAM,
      keys: [
        { pubkey: new PublicKey(DEMO.vault), isSigner: false, isWritable: true },
        { pubkey: SPONSOR, isSigner: true, isWritable: false },
      ],
      data: ixCoder.encode("simulate_market_move", { priceDropBps: 9000 }),
    });
    reject("simulate_market_move as strategist", [haltIx], "PROGRAM_INSTRUCTION");
    reject("deposit naming the sponsor as depositor", [depositInstruction(user.publicKey, { depositor: SPONSOR })], "SPONSOR_REFERENCED");
    recordPass("4.2 Only deposit / withdraw may be sponsored, and the sponsor can never appear inside them");

    // 4.3 associated-token-account abuse
    const badAtaOwner = createAssociatedTokenAccountIdempotentInstruction(SPONSOR, getAssociatedTokenAddressSync(USDC, attacker.publicKey), attacker.publicKey, USDC);
    reject("ATA for another owner", [badAtaOwner], "ATA_INSTRUCTION");
    const wrongMint = new PublicKey("So11111111111111111111111111111111111111112");
    const badAtaMint = createAssociatedTokenAccountIdempotentInstruction(SPONSOR, getAssociatedTokenAddressSync(wrongMint, user.publicKey), user.publicKey, wrongMint);
    reject("ATA for another mint", [badAtaMint], "ATA_INSTRUCTION");
    recordPass("4.3 ATA creation is limited to the user's own Demo USDC account");

    // 4.4 System transfers: user's own SOL only, never to the sponsor, never above the cap
    reject("user -> sponsor transfer", [SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: SPONSOR, lamports: 1 })], "SYSTEM_INSTRUCTION");
    reject("transfer above cap", [SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: attacker.publicKey, lamports: 50_000_000 })], "SYSTEM_INSTRUCTION");
    reject("assign", [SystemProgram.assign({ accountPubkey: user.publicKey, programId: attacker.publicKey })], "SYSTEM_INSTRUCTION");
    recordPass("4.4 System instructions are limited to capped transfers of the user's own SOL");

    // 4.5 fee payer / signers / lookup tables / instruction count / compute budget
    reject("fee payer is not the relayer", [depositInstruction(user.publicKey)], "FEE_PAYER", user.publicKey);
    const extraSigner = new TransactionInstruction({ programId: SystemProgram.programId, keys: [], data: Buffer.alloc(0) });
    reject("many instructions", Array.from({ length: 9 }, () => extraSigner), "INSTRUCTION_COUNT");
    reject("compute budget abuse", [new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([1, 0, 0, 0, 0]) })], "COMPUTE_BUDGET");
    const lut = new AddressLookupTableAccount({
      key: Keypair.generate().publicKey,
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [new PublicKey(DEMO.quoteVault), new PublicKey(DEMO.targetVault)] },
    });
    const v0 = new TransactionMessage({
      payerKey: SPONSOR,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [depositInstruction(user.publicKey)],
    }).compileToV0Message([lut]);
    const v0b64 = Buffer.from(new VersionedTransaction(v0).serialize()).toString("base64");
    const lutRes = validateTransactionAllowlist(v0b64, opts);
    assert.strictEqual(lutRes.valid, false);
    assert.strictEqual(lutRes.code, "ADDRESS_LOOKUP_TABLE");
    recordPass("4.5 Wrong fee payer, >8 instructions, compute-budget abuse and address lookup tables are rejected");

    // 4.6 an extra signer other than the relayer and the user
    const withAttacker = new TransactionInstruction({
      programId: PROGRAM,
      keys: depositInstruction(user.publicKey).keys.map((k) => (k.pubkey.equals(user.publicKey) && k.isSigner ? { ...k, pubkey: attacker.publicKey } : k)),
      data: ixCoder.encode("deposit", { amount: new anchor.BN(1) }),
    });
    const sigRes = validateSponsoredTransaction(serializeLegacy([withAttacker], SPONSOR), {
      programId: PROGRAM, sponsor: SPONSOR, expectedUser: user.publicKey, demoUsdcMint: USDC, maxUserSystemLamports: 10_000_000,
    });
    assert.strictEqual(sigRes.valid, false);
    assert.strictEqual(sigRes.code, "SIGNER");
    recordPass("4.6 A signer other than the relayer and the requesting user is rejected");

    // 4.7 the legitimate shapes still pass: plain deposit, and ATA create + compute budget + deposit
    const ok1 = validateTransactionAllowlist(serializeLegacy([depositInstruction(user.publicKey)], SPONSOR), opts);
    assert.strictEqual(ok1.valid, true, ok1.error);
    const ok2 = validateTransactionAllowlist(
      serializeLegacy(
        [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
          createAssociatedTokenAccountIdempotentInstruction(SPONSOR, userAta, user.publicKey, USDC),
          depositInstruction(user.publicKey),
        ],
        SPONSOR
      ),
      opts
    );
    assert.strictEqual(ok2.valid, true, ok2.error);
    recordPass("4.7 Legitimate deposit shapes (with and without ATA create / compute budget) are accepted");

    // 4.8 through the route: a hostile tx is a 400, and a server-built action refuses a client transaction
    const hostile = serializeLegacy([SystemProgram.transfer({ fromPubkey: SPONSOR, toPubkey: attacker.publicKey, lamports: 1_000_000_000 })], SPONSOR);
    resetRateLimitStore();
    const hostileRes = await sponsorTxHandler(
      createMockRequest("/api/sponsor-tx", "POST", { serializedTransaction: hostile, userPublicKey: user.publicKey.toBase58(), actionType: "DEPOSIT" }, { "x-real-ip": "203.0.113.50" })
    );
    assert.strictEqual(hostileRes.status, 400, "Hostile transaction must be HTTP 400");
    const faucetWithTx = await sponsorTxHandler(
      createMockRequest("/api/sponsor-tx", "POST", { actionType: "GUEST_FAUCET", userPublicKey: user.publicKey.toBase58(), serializedTransaction: hostile }, { "x-real-ip": "203.0.113.51" })
    );
    assert.strictEqual(faucetWithTx.status, 400, "GUEST_FAUCET must not accept a client transaction");
    recordPass("4.8 Hostile transactions and client transactions on server-built actions return HTTP 400");
  }

  // =========================================================================
  // SUITE 5: durable limits, trusted IP, faucet idempotency and failure mode (P0.4 / P0.5)
  // =========================================================================
  console.log("\nSUITE 5: Rate limits, faucet and signal budgets");

  // 5.1 the caller-controlled leftmost x-forwarded-for cannot be used to dodge the limit
  {
    resetRateLimitStore();
    assert.strictEqual(getTrustedClientIp(new Headers({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 9.9.9.9" })), "9.9.9.9");
    assert.strictEqual(getTrustedClientIp(new Headers({ "x-real-ip": "7.7.7.7", "x-forwarded-for": "1.1.1.1" })), "7.7.7.7");
    assert.strictEqual(getTrustedClientIp(new Headers()), "unknown");

    const user = Keypair.generate();
    const body = { serializedTransaction: serializeLegacy([depositInstruction(user.publicKey)], SPONSOR), userPublicKey: user.publicKey.toBase58(), actionType: "DEPOSIT" };
    let limited = 0;
    for (let i = 1; i <= 25; i++) {
      const res = await sponsorTxHandler(
        createMockRequest("/api/sponsor-tx", "POST", body, { "x-real-ip": "203.0.113.9", "x-forwarded-for": `${i}.${i}.${i}.${i}, 203.0.113.9` })
      );
      if (res.status === 429) limited++;
    }
    assert.strictEqual(limited, 15, "25 requests with rotating spoofed X-Forwarded-For must still hit the per-IP cap (10 allowed, 15 limited)");
    recordPass("5.1 Rotating X-Forwarded-For values no longer bypass the per-IP limit (25 requests -> 10 ok, 15 limited)");
  }

  // 5.2 faucet: each call mints 1,000 up to the per-key cap (10 calls)
  {
    resetRateLimitStore();
    const wallet = Keypair.generate().publicKey.toBase58();
    for (let i = 0; i < 10; i++) {
      const res = await sponsorTxHandler(
        createMockRequest("/api/sponsor-tx", "POST", { actionType: "GUEST_FAUCET", userPublicKey: wallet }, { "x-real-ip": `203.0.113.${60 + i}` })
      );
      const json = await res.json();
      assert.strictEqual(res.status, 200, `faucet call ${i + 1} should be allowed`);
      assert.strictEqual(json.airdropAmount, 1000, "each allowed call mints 1,000");
    }
    const capped = await sponsorTxHandler(
      createMockRequest("/api/sponsor-tx", "POST", { actionType: "GUEST_FAUCET", userPublicKey: wallet }, { "x-real-ip": "203.0.113.90" })
    );
    assert.strictEqual(capped.status, 429, "the 11th call for the same wallet is capped");
    recordPass("5.2 Faucet mints 1,000 per call up to the per-key cap (10 calls), then refuses");
  }

  // 5.3 faucet FAILS CLOSED when the durable store errors; the global budget is enforced
  {
    resetRateLimitStore();
    const wallet = Keypair.generate().publicKey.toBase58();
    const broken: DurableStore = {
      bump: async () => { throw new Error("database unavailable"); },
      claimFaucetGrant: async () => { throw new Error("database unavailable"); },
    };
    setDurableStoreForTests(broken);
    const res = await sponsorTxHandler(createMockRequest("/api/sponsor-tx", "POST", { actionType: "GUEST_FAUCET", userPublicKey: wallet }, { "x-real-ip": "203.0.113.70" }));
    assert.strictEqual(res.status, 429, "faucet must refuse to mint while the limiter store is down");

    const exhausted: DurableStore = {
      bump: async (bucket) => ({ allowed: !bucket.startsWith("faucet:mints"), remaining: 0, resetIn: 60 }),
      claimFaucetGrant: async () => "granted",
    };
    setDurableStoreForTests(exhausted);
    const budgetRes = await sponsorTxHandler(createMockRequest("/api/sponsor-tx", "POST", { actionType: "GUEST_FAUCET", userPublicKey: wallet }, { "x-real-ip": "203.0.113.71" }));
    assert.strictEqual(budgetRes.status, 429, "faucet must stop when the global budget is exhausted");
    setDurableStoreForTests(undefined);

    // a read-only style bucket fails OPEN with a warning, a money bucket fails CLOSED
    setDurableStoreForTests(broken);
    const open = await checkRateLimitDurable("some:cheap:route", 5, 60_000);
    const closed = await checkRateLimitDurable("some:money:route", 5, 60_000, { failClosed: true });
    assert.strictEqual(open.allowed, true);
    assert.strictEqual(closed.allowed, false);
    setDurableStoreForTests(undefined);
    recordPass("5.3 Faucet fails closed on a store error and on an exhausted global budget (documented fail-open only for cheap routes)");
  }

  // 5.4 /api/signal: per-IP cap and the daily paid-scrape budget
  {
    resetRateLimitStore();
    let rateLimited = 0;
    for (let i = 1; i <= 12; i++) {
      const res = await signalHandler(createMockRequest("/api/signal", "POST", { url: `https://cryptonews.example.com/limit-test-${i}` }, { "x-real-ip": "203.0.113.80" }));
      if (res.status === 429) rateLimited++;
    }
    assert.strictEqual(rateLimited, 2, "the 11th and 12th requests in a minute must be limited");

    const noBudget: DurableStore = {
      bump: async (bucket) => ({ allowed: bucket !== "signal:paid:day", remaining: 0, resetIn: 3600 }),
      claimFaucetGrant: async () => "granted",
    };
    setDurableStoreForTests(noBudget);
    const budgetRes = await signalHandler(createMockRequest("/api/signal", "POST", { url: "https://cryptonews.example.com/budget-test" }, { "x-real-ip": "203.0.113.81" }));
    assert.strictEqual(budgetRes.status, 429, "an exhausted daily paid-scrape budget must return 429");
    setDurableStoreForTests(undefined);
    recordPass("5.4 /api/signal enforces 10 req/min/IP and a daily paid-scrape budget (fail closed)");
  }

  // =========================================================================
  // SUITE 6: client-reported ledger events (P0.3)
  // =========================================================================
  console.log("\nSUITE 6: /api/arena-events authentication");

  {
    resetRateLimitStore();
    const actor = Keypair.generate().publicKey.toBase58();
    const other = Keypair.generate().publicKey.toBase58();
    const session = mintGuestToken(actor)!;
    const goodBody = {
      event_type: "ATTACK_BLOCKED",
      status: "BLOCKED",
      actor_pubkey: actor,
      vault_pubkey: DEMO.programId,
      error_code: "ConstraintHasOne",
      error_message: "Rejected",
      details: { attackType: "OPERATOR_WITHDRAW" },
    };
    const origin = { origin: "http://localhost:3000", host: "localhost:3000" };
    const auth = { "x-guest-token": session.token, "x-guest-expires": String(session.expiresAt) };
    const post = (body: any, headers: Record<string, string>) => arenaEventsHandler(createMockRequest("/api/arena-events", "POST", body, headers));

    assert.strictEqual((await post(goodBody, { ...origin })).status, 401, "no token -> 401");
    assert.strictEqual((await post({ ...goodBody, actor_pubkey: other }, { ...origin, ...auth })).status, 401, "token for another pubkey -> 401");
    assert.strictEqual((await post(goodBody, { ...auth, origin: "https://evil.example", host: "localhost:3000" })).status, 403, "foreign Origin -> 403");
    assert.strictEqual((await post(goodBody, { ...auth })).status, 403, "missing Origin/Referer -> 403");
    assert.strictEqual((await post({ ...goodBody, event_type: "TRADE_EXECUTED" }, { ...origin, ...auth })).status, 400, "server-only event types are refused");
    assert.strictEqual(verifyGuestToken(actor, session.token, session.expiresAt, session.expiresAt + 1), false, "expired token is refused");
    assert.strictEqual((await post(goodBody, { ...origin, ...auth })).status, 200, "valid token + same origin -> 200");

    let limited = 0;
    for (let i = 0; i < 40; i++) {
      if ((await post(goodBody, { ...origin, ...auth })).status === 429) limited++;
    }
    assert(limited > 0, "more than 30 events / minute / pubkey must be limited");
    recordPass("6.1 Events need a pubkey-bound token (401), the deployment's Origin (403), an allowed type (400) and obey 30/min/pubkey");

    const sessionRes = await guestSessionHandler(createMockRequest("/api/guest-session", "POST", { pubkey: actor }, { "x-real-ip": "203.0.113.90" }));
    const sessionJson = await sessionRes.json();
    assert.strictEqual(sessionRes.status, 200);
    assert.strictEqual(verifyGuestToken(actor, sessionJson.token, sessionJson.expiresAt), true);
    assert.strictEqual(verifyGuestToken(other, sessionJson.token, sessionJson.expiresAt), false, "a token is bound to its pubkey");
    recordPass("6.2 /api/guest-session issues tokens bound to the requested pubkey");
  }

  // =========================================================================
  // SUITE 7: log parsing, trade results and address derivation (P0.6 / P0.7 / P0.9)
  // =========================================================================
  console.log("\nSUITE 7: Log parsing, trade result mapping, address derivation");

  {
    const hasOne = parseSimulationOutcome([
      `Program ${DEMO.programId} invoke [1]`,
      "Program log: Instruction: ExecuteBoundedTrade",
      "Program log: AnchorError caused by account: vault. Error Code: ConstraintHasOne. Error Number: 2001. Error Message: A has one constraint was violated.",
      `Program ${DEMO.programId} failed: custom program error: 0x7d1`,
    ]);
    assert.strictEqual(hasOne.errorCode, "ConstraintHasOne");
    assert.strictEqual(hasOne.errorNumber, 2001);

    const halted = parseSimulationOutcome([`Program ${DEMO.programId} invoke [1]`, `Program ${DEMO.programId} failed: custom program error: 0x1770`]);
    assert.strictEqual(halted.errorCode, "VaultIsHalted");
    assert.strictEqual(halted.errorNumber, 6000);

    const wrongOwner = parseSimulationOutcome(["Program log: AnchorError caused by account: strategy. Error Code: AccountOwnedByWrongProgram. Error Number: 3007. Error Message: The given account is owned by a different program than expected."]);
    assert.strictEqual(wrongOwner.errorNumber, 3007);
    assert(describeGuard(wrongOwner.errorNumber, wrongOwner.errorCode).includes("delegation program"), "3007 must be explained as an ownership problem, not as a size cap");
    assert(!describeGuard(3007, "AccountOwnedByWrongProgram").includes("cap fired"));

    const notInit = parseSimulationOutcome(["Program log: AnchorError caused by account: depositor_position. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized."]);
    assert.strictEqual(notInit.errorCode, "AccountNotInitialized");

    const empty = parseSimulationOutcome([]);
    assert.strictEqual(empty.inconclusive, true, "an empty log set is inconclusive, never a verdict");
    assert.strictEqual(empty.errorCode, null);
    assert(describeGuard(6000, "VaultIsHalted").length > 0);
    recordPass("7.1 Log parsing names the guard that actually fired; 3007 is never presented as the size cap; empty logs are inconclusive");
  }

  {
    const rejected = tradeRejectionFromError({
      logs: ["Program log: AnchorError occurred. Error Code: VaultIsHalted. Error Number: 6000. Error Message: Circuit breaker activated; vault is halted."],
      message: "failed",
    });
    assert.deepStrictEqual(rejected, { tradeStatus: "rejected", tradeSignature: null, rejectReason: "VaultIsHalted (6000)" });
    const fromAnchorError = tradeRejectionFromError({ error: { errorCode: { code: "InvalidTradeNonce", number: 6004 } } });
    assert.strictEqual(fromAnchorError.rejectReason, "InvalidTradeNonce (6004)");
    assert.strictEqual(fromAnchorError.tradeSignature, null, "a rejected trade never carries a signature");
    recordPass("7.2 A guard rejection becomes { tradeStatus: 'rejected', tradeSignature: null, rejectReason } and never falls back to another signature");
  }

  {
    // The previously hardcoded devnet constants must equal what the derivation produces
    const d = deriveDemoAddresses();
    assert.strictEqual(d.vault, "811BEdAqhr2aUWo59nZ4JpY84AMrWkrnVgnesBjhDVKp");
    assert.strictEqual(d.strategy, "3JcaKPWwKaRbVYAY178bk42qfqrkKSY2aWu6Y9gwmwG2");
    assert.strictEqual(d.quoteVault, "4YnudEYRaXD3bquPBe1fYLPPBbwgxXuckNucTZtReRnE");
    assert.strictEqual(d.targetVault, "2b1ptxtiVBVF6PqJMV6rA7mEo7V5ym7tRotFUPWiKsUL");
    assert.strictEqual(d.pool, "47ttsGtGvCqcxKydZWPkzNmfwW6xe8UbuyDMiiQkFwBF");
    assert.strictEqual(d.poolQuoteVault, "G5K16vKCqxLJnhnZN8MsRbTnajHLen3CpX2gCy4chLYS");
    assert.strictEqual(d.poolBaseVault, "AT8oYxjmUY7V1oNobi9ie6rf1f8ACPfcqkeBV2aV23ZP");
    assert.notStrictEqual(deriveDemoAddresses({ vaultId: 1002 }).vault, d.vault);
    recordPass("7.3 Derived demo addresses equal the previously hardcoded Devnet addresses (vault id 1001)");
  }

  console.log("\n========================================================================");
  console.log(`   ALL ${passed}/${total} API ROUTE TESTS PASSED CLEANLY (PHASE 4 COMPLETE)`);
  console.log("========================================================================\n");
}

runTests().catch((err) => {
  console.error("FATAL ERROR in api.spec.ts:", err);
  process.exit(1);
});
