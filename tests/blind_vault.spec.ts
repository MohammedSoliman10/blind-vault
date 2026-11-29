import { LiteSVM, FailedTransactionMetadata, TransactionMetadata } from 'litesvm';
import * as web3 from '@solana/web3.js';
import * as spl from '@solana/spl-token';
import * as anchor from '@coral-xyz/anchor';
import assert from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';

// Load IDL
const idlPath = fs.existsSync(path.resolve(process.cwd(), 'lib/solana/idl/blind_vault.json'))
  ? path.resolve(process.cwd(), 'lib/solana/idl/blind_vault.json')
  : path.resolve(process.cwd(), 'target/idl/blind_vault.json');
const idl = JSON.parse(fs.readFileSync(idlPath, 'utf-8'));
const PROGRAM_ID = new web3.PublicKey(idl.address);
const SBF_PATH = path.resolve(process.cwd(), 'target/deploy/blind_vault.so');
const MAGIC_PROGRAM_ID = 'Magic11111111111111111111111111111111111111';
const DELEGATION_PROGRAM_ID = 'DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh';

interface TestContext {
  svm: LiteSVM;
  program: anchor.Program;
  strategist: web3.Keypair;
  depositor: web3.Keypair;
  attacker: web3.Keypair;
  quoteMint: web3.Keypair;
  approvedTargetMint: web3.Keypair;
  unapprovedMint: web3.Keypair;
  depositorQuoteAta: web3.Keypair;
  attackerQuoteAta: web3.Keypair;
  vaultPda: web3.PublicKey;
  strategyPda: web3.PublicKey;
  pendingOrderPda: web3.PublicKey;
  quoteVaultPda: web3.PublicKey;
  targetVaultPda: web3.PublicKey;
  depositorPosPda: web3.PublicKey;
  demoPoolPda: web3.PublicKey;
  poolQuoteVaultPda: web3.PublicKey;
  poolBaseVaultPda: web3.PublicKey;
  unapprovedPoolPda: web3.PublicKey;
  unapprovedPoolQuoteVaultPda: web3.PublicKey;
  unapprovedPoolBaseVaultPda: web3.PublicKey;
  vaultId: anchor.BN;
}

function sendTx(svm: LiteSVM, tx: web3.Transaction, signers: web3.Keypair[]): TransactionMetadata | FailedTransactionMetadata {
  svm.expireBlockhash();
  tx.recentBlockhash = svm.latestBlockhash();
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  return (svm as any).inner.sendLegacyTransaction(tx.serialize());
}

function assertSuccess(res: TransactionMetadata | FailedTransactionMetadata, label: string) {
  if (res instanceof FailedTransactionMetadata) {
    const logs = res.meta().logs();
    throw new Error(`[FAIL] ${label} failed unexpectedly with error: ${JSON.stringify(res.err())}\nLogs: ${logs.join('\n')}`);
  }
}

function assertError(
  res: TransactionMetadata | FailedTransactionMetadata,
  expectedPattern: string | RegExp,
  label: string
) {
  if (!(res instanceof FailedTransactionMetadata)) {
    throw new Error(`[FAIL] ${label} succeeded when it was expected to fail!`);
  }
  const logs = res.meta().logs().join('\n');
  const matched = typeof expectedPattern === 'string'
    ? logs.includes(expectedPattern)
    : expectedPattern.test(logs);

  if (!matched) {
    throw new Error(
      `[FAIL] ${label} failed with wrong error.\nExpected pattern: ${expectedPattern}\nActual logs:\n${logs}`
    );
  }
}


function readVault(ctx: TestContext): any {
  const acc: any = ctx.svm.getAccount(ctx.vaultPda.toBase58() as any);
  return ctx.program.coder.accounts.decode('vaultState', Buffer.from(acc.data));
}

function readOrder(ctx: TestContext): any {
  const acc: any = ctx.svm.getAccount(ctx.pendingOrderPda.toBase58() as any);
  return ctx.program.coder.accounts.decode('pendingOrder', Buffer.from(acc.data));
}

/** SPL token account balance (u64 at offset 64). */
function tokenBal(ctx: TestContext, pk: web3.PublicKey): bigint {
  const acc: any = ctx.svm.getAccount(pk.toBase58() as any);
  return Buffer.from(acc.data).readBigUInt64LE(64);
}

/** Dual-asset NAV exactly as the program computes it (quote + target valued at pool price). */
function navOf(ctx: TestContext): bigint {
  const q = tokenBal(ctx, ctx.quoteVaultPda);
  const t = tokenBal(ctx, ctx.targetVaultPda);
  const pq = tokenBal(ctx, ctx.poolQuoteVaultPda);
  const pb = tokenBal(ctx, ctx.poolBaseVaultPda);
  return q + (pb > 0n ? (t * pq) / pb : 0n);
}

function poolAccounts(ctx: TestContext) {
  return {
    targetVault: ctx.targetVaultPda,
    demoPool: ctx.demoPoolPda,
    poolQuoteVault: ctx.poolQuoteVaultPda,
    poolBaseVault: ctx.poolBaseVaultPda,
  };
}

async function depositIx(ctx: TestContext, amount: number | bigint, who = ctx.depositor, pos = ctx.depositorPosPda, ata = ctx.depositorQuoteAta.publicKey) {
  return ctx.program.methods.deposit(new anchor.BN(amount.toString()))
    .accounts({
      vault: ctx.vaultPda,
      depositorPosition: pos,
      quoteVault: ctx.quoteVaultPda,
      ...poolAccounts(ctx),
      depositorTokenAccount: ata,
      depositor: who.publicKey,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
      systemProgram: web3.SystemProgram.programId,
    }).instruction();
}

async function depositFor(ctx: TestContext, amount: number | bigint, who = ctx.depositor, pos = ctx.depositorPosPda, ata = ctx.depositorQuoteAta.publicKey) {
  const ix = await depositIx(ctx, amount, who, pos, ata);
  assertSuccess(sendTx(ctx.svm, new web3.Transaction().add(ix), [who]), `Deposit ${amount}`);
}

async function withdrawIx(ctx: TestContext, shares: number | bigint, who = ctx.depositor, pos = ctx.depositorPosPda, ata = ctx.depositorQuoteAta.publicKey) {
  return ctx.program.methods.withdraw(new anchor.BN(shares.toString()))
    .accounts({
      vault: ctx.vaultPda,
      depositorPosition: pos,
      quoteVault: ctx.quoteVaultPda,
      ...poolAccounts(ctx),
      depositorTokenAccount: ata,
      owner: who.publicKey,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
    }).instruction();
}

async function withdrawFor(ctx: TestContext, shares: number | bigint, who = ctx.depositor, pos = ctx.depositorPosPda, ata = ctx.depositorQuoteAta.publicKey) {
  const ix = await withdrawIx(ctx, shares, who, pos, ata);
  return sendTx(ctx.svm, new web3.Transaction().add(ix), [who]);
}

async function evalSignal(ctx: TestContext, score: number, hashByte: number, nav: number) {
  const ix = await ctx.program.methods.evaluateSignalPrivate(score, Array(32).fill(hashByte), new anchor.BN(nav))
    .accounts({
      strategy: ctx.strategyPda,
      pendingOrder: ctx.pendingOrderPda,
      vault: ctx.vaultPda,
      strategist: ctx.strategist.publicKey,
    }).instruction();
  return sendTx(ctx.svm, new web3.Transaction().add(ix), [ctx.strategist]);
}

/** Executes the order currently committed in the PendingOrder slot (side and size come from the order). */
async function trade(ctx: TestContext, pool?: { demoPool: web3.PublicKey; poolQuoteVault: web3.PublicKey; poolBaseVault: web3.PublicKey }) {
  const ix = await ctx.program.methods.executeBoundedTrade()
    .accounts({
      vault: ctx.vaultPda,
      pendingOrder: ctx.pendingOrderPda,
      quoteVault: ctx.quoteVaultPda,
      targetVault: ctx.targetVaultPda,
      demoPool: pool?.demoPool ?? ctx.demoPoolPda,
      poolQuoteVault: pool?.poolQuoteVault ?? ctx.poolQuoteVaultPda,
      poolBaseVault: pool?.poolBaseVault ?? ctx.poolBaseVaultPda,
      strategist: ctx.strategist.publicKey,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
    }).instruction();
  return sendTx(ctx.svm, new web3.Transaction().add(ix), [ctx.strategist]);
}

async function haltVault(ctx: TestContext, bps = 600) {
  const ix = await ctx.program.methods.simulateMarketMove(bps)
    .accounts({ vault: ctx.vaultPda, strategist: ctx.strategist.publicKey }).instruction();
  assertSuccess(sendTx(ctx.svm, new web3.Transaction().add(ix), [ctx.strategist]), 'Halt vault');
}

async function resetBreakerIx(ctx: TestContext, signer: web3.Keypair) {
  return ctx.program.methods.resetBreaker()
    .accounts({
      vault: ctx.vaultPda,
      quoteVault: ctx.quoteVaultPda,
      targetVault: ctx.targetVaultPda,
      demoPool: ctx.demoPoolPda,
      poolQuoteVault: ctx.poolQuoteVaultPda,
      poolBaseVault: ctx.poolBaseVaultPda,
      strategist: signer.publicKey,
    }).instruction();
}

// Rewrite an account's data and/or owner inside LiteSVM (used to simulate delegation and price crashes).
function patchAccount(svm: LiteSVM, pk: web3.PublicKey, mutate: (data: Uint8Array) => void, newOwner?: string) {
  const acc: any = svm.getAccount(pk.toBase58() as any);
  const data = new Uint8Array(acc.data);
  mutate(data);
  svm.setAccount({
    address: pk.toBase58(),
    data,
    executable: acc.executable,
    lamports: acc.lamports,
    programAddress: newOwner ?? acc.programAddress,
    space: BigInt(data.length),
  } as any);
}

function setTokenBalance(ctx: TestContext, pk: web3.PublicKey, amount: bigint) {
  patchAccount(ctx.svm, pk, (d) => Buffer.from(d.buffer, d.byteOffset + 64, 8).writeBigUInt64LE(amount));
}

async function setupTestContext(): Promise<TestContext> {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM_ID.toBase58() as any, SBF_PATH);
  // Add MagicBlock PER commit CPI handler mock
  svm.addProgramFromFile(MAGIC_PROGRAM_ID as any, SBF_PATH);

  const strategist = web3.Keypair.generate();
  const depositor = web3.Keypair.generate();
  const attacker = web3.Keypair.generate();

  svm.airdrop(strategist.publicKey.toBase58() as any, 10_000_000_000n as any);
  svm.airdrop(depositor.publicKey.toBase58() as any, 10_000_000_000n as any);
  svm.airdrop(attacker.publicKey.toBase58() as any, 10_000_000_000n as any);

  const quoteMint = web3.Keypair.generate();
  const approvedTargetMint = web3.Keypair.generate();
  const unapprovedMint = web3.Keypair.generate();

  // Create 3 token mints
  const mintsTx = new web3.Transaction();
  mintsTx.add(
    web3.SystemProgram.createAccount({
      fromPubkey: strategist.publicKey,
      newAccountPubkey: quoteMint.publicKey,
      space: spl.MINT_SIZE,
      lamports: 1_461_600,
      programId: spl.TOKEN_PROGRAM_ID,
    }),
    spl.createInitializeMintInstruction(quoteMint.publicKey, 6, strategist.publicKey, null),

    web3.SystemProgram.createAccount({
      fromPubkey: strategist.publicKey,
      newAccountPubkey: approvedTargetMint.publicKey,
      space: spl.MINT_SIZE,
      lamports: 1_461_600,
      programId: spl.TOKEN_PROGRAM_ID,
    }),
    spl.createInitializeMintInstruction(approvedTargetMint.publicKey, 6, strategist.publicKey, null),

    web3.SystemProgram.createAccount({
      fromPubkey: strategist.publicKey,
      newAccountPubkey: unapprovedMint.publicKey,
      space: spl.MINT_SIZE,
      lamports: 1_461_600,
      programId: spl.TOKEN_PROGRAM_ID,
    }),
    spl.createInitializeMintInstruction(unapprovedMint.publicKey, 6, strategist.publicKey, null)
  );
  assertSuccess(sendTx(svm, mintsTx, [strategist, quoteMint, approvedTargetMint, unapprovedMint]), 'Create Mints');

  // Create depositor and attacker token accounts
  const depositorQuoteAta = web3.Keypair.generate();
  const attackerQuoteAta = web3.Keypair.generate();

  const userAtasTx = new web3.Transaction();
  userAtasTx.add(
    web3.SystemProgram.createAccount({
      fromPubkey: depositor.publicKey,
      newAccountPubkey: depositorQuoteAta.publicKey,
      space: spl.ACCOUNT_SIZE,
      lamports: 2_039_280,
      programId: spl.TOKEN_PROGRAM_ID,
    }),
    spl.createInitializeAccountInstruction(depositorQuoteAta.publicKey, quoteMint.publicKey, depositor.publicKey),
    spl.createMintToInstruction(quoteMint.publicKey, depositorQuoteAta.publicKey, strategist.publicKey, 50_000_000),

    web3.SystemProgram.createAccount({
      fromPubkey: attacker.publicKey,
      newAccountPubkey: attackerQuoteAta.publicKey,
      space: spl.ACCOUNT_SIZE,
      lamports: 2_039_280,
      programId: spl.TOKEN_PROGRAM_ID,
    }),
    spl.createInitializeAccountInstruction(attackerQuoteAta.publicKey, quoteMint.publicKey, attacker.publicKey)
  );
  assertSuccess(sendTx(svm, userAtasTx, [depositor, depositorQuoteAta, attacker, attackerQuoteAta, strategist]), 'Create User ATAs');

  const vaultId = new anchor.BN(1);
  const vaultIdBuffer = vaultId.toArrayLike(Buffer, 'le', 8);

  const [vaultPda] = web3.PublicKey.findProgramAddressSync([Buffer.from('vault'), vaultIdBuffer], PROGRAM_ID);
  const [strategyPda] = web3.PublicKey.findProgramAddressSync([Buffer.from('strategy'), vaultPda.toBuffer()], PROGRAM_ID);
  const [pendingOrderPda] = web3.PublicKey.findProgramAddressSync([Buffer.from('order'), vaultPda.toBuffer()], PROGRAM_ID);
  const [quoteVaultPda] = web3.PublicKey.findProgramAddressSync([Buffer.from('quote_vault'), vaultPda.toBuffer()], PROGRAM_ID);
  const [targetVaultPda] = web3.PublicKey.findProgramAddressSync([Buffer.from('target_vault'), vaultPda.toBuffer()], PROGRAM_ID);

  const [depositorPosPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('depositor'), vaultPda.toBuffer(), depositor.publicKey.toBuffer()],
    PROGRAM_ID
  );

  // Demo Pool (Approved target mint)
  const [demoPoolPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('demo_pool'), quoteMint.publicKey.toBuffer(), approvedTargetMint.publicKey.toBuffer()],
    PROGRAM_ID
  );
  const [poolQuoteVaultPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('pool_quote_vault'), demoPoolPda.toBuffer()],
    PROGRAM_ID
  );
  const [poolBaseVaultPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('pool_base_vault'), demoPoolPda.toBuffer()],
    PROGRAM_ID
  );

  // Unapproved Demo Pool (Quote <-> Unapproved mint)
  const [unapprovedPoolPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('demo_pool'), quoteMint.publicKey.toBuffer(), unapprovedMint.publicKey.toBuffer()],
    PROGRAM_ID
  );
  const [unapprovedPoolQuoteVaultPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('pool_quote_vault'), unapprovedPoolPda.toBuffer()],
    PROGRAM_ID
  );
  const [unapprovedPoolBaseVaultPda] = web3.PublicKey.findProgramAddressSync(
    [Buffer.from('pool_base_vault'), unapprovedPoolPda.toBuffer()],
    PROGRAM_ID
  );

  const provider = new anchor.AnchorProvider(
    new web3.Connection('http://127.0.0.1:8899'),
    new anchor.Wallet(strategist),
    {}
  );
  const program = new anchor.Program(idl, provider);

  // Initialize Vault (max_position: 2000 bps = 20%, daily_loss_limit: 500 bps = 5%)
  const initVaultIx = await program.methods.initializeVault(vaultId, 2000, 500)
    .accounts({
      vault: vaultPda,
      strategy: strategyPda,
      quoteMint: quoteMint.publicKey,
      approvedTargetMint: approvedTargetMint.publicKey,
      quoteVault: quoteVaultPda,
      targetVault: targetVaultPda,
      strategist: strategist.publicKey,
      systemProgram: web3.SystemProgram.programId,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
      rent: web3.SYSVAR_RENT_PUBKEY,
    }).instruction();
  assertSuccess(sendTx(svm, new web3.Transaction().add(initVaultIx), [strategist]), 'Initialize Vault');

  // Create the public PendingOrder slot (the only strategy-derived data the L1 firewall reads)
  const initOrderIx = await program.methods.initPendingOrder()
    .accounts({
      vault: vaultPda,
      pendingOrder: pendingOrderPda,
      strategist: strategist.publicKey,
      systemProgram: web3.SystemProgram.programId,
    }).instruction();
  assertSuccess(sendTx(svm, new web3.Transaction().add(initOrderIx), [strategist]), 'Initialize PendingOrder');

  // Initialize Approved Demo Swap Pool
  const initPoolIx = await program.methods.initializeDemoPool(30)
    .accounts({
      demoPool: demoPoolPda,
      quoteMint: quoteMint.publicKey,
      baseMint: approvedTargetMint.publicKey,
      poolQuoteVault: poolQuoteVaultPda,
      poolBaseVault: poolBaseVaultPda,
      payer: strategist.publicKey,
      systemProgram: web3.SystemProgram.programId,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
      rent: web3.SYSVAR_RENT_PUBKEY,
    }).instruction();
  assertSuccess(sendTx(svm, new web3.Transaction().add(initPoolIx), [strategist]), 'Initialize Approved Pool');

  // Initialize Unapproved Swap Pool
  const initUnapprovedPoolIx = await program.methods.initializeDemoPool(30)
    .accounts({
      demoPool: unapprovedPoolPda,
      quoteMint: quoteMint.publicKey,
      baseMint: unapprovedMint.publicKey,
      poolQuoteVault: unapprovedPoolQuoteVaultPda,
      poolBaseVault: unapprovedPoolBaseVaultPda,
      payer: strategist.publicKey,
      systemProgram: web3.SystemProgram.programId,
      tokenProgram: spl.TOKEN_PROGRAM_ID,
      rent: web3.SYSVAR_RENT_PUBKEY,
    }).instruction();
  assertSuccess(sendTx(svm, new web3.Transaction().add(initUnapprovedPoolIx), [strategist]), 'Initialize Unapproved Pool');

  // Fund pools with initial liquidity (100,000,000 each)
  const fundTx = new web3.Transaction();
  fundTx.add(
    spl.createMintToInstruction(quoteMint.publicKey, poolQuoteVaultPda, strategist.publicKey, 100_000_000),
    spl.createMintToInstruction(approvedTargetMint.publicKey, poolBaseVaultPda, strategist.publicKey, 100_000_000),
    spl.createMintToInstruction(quoteMint.publicKey, unapprovedPoolQuoteVaultPda, strategist.publicKey, 100_000_000),
    spl.createMintToInstruction(unapprovedMint.publicKey, unapprovedPoolBaseVaultPda, strategist.publicKey, 100_000_000)
  );
  assertSuccess(sendTx(svm, fundTx, [strategist]), 'Fund Pools Liquidity');

  return {
    svm,
    program,
    strategist,
    depositor,
    attacker,
    quoteMint,
    approvedTargetMint,
    unapprovedMint,
    depositorQuoteAta,
    attackerQuoteAta,
    vaultPda,
    strategyPda,
    pendingOrderPda,
    quoteVaultPda,
    targetVaultPda,
    depositorPosPda,
    demoPoolPda,
    poolQuoteVaultPda,
    poolBaseVaultPda,
    unapprovedPoolPda,
    unapprovedPoolQuoteVaultPda,
    unapprovedPoolBaseVaultPda,
    vaultId,
  };
}

async function runTestSuite() {
  const results: string[] = [];
  const section = (title: string) => console.log(`TEST ${results.length + 1}: ${title}`);
  const pass = (msg: string) => { results.push(msg); console.log(`  ✓ ${msg}\n`); };
  const NOT_STRATEGIST = /ConstraintHasOne|0x7d1|2001/i;

  console.log('========================================================================');
  console.log('  BLIND VAULT: LITESVM ON-CHAIN EXPLOIT PROOF TEST SUITE');
  console.log('========================================================================\n');

  // 1 ----------------------------------------------------------------------
  section('Valid lifecycle (deposit -> private signal -> bounded BUY -> partial withdraw)...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 0xaa, 1_000_000), 'Private signal evaluation');
    const order = readOrder(ctx);
    assert.strictEqual(order.side, 1);
    assert.strictEqual(order.amount.toString(), '150000');
    assertSuccess(await trade(ctx), 'Execute bounded trade (order = 15% of NAV)');
    assert.strictEqual(readVault(ctx).tradeNonce.toString(), '1');
    assert.ok(tokenBal(ctx, ctx.targetVaultPda) > 0n, 'target tokens acquired');

    const before = tokenBal(ctx, ctx.depositorQuoteAta.publicKey);
    assertSuccess(await withdrawFor(ctx, 500_000), 'Withdraw 50% of shares');
    const got = tokenBal(ctx, ctx.depositorQuoteAta.publicKey) - before;
    assert.ok(got > 490_000n && got < 510_000n, `withdraw paid ~500k of dual-asset NAV (got ${got})`);
    pass('Deposit, enclave order, bounded buy and a dual-asset withdrawal all work end to end.');
  }

  // 2 ----------------------------------------------------------------------
  section('Attack 1: attacker tries to re-seal the strategy...');
  {
    const ctx = await setupTestContext();
    const ix = await ctx.program.methods.initAndSealStrategy(1, 99, 9000)
      .accounts({ strategy: ctx.strategyPda, vault: ctx.vaultPda, strategist: ctx.attacker.publicKey }).instruction();
    assertError(sendTx(ctx.svm, new web3.Transaction().add(ix), [ctx.attacker]), NOT_STRATEGIST, 'Unauthorized seal');
    pass('init_and_seal_strategy rejects non-strategists (ConstraintHasOne).');
  }

  // 3 ----------------------------------------------------------------------
  section("Attack 2: attacker passes a victim's position to withdraw...");
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    const res = await withdrawFor(ctx, 100_000, ctx.attacker, ctx.depositorPosPda, ctx.attackerQuoteAta.publicKey);
    assertError(res, /ConstraintSeeds|0x7d6|2006/i, 'Operator theft attempt');
    pass("A position PDA is derived from the signer, so another user's position cannot be drained (ConstraintSeeds).");
  }

  // 4 ----------------------------------------------------------------------
  section('Attack 3a: an order above the 20% NAV cap is rejected...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    // A misbehaving evaluator reports a NAV of 2,000,000 -> 15% order = 300,000 > 20% of the real NAV (200,000)
    assertSuccess(await evalSignal(ctx, 90, 4, 2_000_000), 'Inflated-NAV evaluation');
    assertError(await trade(ctx), /ExceedsMaxPositionCap|0x1771|6001/i, 'Oversized order');
    pass('Oversized order rejected with ExceedsMaxPositionCap.');
  }

  // 5 ----------------------------------------------------------------------
  section('Attack 3b: trade routed through a pool for a non-allowlisted mint...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 5, 1_000_000), 'Eval');
    const res = await trade(ctx, { demoPool: ctx.unapprovedPoolPda, poolQuoteVault: ctx.unapprovedPoolQuoteVaultPda, poolBaseVault: ctx.unapprovedPoolBaseVaultPda });
    assertError(res, /UnapprovedMint|0x1772|6002/i, 'Unapproved mint');
    pass('Non-allowlisted target mint rejected with UnapprovedMint.');
  }

  // 6 ----------------------------------------------------------------------
  section('Attack 4: halted vault blocks trades...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 6, 1_000_000), 'Eval');
    await haltVault(ctx);
    assert.strictEqual(readVault(ctx).isHalted, true);
    assertError(await trade(ctx), /VaultIsHalted|0x1770|6000/i, 'Trade while halted');
    pass('Strategist-triggered halt persists and trades revert with VaultIsHalted.');
  }

  // 7 ----------------------------------------------------------------------
  section('Escape hatch: depositor withdraws 100% while the vault is halted...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    await haltVault(ctx);
    const before = tokenBal(ctx, ctx.depositorQuoteAta.publicKey);
    assertSuccess(await withdrawFor(ctx, 1_000_000), 'Withdraw all while halted');
    const got = tokenBal(ctx, ctx.depositorQuoteAta.publicKey) - before;
    assert.ok(got >= 999_999n && got <= 1_000_000n, `full value returned (got ${got})`);
    pass('Withdrawals ignore the halt flag.');
  }

  // 8 ----------------------------------------------------------------------
  section('Replay: executing the same committed order twice reverts...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 8, 1_000_000), 'Eval');
    assertSuccess(await trade(ctx), 'First execution');
    assertError(await trade(ctx), /InvalidTradeNonce|0x1774|6004/i, 'Replay');
    pass('Replay rejected with InvalidTradeNonce.');
  }

  // 9 ----------------------------------------------------------------------
  section('P0.1: an outsider cannot call simulate_market_move; the strategist can...');
  {
    const ctx = await setupTestContext();
    const bad = await ctx.program.methods.simulateMarketMove(9000)
      .accounts({ vault: ctx.vaultPda, strategist: ctx.attacker.publicKey }).instruction();
    assertError(sendTx(ctx.svm, new web3.Transaction().add(bad), [ctx.attacker]), NOT_STRATEGIST, 'Outsider halt');
    assert.strictEqual(readVault(ctx).isHalted, false);
    await haltVault(ctx);
    assert.strictEqual(readVault(ctx).isHalted, true);
    pass('Outsider halt fails with ConstraintHasOne (2001); the strategist call succeeds.');
  }

  // 10 ---------------------------------------------------------------------
  section('P0.1: reset_breaker authorization, state reset and resumed trading...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);

    const notHalted = await resetBreakerIx(ctx, ctx.strategist);
    assertError(sendTx(ctx.svm, new web3.Transaction().add(notHalted), [ctx.strategist]), /VaultNotHalted|0x1779|6009/i, 'Reset on active vault');

    await haltVault(ctx);
    const outsider = await resetBreakerIx(ctx, ctx.attacker);
    assertError(sendTx(ctx.svm, new web3.Transaction().add(outsider), [ctx.attacker]), NOT_STRATEGIST, 'Outsider reset');

    const good = await resetBreakerIx(ctx, ctx.strategist);
    assertSuccess(sendTx(ctx.svm, new web3.Transaction().add(good), [ctx.strategist]), 'Strategist reset');
    const v = readVault(ctx);
    assert.strictEqual(v.isHalted, false);
    assert.strictEqual(v.windowHighWaterNav.toString(), navOf(ctx).toString());

    assertSuccess(await evalSignal(ctx, 85, 10, 1_000_000), 'Eval after reset');
    assertSuccess(await trade(ctx), 'Trade after reset');
    pass('reset_breaker: VaultNotHalted on an active vault, strategist-only, high-water mark = NAV, trading resumes.');
  }

  // 11 ---------------------------------------------------------------------
  section('Real drawdown breaker (pool price crashes after a trade -> next trade rejected)...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 11, 1_000_000), 'Eval #1');
    assertSuccess(await trade(ctx), 'Trade #1 sets the high-water mark');
    setTokenBalance(ctx, ctx.poolQuoteVaultPda, tokenBal(ctx, ctx.poolQuoteVaultPda) / 2n);
    assertSuccess(await evalSignal(ctx, 90, 12, 1_000_000), 'Eval #2');
    assertError(await trade(ctx), /DailyDrawdownHalted|0x1773|6003/i, 'Trade after >5% NAV drawdown');
    pass('A >5% NAV drawdown rejects the trade with DailyDrawdownHalted.');
  }

  // 12 ---------------------------------------------------------------------
  section('P1.5: a HOLD decision cannot execute...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 20, 1_000_000), 'Eval buy');
    assertSuccess(await evalSignal(ctx, 50, 21, 1_000_000), 'Eval hold overwrites the order');
    assert.strictEqual(readOrder(ctx).side, 0);
    assertError(await trade(ctx), /NoPendingOrder|0x177a|6010/i, 'Trade after hold');
    pass('HOLD reverts with NoPendingOrder.');
  }

  // 13 ---------------------------------------------------------------------
  section('P1.5: a SELL decision swaps target tokens back to quote...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 30, 1_000_000), 'Eval buy');
    assertSuccess(await trade(ctx), 'Buy');
    const quoteBefore = tokenBal(ctx, ctx.quoteVaultPda);
    const targetBefore = tokenBal(ctx, ctx.targetVaultPda);
    assertSuccess(await evalSignal(ctx, 10, 31, 1_000_000), 'Eval sell (score 10 <= 30)');
    assert.strictEqual(readOrder(ctx).side, 2);
    assertSuccess(await trade(ctx), 'Sell');
    assert.ok(tokenBal(ctx, ctx.quoteVaultPda) > quoteBefore, 'quote balance increased');
    assert.ok(tokenBal(ctx, ctx.targetVaultPda) < targetBefore, 'target balance decreased');
    assert.strictEqual(readVault(ctx).tradeNonce.toString(), '2');
    pass('Sell leg executes (target -> quote) from the committed order.');
  }

  // 14 ---------------------------------------------------------------------
  section('Order account must be owned by this program or the delegation program...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 40, 1_000_000), 'Eval');
    patchAccount(ctx.svm, ctx.pendingOrderPda, () => {}, web3.SystemProgram.programId.toBase58());
    assertError(await trade(ctx), /InvalidOrderAccount|0x177c|6012/i, 'Foreign-owned order');
    patchAccount(ctx.svm, ctx.pendingOrderPda, () => {}, DELEGATION_PROGRAM_ID);
    assertSuccess(await trade(ctx), 'Trade from a delegation-owned (enclave-committed) order');
    pass('Committed (delegation-owned) orders are accepted; any other owner is rejected.');
  }

  // 15 ---------------------------------------------------------------------
  section('Only the strategist can evaluate signals or publish orders...');
  {
    const ctx = await setupTestContext();
    const publishIx = await ctx.program.methods.publishOrder()
      .accounts({ vault: ctx.vaultPda, pendingOrder: ctx.pendingOrderPda, strategist: ctx.attacker.publicKey }).instruction();
    assertError(sendTx(ctx.svm, new web3.Transaction().add(publishIx), [ctx.attacker]), NOT_STRATEGIST, 'Attacker publish_order');
    const evalIx = await ctx.program.methods.evaluateSignalPrivate(99, Array(32).fill(9), new anchor.BN(1_000_000))
      .accounts({ strategy: ctx.strategyPda, pendingOrder: ctx.pendingOrderPda, vault: ctx.vaultPda, strategist: ctx.attacker.publicKey }).instruction();
    assertError(sendTx(ctx.svm, new web3.Transaction().add(evalIx), [ctx.attacker]), NOT_STRATEGIST, 'Attacker evaluate_signal_private');
    pass('evaluate_signal_private and publish_order reject non-strategists.');
  }

  // 16 ---------------------------------------------------------------------
  section('A skipped order no longer deadlocks the vault...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 50, 1_000_000), 'Eval #1');
    assertSuccess(await evalSignal(ctx, 88, 51, 1_000_000), 'Eval #2 (order #1 was never executed)');
    assertSuccess(await trade(ctx), 'Trade using the latest order');
    assertError(await trade(ctx), /InvalidTradeNonce|0x1774|6004/i, 'Replay of the consumed order');
    pass('Latest order executes once; replay is rejected.');
  }

  // 17 ---------------------------------------------------------------------
  section('P1.4: donation / first-depositor attack is not profitable...');
  {
    const ctx = await setupTestContext();
    // attacker gets funds and a position PDA
    const fund = new web3.Transaction().add(spl.createMintToInstruction(ctx.quoteMint.publicKey, ctx.attackerQuoteAta.publicKey, ctx.strategist.publicKey, 20_000_000));
    assertSuccess(sendTx(ctx.svm, fund, [ctx.strategist]), 'Fund attacker');
    const [attackerPos] = web3.PublicKey.findProgramAddressSync([Buffer.from('depositor'), ctx.vaultPda.toBuffer(), ctx.attacker.publicKey.toBuffer()], PROGRAM_ID);

    await depositFor(ctx, 1, ctx.attacker, attackerPos, ctx.attackerQuoteAta.publicKey);
    const donate = new web3.Transaction().add(spl.createTransferInstruction(ctx.attackerQuoteAta.publicKey, ctx.quoteVaultPda, ctx.attacker.publicKey, 10_000_000));
    assertSuccess(sendTx(ctx.svm, donate, [ctx.attacker]), 'Donation straight into the quote vault');

    await depositFor(ctx, 20_000_000);
    const victim: any = ctx.program.coder.accounts.decode('depositorPosition', Buffer.from((ctx.svm.getAccount(ctx.depositorPosPda.toBase58() as any) as any).data));
    assert.ok(BigInt(victim.shares.toString()) >= 1_000_000n, `victim not rounded down to ~1 share (got ${victim.shares})`);

    const victimBefore = tokenBal(ctx, ctx.depositorQuoteAta.publicKey);
    assertSuccess(await withdrawFor(ctx, BigInt(victim.shares.toString())), 'Victim withdraws everything');
    const victimGot = tokenBal(ctx, ctx.depositorQuoteAta.publicKey) - victimBefore;
    assert.ok(victimGot >= 19_900_000n, `victim recovers ~their deposit (got ${victimGot})`);

    const attackerBefore = tokenBal(ctx, ctx.attackerQuoteAta.publicKey);
    assertSuccess(await withdrawFor(ctx, 1, ctx.attacker, attackerPos, ctx.attackerQuoteAta.publicKey), 'Attacker withdraws');
    const attackerGot = tokenBal(ctx, ctx.attackerQuoteAta.publicKey) - attackerBefore;
    assert.ok(attackerGot < 1_000n, `attacker cannot recover the 10,000,000 donation (got ${attackerGot})`);
    pass(`Victim kept ${victimGot}/20,000,000; attacker recovered only ${attackerGot} of a 10,000,000 donation.`);
  }

  // 18 ---------------------------------------------------------------------
  section('P1.7: the pool fee is applied to swaps...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 60, 1_000_000), 'Eval');
    const pq = tokenBal(ctx, ctx.poolQuoteVaultPda);
    const pb = tokenBal(ctx, ctx.poolBaseVaultPda);
    assertSuccess(await trade(ctx), 'Buy');
    const afterFee = (150_000n * 9_970n) / 10_000n;
    const expected = (afterFee * pb) / (pq + afterFee);
    assert.strictEqual(tokenBal(ctx, ctx.targetVaultPda).toString(), expected.toString());
    pass(`30 bps fee applied: received ${expected} target tokens for 150,000 quote.`);
  }

  // 19 ---------------------------------------------------------------------
  section('P1.7: zero amounts use InvalidAmount...');
  {
    const ctx = await setupTestContext();
    const dep = await depositIx(ctx, 0);
    assertError(sendTx(ctx.svm, new web3.Transaction().add(dep), [ctx.depositor]), /InvalidAmount|0x177b|6011/i, 'Zero deposit');
    await depositFor(ctx, 1_000_000);
    assertError(await withdrawFor(ctx, 0), /InvalidAmount|0x177b|6011/i, 'Zero withdraw');
    pass('Zero deposit and zero withdraw revert with InvalidAmount.');
  }

  // 20 ---------------------------------------------------------------------
  section('P1.6: if the pool cannot take the swap, only the quote share is paid and fewer shares are burned...');
  {
    const ctx = await setupTestContext();
    await depositFor(ctx, 1_000_000);
    assertSuccess(await evalSignal(ctx, 85, 70, 1_000_000), 'Eval');
    assertSuccess(await trade(ctx), 'Buy');
    // Make the pool unable to pay anything for target tokens: fee_bps = 10_000 (u16 at offset 8 + 4*32 = 136)
    patchAccount(ctx.svm, ctx.demoPoolPda, (d) => Buffer.from(d.buffer, d.byteOffset + 136, 2).writeUInt16LE(10_000));
    const quoteBal = tokenBal(ctx, ctx.quoteVaultPda);
    const before = tokenBal(ctx, ctx.depositorQuoteAta.publicKey);
    assertSuccess(await withdrawFor(ctx, 1_000_000), 'Withdraw all shares');
    const got = tokenBal(ctx, ctx.depositorQuoteAta.publicKey) - before;
    assert.ok(got > 0n && got <= quoteBal, `paid only from the quote vault (got ${got})`);
    const pos: any = ctx.program.coder.accounts.decode('depositorPosition', Buffer.from((ctx.svm.getAccount(ctx.depositorPosPda.toBase58() as any) as any).data));
    assert.ok(BigInt(pos.shares.toString()) > 0n, 'shares backing the unredeemed target tokens remain');
    pass('Withdrawal did not revert; the target-token share stays in the vault and its shares remain redeemable.');
  }

  // 21 ---------------------------------------------------------------------
  section('P1.7: deposits stay open while the vault is halted (withdrawals too)...');
  {
    const ctx = await setupTestContext();
    await haltVault(ctx);
    await depositFor(ctx, 1_000_000);
    assertSuccess(await withdrawFor(ctx, 500_000), 'Withdraw while halted');
    pass('A halt stops trading, not onboarding or exits.');
  }

  console.log('========================================================================');
  console.log(`  ALL ${results.length} LITESVM TESTS PASSED CLEANLY`);
  console.log('========================================================================');
}

runTestSuite().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:\n', err);
  process.exit(1);
});
