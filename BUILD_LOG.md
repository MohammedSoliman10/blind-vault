# Blind Vault - Build Log

## Pre-Hackathon Scaffolding (Nov 20–23, 2026)

> Errata (added during the hackathon review): several lines below overstated what the code did at the time. They are corrected inline as *Correction:* notes; the original wording is kept so the history stays honest.

- Initialized repository architecture, constitution, and task specifications.
- Verified toolchain compatibility: Anchor 1.1.2, Solana CLI 3.1.10, Node 24.
- Established Anchor workspace and Next.js 15 scaffolding.
- Implemented Anchor 1.0 core program (`programs/blind_vault`) with 4 PDAs and 10 instructions. *Correction: the original log said 8; the program had 10 instructions at the pre-hackathon snapshot.*
- Verified 8/8 LiteSVM on-chain exploit proof tests (`tests/blind_vault.spec.ts`).
- Deployed `blind_vault` to Solana Devnet:
  - Program ID: [`6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N`](https://explorer.solana.com/address/6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N?cluster=devnet)
  - Deploy Tx: [`5Mhb61xyMrXtccnDTKy7VVbFq3UPTTRgyGYAf1AVEAqNuDqfKL8NBNbM1njqfhSHEqqgLW25emCNET17jRHF1cYy`](https://explorer.solana.com/tx/5Mhb61xyMrXtccnDTKy7VVbFq3UPTTRgyGYAf1AVEAqNuDqfKL8NBNbM1njqfhSHEqqgLW25emCNET17jRHF1cYy?cluster=devnet)
- Verified live Intel TDX PER attestation and ACL gating on MagicBlock TEE (`https://devnet-tee.magicblock.app`, Validator `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo`):
  - Hardware quote attestation verified (`verifyTeeRpcIntegrity`).
  - Account read access strictly gated via enclave hardware ACL (authorized with JWT authToken, denied/withheld without token or with outsider token).
- Generated typed `@solana/kit` TypeScript client in `lib/solana/generated/index.ts` via Codama (`scripts/generate-client.ts`).

## Pre-Hackathon Web App (Nov 24–26, 2026)

*Correction: this section was previously titled "Official Weekend Commits". The work below happened before the hackathon (27–29 November) and is pre-hackathon work.*

### 1. Real Devnet On-Chain Transactions & Live Relayer Architecture
- Replaced mock client simulations in `lib/solana/arena-actions.ts` with authentic Solana transactions using `@coral-xyz/anchor` and `@solana/web3.js`.
- Implemented real transaction generation and gasless relayer execution for:
  - **Deposit:** Creates user ATA, transfers demo-USDC into `quote_vault` PDA, and credits shares. *Correction: shares are tracked in `DepositorPosition` accounts, not as SPL share tokens.*
  - **Withdraw:** Redeems vault shares and returns proportional USDC. *Correction: at this snapshot it paid from the quote vault only; the dual-asset withdrawal arrived in the hackathon review (below).*
  - **Bounded AI Trade (`execute_bounded_trade`):** Operator executes trades constrained by L1 risk parameters (position cap, allowlist, breaker, replay nonce). *Correction: there is no slippage limit in the program.*
  - **Emergency Exit (`withdraw`):** Burns the depositor's shares immediately, bypassing operator approval. *Correction: the position account is not closed.*
- Built sponsored demo faucet and transaction pipeline (`/api/sponsor-tx`, `lib/server/solana.ts`) ensuring seamless guest onboarding with zero wallet-funder barriers.

### 2. Live On-Chain Hydration & Real-Time Portfolio State
- Removed hardcoded PnL/balance bumps in `app/page.tsx` and `components/OverviewView.tsx`. *Correction: an invented NAV history and several fallback values (for example a default 1,000 NAV when an RPC read failed) remained until the hackathon review.*
- Integrated real-time on-chain hydration for `VaultState`, `DepositorPosition`, `quoteVault`, and `targetVault` directly from Solana Devnet RPC.
- Implemented dynamic Net Asset Value (NAV) calculation and interactive USDC vs. Target Token allocation gauge reflecting real on-chain token distributions.

### 3. Attack Lab: Live L1 Simulation Autopsy Engine
- Upgraded the interactive Attack Lab (`components/AttackLabView.tsx`) to compile actual malicious Anchor instruction payloads and simulate them on Solana Devnet:
  - **Operator Theft Probe:** Simulates an unapproved vault drain, verifying rejection of a position that does not belong to the signer. *Correction: the rejection is an Anchor seeds constraint, not hardware, and the code shown is whatever the program returns.*
  - **Oversized Swap Probe:** Simulates trade sizes exceeding the on-chain max allocation cap, *Correction: from a non-strategist key the probe is rejected at the strategist check before size is evaluated; the cap itself is proven by the LiteSVM tests.*
  - **Circuit Breaker Probe:** Simulates sudden drawdowns, simulating the halt switch. *Correction: this is a simulation; it does not halt the shared vault and does not exercise the NAV-based `DailyDrawdownHalted` path (that is LiteSVM test 11).*
  - **Prompt-Injected Rogue AI Probe:** Simulates a compromised off-chain LLM attempting a 95% position flip into an unapproved mint, *Correction: from a non-strategist key the rejection happens at the strategist check.*
- Renders Solana validator simulation logs, compute units consumed, and exact Anchor error codes in real time.

### 4. Hardware-Enforced TEE Attestation & Status Verification
- Replaced mock TEE probes with live hardware queries targeting the delegated permissioned account (`AAQunvudNxbpcLUz2rbTuV3Z6Ga7PQbni3Q7n6xW275A`) and `SealedStrategy` PDA (`3JcaKPWwKaRbVYAY178bk42qfqrkKSY2aWu6Y9gwmwG2`) on MagicBlock TEE (`https://devnet-tee.magicblock.app`).
- Built `/api/tee-status` endpoint running live Intel TDX quote verification and ACL hardware gating (an unauthenticated read is denied, hidden or readable; *correction: unreachable is now reported separately instead of counting as a denial*).
- Integrated live enclave status badge and hardware telemetry in `components/OverviewView.tsx`.

### 5. Cryptographic Signal Verification & Audit Telemetry
- Implemented on-chain SHA-256 signal hash verification in `components/AiTradeView.tsx` and `components/ProofLedgerView.tsx`, matching incoming market signal hashes against the on-chain record (at this snapshot `SealedStrategy.lastSignalHash`; now the committed `PendingOrder.signal_hash`).
- Wired market shock simulations (`handleSimulateShock`) to `dispatchMarketShock`, executing `simulate_market_move` and streaming live audit events to the Proof Ledger.
- Enhanced Proof Ledger forensics to deep-link every transaction directly to Solana Explorer Devnet (`/tx/<signature>?cluster=devnet`).
- Verified Firecrawl-powered web scraping and dual LLM scoring (`gemini-flash-lite-latest` + `qwen/qwen3.8-27b` fallback via Groq) in `app/api/signal/route.ts`.
- Pruned obsolete mock components (`XRayPanel`, `NewsTrigger`, `ProofTape`, `AttackGauntlet`, `Aurora`, `BorderBeam`, `SolanaBreakpointNode`).

## Hackathon review: security and honesty fixes (Nov 27–28, 2026)

Written with an AI coding assistant (Claude) from a reviewer's written brief; the author directed and checked the work. Full per-item status, tests and the Devnet steps are in [FIXES.md](FIXES.md).

- Program: strategist-only `simulate_market_move`; `reset_breaker`; `PendingOrder` slot (`init_pending_order`, `delegate_pending_order`, `publish_order`); real `undelegate_strategy` with the `#[ephemeral]` callback; sell leg; orders bound to the committed side and size; one `compute_nav`; virtual shares; dual-asset withdrawal; pool fee; `InvalidAmount`. 21 LiteSVM tests.
- Relayer: instruction-level co-sign policy, trusted-IP and durable limits, one faucet grant per pubkey with budgets, fail-closed money paths, no mock success outside tests. 28 API tests.
- Ledger and UI: server-written verified rows, authenticated client rows, removal of fabricated rows, logs, chart history and headlines, honest trade and probe results, derived demo addresses.
- Docs and CI: README, BUILD_LOG and spec corrections; `.github/workflows/ci.yml`.
