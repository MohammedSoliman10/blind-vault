<div align="center">

<img src="PROJECT-IMAGE.jpeg" alt="Blind Vault" width="100%" />

<img src="images/blind-vault-logo.svg" alt="Blind Vault logo" width="200" />

# Blind Vault

**A hedge fund you can verify, not see.**

Strategy parameters sealed in a MagicBlock Intel TDX enclave. Custody and risk limits enforced by an Anchor program on Solana.

[Live demo](https://blind-vault-main.vercel.app) · [Demo video](https://youtu.be/4O4moV8jt0o) · [Program on Explorer](https://explorer.solana.com/address/6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N?cluster=devnet) · [Releases](https://github.com/MohammedSoliman10/blind-vault/releases)

[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Network](https://img.shields.io/badge/network-Solana%20Devnet-9945FF)](https://explorer.solana.com/address/6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N?cluster=devnet)
[![Release](https://img.shields.io/github/v/release/MohammedSoliman10/blind-vault?color=blue&label=release)](https://github.com/MohammedSoliman10/blind-vault/releases)
[![LiteSVM tests](https://img.shields.io/badge/LiteSVM%20tests-21%2F21-brightgreen)](tests/blind_vault.spec.ts)
[![API tests](https://img.shields.io/badge/API%20tests-28%2F28-brightgreen)](tests/api.spec.ts)
[![Demo video](https://img.shields.io/badge/demo-video-red?logo=youtube)](https://youtu.be/4O4moV8jt0o)

</div>

---

## Demo

[![Watch the 2-minute Blind Vault demo](https://img.youtube.com/vi/4O4moV8jt0o/hqdefault.jpg)](https://youtu.be/4O4moV8jt0o)

**▶ [Watch the 2-minute demo on YouTube](https://youtu.be/4O4moV8jt0o)**

---

## Contents

- [Demo](#demo)
1. [What it is](#1-what-it-is)
2. [Try it in two minutes](#2-try-it-in-two-minutes)
3. [Links and addresses](#3-links-and-addresses)
4. [Architecture](#4-architecture)
5. [The on-chain risk firewall](#5-the-on-chain-risk-firewall)
6. [The confidential strategy (MagicBlock PER)](#6-the-confidential-strategy-magicblock-per)
7. [AI signal pipeline](#7-ai-signal-pipeline)
8. [Gasless onboarding and the relayer](#8-gasless-onboarding-and-the-relayer)
9. [Realtime Proof Ledger](#9-realtime-proof-ledger)
10. [What is live and what is simulated](#10-what-is-live-and-what-is-simulated)
11. [Run it locally](#11-run-it-locally)
12. [Tests and verification](#12-tests-and-verification)
13. [Before vs. during the hackathon](#13-before-vs-during-the-hackathon)
14. [Honest notes and known limitations](#14-honest-notes-and-known-limitations)
15. [Path to mainnet](#15-path-to-mainnet)
16. [Tech stack, packages, releases and credits](#16-tech-stack-packages-releases-and-credits)

---

## 1. What it is

Blind Vault is a non-custodial, share-based trading vault on Solana where the manager's strategy stays private but the manager can never exceed public limits.

**The dilemma it targets**

- **Public on-chain AI funds leak alpha.** Strategy parameters and signals that live in public accounts can be copied or front-run.
- **Private off-chain funds require blind trust.** If the strategy is hidden, depositors have no guarantee the manager will stay inside any limit.

**The approach: separate alpha from custody.**

| Layer | Holds | Enforced by |
| :--- | :--- | :--- |
| Intel TDX enclave (MagicBlock Private Ephemeral Rollup) | The `SealedStrategy` account (trigger scores, target allocation, last signal hash) and the decision that turns a signal into an order | Hardware attestation and the MagicBlock permission program (ACL) |
| Solana L1 (Anchor program) | Depositor funds, share accounting, risk limits, and the small public `PendingOrder` record the enclave commits | Program constraints: any trade that breaks a rule reverts |

Whatever the strategy decides, the program rejects a trade that is too large, targets an unapproved token, replays an old order, or arrives after the breaker has tripped. Depositors can always withdraw.

---

## 2. Try it in two minutes

Open the [live demo](https://blind-vault-main.vercel.app). No wallet is needed: a guest keypair is created in your browser and funded with Demo USDC by the relayer.

1. **Overview.** Switch the terminal block between CLI, Anchor and Explorer and run the command to inspect the deployed program yourself. Click **Verify hardware boundary** to query the MagicBlock TEE and see access refused without credentials.
2. **Deposit.** Deposit Demo USDC in the Vault Position panel. This sends a real Devnet transaction; the Proof Ledger links it on Solana Explorer.
3. **Attack Lab.** Run the probes (operator theft, oversized swap, flash crash, prompt-injected rogue AI). Each one is run against the deployed program through Devnet `simulateTransaction` and shows the returned validator logs. Use the two sliders to find the 20% cap and the -5% breaker yourself.
4. **AI Trade.** Pick a news feed (or paste any article URL). The pipeline scrapes it with Firecrawl, scores it with Gemini or Groq, hashes the signal, and asks the relayer to evaluate and trade within the cap.
5. **Proof Ledger.** Every action streams in realtime via Supabase to every open browser. Expand a row for the forensic record.
6. **Audit strip.** The four-step checklist under the page header tracks which invariants you have exercised.

---

## 3. Links and addresses

| Item | Value |
| :--- | :--- |
| Live demo | https://blind-vault-main.vercel.app |
| Source | https://github.com/MohammedSoliman10/blind-vault |
| Program ID (Devnet) | [`6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N`](https://explorer.solana.com/address/6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N?cluster=devnet) |
| Program deployment tx | [`5Mhb61xy…HF1cYy`](https://explorer.solana.com/tx/5Mhb61xyMrXtccnDTKy7VVbFq3UPTTRgyGYAf1AVEAqNuDqfKL8NBNbM1njqfhSHEqqgLW25emCNET17jRHF1cYy?cluster=devnet) |
| Demo vault PDA | [`811BEdAqhr2aUWo59nZ4JpY84AMrWkrnVgnesBjhDVKp`](https://explorer.solana.com/address/811BEdAqhr2aUWo59nZ4JpY84AMrWkrnVgnesBjhDVKp?cluster=devnet) |
| SealedStrategy PDA (seeds `["strategy", vault]`, delegated to the PER) | [`3JcaKPWwKaRbVYAY178bk42qfqrkKSY2aWu6Y9gwmwG2`](https://explorer.solana.com/address/3JcaKPWwKaRbVYAY178bk42qfqrkKSY2aWu6Y9gwmwG2?cluster=devnet) |
| ACL demonstration account (permissioned on the PER, see [section 6](#6-the-confidential-strategy-magicblock-per)) | [`AAQunvudNxbpcLUz2rbTuV3Z6Ga7PQbni3Q7n6xW275A`](https://explorer.solana.com/address/AAQunvudNxbpcLUz2rbTuV3Z6Ga7PQbni3Q7n6xW275A?cluster=devnet) |
| PendingOrder PDA (seeds `["order", vault]`; public order slot, delegated, committed from the enclave) | Derived in `lib/solana/demo-addresses.ts`. Created and delegated by `npm run bootstrap:devnet` (see [FIXES.md](FIXES.md)) |
| Quote vault (Demo USDC) | `4YnudEYRaXD3bquPBe1fYLPPBbwgxXuckNucTZtReRnE` |
| Target vault | `2b1ptxtiVBVF6PqJMV6rA7mEo7V5ym7tRotFUPWiKsUL` |
| DemoSwapPool | `47ttsGtGvCqcxKydZWPkzNmfwW6xe8UbuyDMiiQkFwBF` |
| Demo USDC mint | `7vhu7vaAnwXpF1pt2e6o157zaL6jEvsoRN3gqQz6s5i4` |
| Demo target mint (allowlisted) | `hTxJzGpNB9J7KD9s11btBz45bN1Esk6b7NerSfwPDNf` |
| Relayer / operator (strategist and fee payer) | `3a23o9KvE5aiJ9rC5F1BpuzAjrSjL2627QgtKBYzwbrK` |
| MagicBlock TEE validator | `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo` |
| MagicBlock TEE RPC | `https://devnet-tee.magicblock.app` |

Inspect the program yourself:

```bash
solana program show 6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N --url devnet
anchor idl fetch 6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N --provider.cluster devnet
```

---

## 4. Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser: Next.js 15 dashboard"]
        UI["Overview, Attack Lab, AI Trade, Proof Ledger"]
        Guest["Guest keypair or wallet adapter"]
    end

    subgraph Server["Vercel serverless routes"]
        Signal["/api/signal: Firecrawl, Gemini or Groq, SHA-256 hash"]
        Sponsor["/api/sponsor-tx: fee payer under a strict co-sign policy, faucet, operator actions"]
        Tee["/api/tee-status: quote verification and ACL probe"]
        Events["/api/arena-events: guest-token authenticated, client-reported only"]
    end

    subgraph L1["Solana Devnet"]
        Program["blind_vault program: 14 instructions + undelegation callback"]
        State["VaultState, quote and target vaults, DemoSwapPool"]
        Positions["DepositorPosition PDAs"]
    end

    subgraph PER["MagicBlock Intel TDX PER"]
        Strategy["SealedStrategy + PendingOrder PDAs (delegated)"]
        ACL["Permission program ACL and hardware quote"]
    end

    DB[("Supabase: arena_events, scraped_signals, realtime")]

    UI --> Signal
    UI --> Sponsor
    UI --> Tee
    UI --> Events
    Guest --> Sponsor
    Sponsor --> Program
    Sponsor -->|"evaluate_signal_private + publish_order"| Strategy
    Program --> State
    Program --> Positions
    Signal --> DB
    Events --> DB
    DB -->|"realtime"| UI
    Tee --> ACL
```

**An AI trade, step by step**

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as /api/signal
    participant F as Firecrawl
    participant M as Gemini / Groq
    participant R as /api/sponsor-tx
    participant T as MagicBlock TEE RPC
    participant P as blind_vault program

    B->>S: POST article URL
    S->>F: scrape to markdown
    S->>M: score the catalyst 0-100
    S-->>B: score, summary, signalHash
    B->>R: EXECUTE_BOUNDED_TRADE (score, hash)
    R->>T: auth token, then evaluate_signal_private + publish_order
    T-->>P: PendingOrder committed to L1 (side, size, nonce, hash)
    R->>P: execute_bounded_trade (reads the committed order)
    P-->>R: executed, or rejected by a guard (parsed error)
    R-->>B: evaluation signature (TEE only) and trade signature (L1) shown separately
```

**Program accounts**

| Account | Seeds | Purpose |
| :--- | :--- | :--- |
| `VaultState` | `["vault", vault_id]` | Strategist, mints, vault token accounts, total shares, cap and breaker settings, 24h window, halt flag, trade nonce |
| `DepositorPosition` | per vault and owner | Share balance of one depositor |
| `SealedStrategy` | `["strategy", vault]` | Trigger scores, target allocation, last signal hash. Delegated to the PER and never committed, so its thresholds stay in the enclave |
| `PendingOrder` | `["order", vault]` | Public order slot: nonce, side (hold / buy / sell), notional size, signal hash. Written in the PER, committed to L1 by `publish_order`, read by `execute_bounded_trade` |
| `DemoSwapPool` | `["demo_pool", quote_mint, base_mint]` | Constant-product pool the vault trades against on Devnet |

Plus the token accounts: `quote_vault`, `target_vault` and the pool's two vaults. Shares are tracked in `DepositorPosition` accounts, not as an SPL token.

**The instructions**

| # | Instruction | Where it runs | What it does |
| :-- | :--- | :--- | :--- |
| 1 | `initialize_vault` | L1 | Creates the vault, token vaults and the strategy account. Defaults: 20% cap, 5% daily loss limit |
| 2 | `delegate_strategy` | L1 | Delegates the `SealedStrategy` PDA to the MagicBlock TEE validator |
| 3 | `init_and_seal_strategy` | L1 (before delegation in `gate:tee`) | Sets trigger scores and target allocation, marks the strategy private. Strategist only |
| 4 | `evaluate_signal_private` | PER | Takes score and signal hash, applies the private thresholds and writes the resulting order (hold, buy or sell, with a notional size and a nonce) to the `PendingOrder` slot. Strategist only |
| 5 | `deposit` | L1 | Transfers Demo USDC in and mints shares at the dual-asset NAV with virtual shares/assets (donation-attack resistant). Open while halted |
| 6 | `execute_bounded_trade` | L1 | Reads the committed order (side and size come from it, not from the caller), runs the guards, then swaps through the demo pool: buy (quote to target) or sell (target to quote), with the pool fee applied |
| 7 | `withdraw` | L1 | Burns shares and pays the dual-asset NAV: the quote share directly, the target share swapped to quote through the pool. If the pool cannot take the swap, only the quote share is paid and only the matching shares are burned. No halt check |
| 8 | `undelegate_strategy` | PER to L1 | Commits and undelegates the strategy account (needs the `#[ephemeral]` callback, now present) |
| 9 | `initialize_demo_pool` | L1 | Creates the Devnet constant-product pool |
| 10 | `simulate_market_move` | L1 | Devnet helper that sets the halt flag. **Strategist only** (it previously accepted any signer) |
| 11 | `reset_breaker` | L1 | Governed unhalt: strategist only, requires the vault to be halted, restarts the rolling window at the current NAV |
| 12 | `init_pending_order` | L1 | Creates the public order slot |
| 13 | `delegate_pending_order` | L1 | Delegates the order slot to the same TEE validator |
| 14 | `publish_order` | PER | Commits only the `PendingOrder` to L1 (the `SealedStrategy` is never committed) |

`process_undelegation` is the callback added by the `#[ephemeral]` attribute so the delegation program can hand accounts back.

---

## 5. The on-chain risk firewall

Every rule below is enforced inside the program, so it holds no matter what the off-chain AI or the operator does. Each one has an exploit test in `tests/blind_vault.spec.ts`.

| Guard | How it works | Error (code) | LiteSVM test |
| :--- | :--- | :--- | :--- |
| Single-trade cap | The committed order's notional must be `<= NAV x max_position_bps / 10,000` (20% by default). NAV is the quote vault plus the target holdings valued at the pool price (`compute_nav`, also used by deposit, withdraw and the breaker) | `ExceedsMaxPositionCap` (6001) | 4 |
| Token allowlist | The pool's base mint must equal the vault's `approved_target_mint` | `UnapprovedMint` (6002) | 5 |
| Drawdown breaker | If NAV is at least 5% below its rolling 24h high-water mark, the trade is rejected | `DailyDrawdownHalted` (6003) | 11 |
| Halt flag | Once `is_halted` is set, every trade is rejected. Only the strategist can set it (`simulate_market_move`) or clear it (`reset_breaker`) | `VaultIsHalted` (6000), `VaultNotHalted` (6009) | 6, 9, 10 |
| Replay protection | The order nonce must be strictly newer than the last executed order | `InvalidTradeNonce` (6004) | 8, 16 |
| Order side | A hold decision cannot execute; a buy swaps quote to target, a sell swaps target to quote | `NoPendingOrder` (6010) | 12, 13 |
| Order source | The order account must be the vault's PDA and owned by this program or the delegation program (the enclave-committed state) | `InvalidOrderAccount` (6012) | 14 |
| Depositor ownership | The position PDA is derived from the signer, so one user cannot pass another's position | Anchor `ConstraintSeeds` (2006) | 3 |
| Operator-only actions | Strategy, order, halt and reset operations require the strategist (`has_one = strategist`) | Anchor `ConstraintHasOne` (2001) | 2, 9, 10, 15 |
| Always-open exit | `withdraw` does not check the halt flag, so depositors can leave during a halt | `InsufficientShares` (6006) if over-asking | 7, 21 |
| Share pricing | Virtual shares and assets stop a first-depositor donation from inflating the price | none | 17 |
| Amounts | Zero deposits, withdrawals and orders are rejected | `InvalidAmount` (6011) | 19 |

Anchor custom error codes start at 6000, in the order listed in `programs/blind_vault/src/errors.rs`.

---

## 6. The confidential strategy (MagicBlock PER)

The `SealedStrategy` account is delegated to MagicBlock's Intel TDX Private Ephemeral Rollup (validator `MTEWG…xzo`). `evaluate_signal_private` runs against it inside the PER. Access control uses MagicBlock's permission program: only listed members with a valid enclave auth token can read a permissioned account.

**What the repo verifies against the live enclave** (`npm run gate:tee`, `scripts/gate-tee-connectivity.ts`):

1. Hardware quote verification with `verifyTeeRpcIntegrity` against `devnet-tee.magicblock.app`.
2. JWT auth tokens issued to a strategist and to an outsider.
3. A vault is initialized, its strategy is sealed and delegated to the TEE validator on Devnet.
4. A permissioned account is created with the strategist as its only member and delegated to the TEE validator.
5. Live reads of that account: the strategist's token succeeds, a request with no token returns `null`, and a request with an outsider's token returns `null`.

The ACL demonstration in step 5 runs on a dedicated permissioned account (the `AAQun…` address above), not on the `SealedStrategy` PDA itself. See [section 14](#14-honest-notes-and-known-limitations).

`GET /api/tee-status` re-verifies the hardware quote (cached 60 seconds), reports whether the `SealedStrategy` is delegated (read from Solana L1) and runs unauthenticated reads against the TEE. The result distinguishes **denied**, **hidden** (null), **readable** and **unreachable**; an unreachable endpoint is never reported as an access denial.

---

## 7. AI signal pipeline

`POST /api/signal` takes a news URL and returns a catalyst score:

1. **Guardrail.** The URL is checked against an SSRF blocklist (loopback, private ranges, link-local, cloud metadata).
2. **Cache.** A SHA-256 of the normalized URL is looked up in Supabase `scraped_signals` with a 15-minute expiry.
3. **Scrape.** Firecrawl's `/v1/scrape` returns clean markdown. If Firecrawl is not configured or fails, the route continues with placeholder text (and the score then reflects that placeholder, not the real article).
4. **Score.** `gemini-flash-lite-latest` returns a score from 0 (bearish) to 100 (bullish), a confidence and a summary. On a Gemini error (including HTTP 429) it falls back to Groq (`qwen/qwen3.8-27b`). With no model keys at all, a deterministic keyword heuristic is used.
5. **Signal hash.** `SHA-256(score : url : timestamp)`. The hash is cached and sent with the trade request.

The relayer then gets a TEE auth token and sends `evaluate_signal_private` + `publish_order` to the PER. It waits for the committed `PendingOrder` to appear on Solana L1, reports `hashMatched` if the order's `signal_hash` equals the one it sent, and only then calls `execute_bounded_trade` on L1 if the committed order is a buy or sell. The hash covers the score, URL and timestamp; it is not a hash of the article text. Article text is passed to the models as untrusted data inside delimiters.

The route is limited to 10 requests per minute per IP and a global daily budget of 300 paid analyses (cache hits are free of that budget).

---

## 8. Gasless onboarding and the relayer

- **Guest sessions.** A guest keypair is generated in the browser and kept in `localStorage`. The sandbox actions (deposit, withdraw, exit) are always signed by this guest key. A connected wallet is shown for identity only; it does not sign sandbox transactions.
- **`/api/sponsor-tx`** is the relayer. It:
  - mints Demo USDC to a guest's token account (`GUEST_FAUCET`): 1,000 per call, up to 10 calls per pubkey (10,000 total), plus global hourly (500) and daily (2,000) budgets. The faucet **fails closed** if the limiter store is unavailable;
  - co-signs and broadcasts client-built transactions as fee payer under a strict policy (`lib/server/relay-policy.ts`, see below);
  - performs the operator-only actions (`EXECUTE_BOUNDED_TRADE`, `MARKET_SHOCK`), which never accept a client-supplied transaction;
  - rate limits per trusted client IP (10 per minute; the caller-controlled leftmost `X-Forwarded-For` value is ignored) and per wallet (20 sponsored transactions per hour), using a Supabase-backed atomic limiter (migration 003) with an in-memory fallback.
- **Co-sign policy.** Invariant: *the relayer only pays fees for instructions that can only move value from the requesting user into the vault, never out of the sponsor's accounts.* Concretely: the fee payer must be the relayer; the only other signer may be the requesting user; address-table lookups are rejected; at most 8 instructions; compute-budget limit/price only; System transfers only of the user's own SOL up to a cap; SPL transfers only from the user's own Demo USDC account; associated-token-account creation only for the user's own Demo USDC account with the relayer as payer; and from `blind_vault` only `deposit` and `withdraw`. The relayer's key may never appear inside an instruction.
- **Trust model.** The relayer's key (`SPONSOR_KEYPAIR_SECRET`) is the vault's strategist, the fee payer and the faucet authority. That is a demo simplification. The program still bounds what the strategist can do, and the co-sign policy keeps client transactions from reaching those roles.

---

## 9. Realtime Proof Ledger

- Supabase tables: `arena_events` (deposits, withdrawals, faucet grants, trades, blocked relay attempts and client-reported probes) and `scraped_signals` (the 15-minute signal cache). Schema in `supabase/migrations/`: `001` base schema, `002` provenance columns and one-row-per-signature index, `003` durable rate limits and faucet grants. Run them in order.
- Row Level Security is on, with public read access for the live ledger. Writes go through the server with the service role. **Provenance:** rows written by the relayer carry `source = server`, `verified = true` (it knows the real transaction signature). Browser-reported rows (attack-lab and attestation results) need a pubkey-bound guest-session token (`/api/guest-session`) and a matching Origin, are limited to 30 per minute per pubkey, never store a transaction signature, and are stored `source = client`, `verified = false`. The ledger shows which is which.
- `arena_events` is in the `supabase_realtime` publication. Every open browser receives new events over a WebSocket, and a presence channel counts live sessions.
- Transaction links open Solana Explorer only for real signatures. Events without a real signature link to the program address instead.
- A Vercel cron (`vercel.json`) calls `/api/keepalive` daily so the free Supabase project does not pause. Set `CRON_SECRET` to require a bearer token.

If Supabase is not configured, the app still runs and events stay in the session.

---

## 10. What is live and what is simulated

| Capability | Status |
| :--- | :--- |
| Anchor program, 14 instructions + undelegation callback | Source and tests are in this repo. The program must be **upgraded on Devnet** to include the changes (see [FIXES.md](FIXES.md)); until it is, the deployed binary is the earlier version. 21 exploit tests pass against the compiled program in LiteSVM |
| Deposit, withdraw, emergency exit | Real Devnet transactions built in the app, validated by the co-sign policy and sent through the relayer. The activity panel shows the validator's own logs (fetched with `getTransaction`), or nothing if they are not available |
| On-chain state in the UI | Vault and depositor accounts are read from Devnet and decoded with the Codama-generated client. NAV uses the program's formula (quote plus target at pool price). If an RPC read fails the UI keeps its last value instead of inventing one |
| Firecrawl scrape, Gemini and Groq scoring | Real API calls, with the fallbacks described in section 7. Scoring happens in a serverless route, **not** inside the enclave |
| Enclave order decision | `evaluate_signal_private` and `publish_order` run in the PER. The enclave transaction signature exists only on the TEE RPC and is never linked to Solana Explorer |
| AI trade | Reports exactly one of: executed on L1 (real L1 signature), rejected by a named guard, not attempted (hold, sell with nothing to sell, enclave unavailable, order not yet committed). The committed-order flow has been tested in LiteSVM (including a delegation-owned order) **and verified end to end against the live PER on 29 Nov 2026**: a real BUY order was committed in the enclave and executed on Solana Devnet (tx [`3Avr1ma…q1J2arP`](https://explorer.solana.com/tx/3Avr1madnoGuUAuGKFiYFiGD7JQGZ9dz9crWGXUkd5TtsahTDYcuMmWQgNTBBcymuXQtHfsDELPR41YkDq1J2arP?cluster=devnet)) |
| Attack Lab probes | Crafted instructions are sent to Devnet through `simulateTransaction` and the verdict comes from the error the program actually returned. A probe from a public wallet is stopped at the strategist / ownership check, so the size cap, allowlist and drawdown guards are proven by the LiteSVM tests and the probe says so |
| Market shock | Asks the relayer to run `simulate_market_move` (strategist-only) through `simulateTransaction`. Nothing is broadcast, the shared vault is not halted, and the vault's NAV and halt state shown in the UI do not change. Logs are the validator's; if the RPC returns none, the probe reports an error instead of inventing any |
| TEE hardware attestation | Real quote verification against MagicBlock |
| TEE read gating | Verified live by `npm run gate:tee` on a permissioned account. The in-app probe reports denied / hidden / readable / unreachable |
| Demo USDC, target token, swap venue | Devnet test mints and an in-repo constant-product pool (30 bps fee). No real value, no external DEX |

---

## 11. Run it locally

**Prerequisites**

- Node.js 20 or newer (22 or 24 recommended)
- Rust, Solana CLI and Anchor 1.1.2 (only to build the program or run the LiteSVM tests)
- A funded Devnet keypair (only for `gate:tee` and for running your own relayer)

**Install and configure**

```bash
git clone https://github.com/MohammedSoliman10/blind-vault.git
cd blind-vault
npm install            # .npmrc sets legacy-peer-deps=true
cp .env.example .env.local
```

| Variable | Needed for | Notes |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_SOLANA_RPC_URL` | RPC | Defaults to `https://api.devnet.solana.com`. A dedicated RPC is more reliable for demos |
| `NEXT_PUBLIC_PROGRAM_ID` | Program | Defaults to the deployed ID above |
| `NEXT_PUBLIC_MAGICBLOCK_TEE_RPC_URL` | TEE | Defaults to `https://devnet-tee.magicblock.app` |
| `NEXT_PUBLIC_MAGICBLOCK_VALIDATOR` | TEE | Defaults to `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo` |
| `SPONSOR_KEYPAIR_SECRET` | Relayer | Base58 string or JSON byte array. Devnet-funded. It is the strategist, fee payer and faucet authority |
| `DEMO_USDC_MINT`, `DEMO_TARGET_MINT` | Demo tokens | Default to the deployed demo mints |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Ledger and cache | Optional. Run the migration in `supabase/migrations/` first |
| `FIRECRAWL_API_KEY` | Scraping | Optional. Without it the route uses placeholder text, so scores then say nothing about the article |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | Scoring | Set at least one. With none, a keyword heuristic is used |
| `GUEST_SESSION_SECRET` | Ledger | HMAC secret for guest-session tokens (`openssl rand -hex 32`). Without it, client-reported events are refused |
| `NEXT_PUBLIC_DEMO_VAULT_ID` | Demo vault | Defaults to `1001`. All demo PDAs are derived from the program id and this id |
| `CRON_SECRET` | Cron | Optional bearer secret for `/api/keepalive` |

Firecrawl, Gemini, Groq, Supabase and Vercel Hobby all offer free tiers.

**Run**

```bash
npm run dev            # http://localhost:3000
npm run build          # production build
```

**Build the program and regenerate the client (optional)**

```bash
anchor build
npm run generate:client   # Codama client into lib/solana/generated
```

**Deploy to Vercel.** `vercel.json` sets the install command (`npm install --legacy-peer-deps`) and the daily keepalive cron. Add the environment variables above in the Vercel project settings.

---

## 12. Tests and verification

```bash
anchor build      # produces target/deploy/blind_vault.so, needed by the LiteSVM tests
npm test          # 21 LiteSVM exploit tests against the compiled program
npm run test:api  # 28 API tests: relay policy, limits, faucet, events auth, SSRF, hashing, Groq fallback, log parsing, address derivation
npm run gate:tee  # live Intel TDX attestation and ACL gate on Devnet (uses devnet SOL)
npm run build     # type check and production build
npm run bootstrap:devnet   # DRY RUN: prints what the Devnet vault still needs (add -- --execute to apply)
```

`npm test` forces CommonJS in ts-node (the previous script failed on newer Node versions with `anchor.BN is not a constructor`). `gate:tee` reads the strategist keypair from `SOLANA_KEYPAIR_PATH` (see the top of `scripts/gate-tee-connectivity.ts`). CI (`.github/workflows/ci.yml`) runs type check, lint, API tests and the build, and a second job builds the program and runs the LiteSVM suite.

**The 21 LiteSVM tests** (`tests/blind_vault.spec.ts`)

1. Valid lifecycle: deposit, private signal, bounded buy, partial dual-asset withdrawal
2. Unauthorized strategy modification is rejected
3. Operator cannot drain a depositor's position
4. An order above the 20% cap is rejected
5. A trade through a pool for a non-allowlisted mint is rejected
6. A strategist halt blocks trades (`VaultIsHalted`)
7. A depositor withdraws 100% while the vault is halted
8. Replay of an executed order is rejected
9. An outsider cannot call `simulate_market_move`
10. `reset_breaker`: strategist only, only when halted, sets the high-water mark to NAV, trading resumes
11. The real drawdown breaker: a price crash after a trade makes the next trade fail with `DailyDrawdownHalted`
12. A hold decision cannot execute
13. A sell decision swaps target tokens back to quote
14. The order account must be program-owned or delegation-owned
15. Only the strategist can evaluate signals or publish orders
16. A skipped order does not deadlock the vault
17. The first-depositor donation attack is not profitable
18. The pool fee is applied
19. Zero amounts are rejected
20. A withdrawal does not revert when the pool cannot take the swap
21. Deposits and withdrawals stay open while halted

**API tests** (`tests/api.spec.ts`) cover the relay policy against hostile transactions (sponsor SOL drain, sponsor-authority mint, vault instructions the relayer must not sign, ATA abuse, lookup tables), the trusted-IP limiter, faucet idempotency and its fail-closed behavior, the signal route's limits and SSRF blocking, ledger-event authentication, log parsing, the trade-result mapping, address derivation and the keepalive auth. The signal cache hit path needs Supabase and is not exercised by these tests.

---

## 13. Before vs. during the hackathon

The hackathon runs 27 to 29 November 2026. The repository history is the source of truth; run `git log` to check any line below.

**Built before the hackathon (20 to 26 November 2026)**

| Area | What existed |
| :--- | :--- |
| Anchor program | `programs/blind_vault`: 3 state accounts plus the pool, 10 instructions, error codes, the guard logic as first written |
| Program tests | 8 LiteSVM exploit tests and 11 API tests |
| Deployment | Program deployed to Devnet at the ID above |
| TEE integration | Delegation, hardware quote verification and the ACL gate script (`gate:tee`) |
| Typed client | Codama client generation (`scripts/generate-client.ts`) |
| Web app | Next.js 15 dashboard with guest sessions, the sponsor relayer, real Devnet deposit, withdraw, bounded trade and exit flows, the Attack Lab, the AI Trade view, the signal API, the TEE status API, the Supabase ledger and the cron keepalive |
| Interface redesign | Hermes-inspired design system, original generated artwork, responsive layout |
| Planning | Spec Kit artifacts in `specs/` and `.specify/` |

**Built during the hackathon (27 to 29 November 2026)**

A security and honesty review of the pre-hackathon build was done during the event, with an AI coding assistant (Claude) writing the changes from a reviewer's written brief and the author directing and checking them. Everything below is **new work after the pre-hackathon snapshot**; [FIXES.md](FIXES.md) lists each item with its status and test.

- Program: strategist-only `simulate_market_move`, governed `reset_breaker`, the public `PendingOrder` flow (`init_pending_order`, `delegate_pending_order`, `publish_order`), real `undelegate_strategy` and the `#[ephemeral]` callback, a sell leg, orders bound to the committed side and size, dual-asset NAV for deposits and withdrawals, virtual shares, pool fees and `InvalidAmount`.
- Relayer: instruction-level co-sign policy, trusted-IP and durable rate limits, repeatable faucet (1,000 per call, capped per key) with global budgets, fail-closed faucet and paid-scrape budgets, no mock success outside tests.
- Ledger: server-written verified rows, guest-token authenticated client rows, provenance columns, one row per signature.
- UI and docs: removal of fabricated data and logs, honest trade and probe results, derived demo addresses, README, BUILD_LOG and spec corrections, CI.
- Tests: 21 LiteSVM tests (was 8) and 28 API tests (was 11).

---

## 14. Honest notes and known limitations

This is a Devnet proof of concept. These are the points a reviewer should know.

- **Demo assets.** Demo USDC and the target token are test mints. The swap venue is an in-repo constant-product pool, and NAV is valued at that pool's spot price. The pool can be skewed by anyone who donates tokens to its vaults; that is a known Devnet-demo limitation (a production vault needs an oracle).
- **The operator is the relayer.** One server-held key is strategist, fee payer and faucet authority. The program bounds it and the co-sign policy keeps client transactions away from it, but this is not a production trust model.
- **What "sealed" means in the demo.** The demo strategy's default parameters (buy at 75, sell at 30, 15% allocation) are in this repository and were written on L1 before delegation, so they are not secret. The demo shows the mechanism: delegation to the enclave, `evaluate_signal_private` inside the PER, and only the resulting order being committed. A real strategy would be sealed with parameters first written inside the enclave.
- **ACL scope.** The live read-gating proof runs on a dedicated permissioned account. This repo's scripts do not create a permission for the `SealedStrategy` PDA, so the in-app probe on the `SealedStrategy` reports what the endpoint returned, not a proof of confidentiality.
- **The committed order is trusted by L1 only as far as account ownership goes.** `execute_bounded_trade` accepts a `PendingOrder` owned by this program or by the delegation program. It does not prove that the data was produced inside the TDX enclave; it proves it sits in the vault's PDA and passes every L1 guard. A hardened version would require the delegation-program owner in production and use MagicBlock Magic Actions to trigger the trade from the commit.
- **No order clearing.** Because the delegated `PendingOrder` is owned by the delegation program on L1, the firewall cannot write to it. Replay is prevented by the strictly increasing order nonce stored in `VaultState.trade_nonce`, not by clearing the order.
- **Verified end to end on Devnet.** The commit path (`publish_order` to L1 to `execute_bounded_trade`) is covered by LiteSVM tests and was run against the live PER on 29 Nov 2026: a BUY order was committed in the enclave and executed on Solana Devnet (tx [`3Avr1ma…q1J2arP`](https://explorer.solana.com/tx/3Avr1madnoGuUAuGKFiYFiGD7JQGZ9dz9crWGXUkd5TtsahTDYcuMmWQgNTBBcymuXQtHfsDELPR41YkDq1J2arP?cluster=devnet)). The enclave transaction signature exists only on the TEE RPC and is never linked to Solana Explorer.
- **AI scoring runs off-chain.** Firecrawl and the model calls run in a Vercel route, not inside the enclave. Only `evaluate_signal_private` and `publish_order` (score, hash, order decision) run in the PER. If Firecrawl is unavailable the route scores placeholder text.
- **Breaker semantics.** The drawdown check runs when a trade is attempted and **reverts** the transaction, so the halt flag it sets (and the `BreakerTripped` event it emits) is not persisted; the event is visible in simulation logs only. The persistent `is_halted` flag is set by the strategist-only `simulate_market_move` helper and cleared by `reset_breaker`. A production version needs an oracle-driven halt.
- **Withdrawal at pool price.** `withdraw` pays the dual-asset NAV. The target-token share is swapped through the demo pool, so the payout includes the pool fee and price impact. If the pool cannot take the swap, the quote share is paid and the remaining shares stay redeemable. The virtual-share offsets leave a few units of dust in the vault.
- **Trade sizing.** The AI trade requests a 15% notional of the quote vault, which is under the 20% cap. The score decides hold, buy or sell, not the size. A sell converts the same notional into target tokens at the pool price, limited to the holding.
- **Signal hash.** It commits to score, URL and timestamp, not to the article or the model output. A cached signal reuses its hash, so repeating the same URL within 15 minutes re-reads the same committed order and the replay guard rejects it.
- **Rate limiting** is durable (Supabase) when configured and falls back to per-instance memory otherwise. The faucet and the paid-scrape budget fail closed; cheap routes fail open with a logged warning.
- **Attack Lab.** Probes use `simulateTransaction` and show the logs the validator returns. They do not persist state. From a public wallet they stop at the strategist or ownership check; the deeper guards are proven by the LiteSVM tests.
- **Ledger.** Browser-reported rows are unverified by design and are labelled as such. Anyone with a guest token can still post allowed event types (30 per minute per pubkey).
- **No audit.** The program has not been audited.

---

## 15. Path to mainnet

Roadmap items, not claims about the current build.

1. **Real DEX routing.** Replace the demo pool with Jupiter CPI routing, with slippage and position limits enforced inside the swap instruction.
2. **Oracles.** Pyth or Switchboard prices for NAV, and oracle-driven circuit breakers that persist the halt and have a governed reset.
3. **Multi-vault factory.** Let managers create vaults with their own cap, drawdown limit, allowlist and fee tiers, while depositors keep sovereign withdrawal rights.
4. **Strategy sealing.** Write strategy parameters for the first time inside the enclave, and put a permission on the strategy account itself.
5. **Multi-enclave trust.** Reduce single-hardware dependence by supporting more than one enclave type.
6. **Audit** before any mainnet deployment.

---

## 16. Tech stack, packages, releases and credits

### Tech stack

| Layer | Technology |
| :--- | :--- |
| Smart contract | Rust, Anchor 1.1.2, Solana Devnet |
| Privacy / TEE | MagicBlock Ephemeral Rollups SDK, Intel TDX Private Ephemeral Rollup |
| Frontend | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS 3 |
| Solana clients | `@solana/web3.js`, `@solana/kit`, `@coral-xyz/anchor`, Codama-generated client, wallet adapter |
| Backend / data | Vercel serverless routes, Supabase Postgres + Realtime |
| AI pipeline | Firecrawl (scrape), Google Gemini, Groq (fallback) |
| Testing / tooling | LiteSVM (21 exploit tests), ts-node API suite (28 tests), ESLint, GitHub Actions |
| Deploy | Vercel (web), Solana Devnet (program) |

### Key packages

| Package | Purpose |
| :--- | :--- |
| `next`, `react`, `react-dom` | Dashboard and serverless API routes |
| `@coral-xyz/anchor` | Program client and IDL bindings |
| `@solana/web3.js`, `@solana/kit` | Transactions, accounts, RPC |
| `@solana/wallet-adapter-*` | Wallet connection |
| `@magicblock-labs/ephemeral-rollups-sdk` | Intel TDX PER delegation, auth and ACL |
| `@supabase/supabase-js` | Ledger, signal cache and durable rate limits |
| `@solana/spl-token` | Demo USDC minting and transfers |
| `litesvm` | In-process program tests |
| `tailwindcss`, `lucide-react`, `motion`, `@number-flow/react` | UI system and motion |

The full dependency list is in [`package.json`](package.json).

### Releases

| Version | Date | Highlights |
| :--- | :--- | :--- |
| `v1.0.0` | 29 Nov 2026 | Hackathon submission: 14-instruction Anchor program, MagicBlock Intel TDX PER, AI signal pipeline, Attack Lab, Proof Ledger, 21 LiteSVM + 28 API tests, live Devnet demo |

See [GitHub Releases](https://github.com/MohammedSoliman10/blind-vault/releases) for notes and tags.

**Layout**

```text
programs/blind_vault/   Anchor program (lib.rs, state.rs, errors.rs)
app/                    Next.js app: page.tsx and API routes
  api/signal            Firecrawl scrape, scoring, signal hash, cache
  api/sponsor-tx        Relayer: faucet, co-signing, operator actions
  api/tee-status        Quote verification and ACL probe
  api/arena-events      Event ingestion
  api/keepalive         Cron ping
components/             Dashboard views and UI primitives
  art/                  Engraved plate and band components
lib/solana/             Program client, guest wallet, IDL, generated Codama client
lib/server/             Relayer helpers, SSRF guard, rate limiter
lib/supabase/           Client and realtime subscriptions
scripts/                gate-tee-connectivity, generate-client, generate-art
supabase/migrations/    Database schema
tests/                  LiteSVM exploit tests and API tests
public/art/             Generated guilloche artwork
specs/ and .specify/    Spec Kit planning artifacts
```

**Interface.** The design follows the Hermes Agent site's structure, rebuilt on the Blind Vault palette: Blue `#2531FF`, White `#FFFFFF` and Onahau `#BFF0FF`, with a red used only for error and halted states. Headings are set in Bluu Next, body text in Excon and data in IBM Plex Mono. The engraved artwork is original and generated by `node scripts/generate-art.mjs`. Details in [`UI-REDESIGN.md`](UI-REDESIGN.md).

**Credits.** Bluu Next by Jean-Baptiste Morizot and Velvetyne (SIL Open Font License 1.1). Excon by Alisa Nowak and Indian Type Foundry (free for commercial use via Fontshare). IBM Plex Mono through Fontsource. The Connect Wallet button is from Uiverse.io by andrei0x309.

**AI assistance.** The project was developed with AI coding assistants using the Spec Kit workflow (see `.specify/` and `specs/`).

**License.** MIT. See [`LICENSE`](LICENSE).
