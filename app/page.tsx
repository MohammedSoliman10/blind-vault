"use client";

import React, { useEffect, useState } from "react";
import { NavView } from "../components/nav";
import { Header } from "../components/Header";
import { KpiStrip } from "../components/KpiStrip";
import { OverviewView } from "../components/OverviewView";
import { AttackLabView } from "../components/AttackLabView";
import { AiTradeView } from "../components/AiTradeView";
import { ProofLedgerView } from "../components/ProofLedgerView";
import { JudgeWalkthrough, JudgeChecklist } from "../components/JudgeWalkthrough";
import { PageHero } from "../components/PageHero";
import { SiteFooter } from "../components/SiteFooter";
import { TerminalBlock } from "../components/TerminalBlock";
import { Button } from "../components/ui/Button";
import { ChartPoint } from "../components/VaultPerformanceChart";
import {
  getOrCreateGuestWallet,
  resetGuestWallet,
  requestDemoFaucet,
  setGuestDemoBalance,
  DEFAULT_GUEST_USDC,
} from "../lib/solana/guest-wallet";
import {
  subscribeToArenaEvents,
  subscribeToPresence,
  ArenaEvent,
  emitArenaEvent,
} from "../lib/supabase/realtime";
import {
  DEPLOYED_PROGRAM_ID,
  DEMO_USDC_MINT,
  getSolanaConnection,
  ActionResult,
  dispatchDeposit,
  dispatchWithdraw,
} from "../lib/solana/arena-actions";
import { getDemoAddresses } from "../lib/solana/demo-addresses";
import { getVaultStateDecoder } from "../lib/solana/generated/accounts/vaultState";
import { getDepositorPositionDecoder } from "../lib/solana/generated/accounts/depositorPosition";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Shield, ArrowRight } from "lucide-react";

/** The chart starts empty and is seeded from the first real on-chain NAV read (it used to start with invented history). */
const INITIAL_CHART_POINTS: ChartPoint[] = [];

export default function ArenaPage() {
  const [mounted, setMounted] = useState(false);
  const [guestPubkey, setGuestPubkey] = useState<string>("");
  const [externalWalletPubkey, setExternalWalletPubkey] = useState<string | null>(null);
  const [demoBalance, setDemoBalance] = useState<number>(DEFAULT_GUEST_USDC);
  const [faucetLoading, setFaucetLoading] = useState(false);
  const [isHalted, setIsHalted] = useState(false);
  const [tvlUsdc, setTvlUsdc] = useState<number>(0);
  const [depositorShares, setDepositorShares] = useState<number>(0);
  const [totalShares, setTotalShares] = useState<number>(0);
  const [presenceCount, setPresenceCount] = useState<number>(1);
  const [events, setEvents] = useState<ArenaEvent[]>([]);

  // 4-Step Judge Walkthrough Checklist State
  const [judgeChecklist, setJudgeChecklist] = useState<JudgeChecklist>({
    tdxRead: false,
    cap20: false,
    breaker5: false,
    safeExit: false,
  });

  // Live NAV & Drawdown Trajectory Chart Points
  const [chartPoints, setChartPoints] = useState<ChartPoint[]>(INITIAL_CHART_POINTS);

  // 4 Primary Views: "overview" | "attack" | "trade" | "ledger"
  const [currentView, setCurrentView] = useState<NavView>("overview");

  // Real-time Action Feedback (persists across views)
  const [actionFeedback, setActionFeedback] = useState<ActionResult | null>(null);
  const [quoteBalance, setQuoteBalance] = useState<number>(0);
  const [targetBalance, setTargetBalance] = useState<number>(0);

  const hydrateOnChainState = async (actor: string): Promise<number | null> => {
    let usdcBalance: number | null = null;
    try {
      const conn = getSolanaConnection();
      const vaultPda = new PublicKey(getDemoAddresses().vault);
      const quoteVaultPda = new PublicKey(getDemoAddresses().quoteVault);
      const targetVaultPda = new PublicKey(getDemoAddresses().targetVault);
      const programId = new PublicKey(DEPLOYED_PROGRAM_ID);
      const usdcMint = new PublicKey(DEMO_USDC_MINT);

      // 1. Vault State
      const vaultAcc = await conn.getAccountInfo(vaultPda);
      if (vaultAcc) {
        const decodedVault = getVaultStateDecoder().decode(vaultAcc.data);
        setIsHalted(decodedVault.isHalted);
        setTotalShares(Number(decodedVault.totalShares) / 1_000_000);
      }

      // 2. Quote Vault & Target Vault Balances
      // Balances are read once each; if the RPC fails we keep what the UI already shows (no invented values).
      const readBalance = async (pk: PublicKey): Promise<number | null> => {
        try {
          const res = await conn.getTokenAccountBalance(pk);
          return Number(res.value.amount) / 1_000_000;
        } catch {
          return null;
        }
      };
      const addrs = getDemoAddresses();
      const [qBal, tBal, poolQ, poolB] = await Promise.all([
        readBalance(quoteVaultPda),
        readBalance(targetVaultPda),
        readBalance(new PublicKey(addrs.poolQuoteVault)),
        readBalance(new PublicKey(addrs.poolBaseVault)),
      ]);

      if (qBal !== null) setQuoteBalance(qBal);
      if (tBal !== null) setTargetBalance(tBal);

      if (qBal !== null && tBal !== null && poolQ !== null && poolB !== null) {
        // Same formula as the program's compute_nav: quote + target valued at the demo pool's spot price
        const targetValue = poolB > 0 ? (tBal * poolQ) / poolB : 0;
        const totalNav = parseFloat((qBal + targetValue).toFixed(2));
        setTvlUsdc(totalNav);
        setChartPoints((prev) =>
          prev.length > 0
            ? prev
            : [{ id: `pt-onchain-${Date.now()}`, timestamp: Date.now(), label: "On-chain NAV (first read)", nav: totalNav, drawdownPct: 0, type: "INITIAL" }]
        );
      }

      // 3. Depositor Position
      if (actor) {
        try {
          const [depositorPosPda] = PublicKey.findProgramAddressSync(
            [Buffer.from("depositor"), vaultPda.toBuffer(), new PublicKey(actor).toBuffer()],
            programId
          );
          const posAcc = await conn.getAccountInfo(depositorPosPda);
          if (posAcc) {
            const decodedPos = getDepositorPositionDecoder().decode(posAcc.data);
            const userShares = Number(decodedPos.shares) / 1_000_000;
            setDepositorShares(userShares);
          } else {
            setDepositorShares(0);
          }
        } catch {
          setDepositorShares(0);
        }

        // 4. Guest Wallet USDC balance on-chain
        try {
          const userAta = getAssociatedTokenAddressSync(usdcMint, new PublicKey(actor));
          const ataBal = await conn.getTokenAccountBalance(userAta);
          if (ataBal.value.uiAmount !== null) {
            usdcBalance = ataBal.value.uiAmount;
            setDemoBalance(ataBal.value.uiAmount);
            setGuestDemoBalance(ataBal.value.uiAmount);
          }
        } catch {}
      }
    } catch (err) {
      console.warn("On-chain hydration warning:", err);
    }
    return usdcBalance;
  };

  useEffect(() => {
    setMounted(true);
    if (typeof window !== "undefined") {
      const v = new URLSearchParams(window.location.search).get("view");
      if (v === "attack" || v === "trade" || v === "ledger" || v === "overview") {
        setCurrentView(v as NavView);
      }
    }
    const session = getOrCreateGuestWallet();
    setGuestPubkey(session.publicKeyBase58);
    setDemoBalance(session.demoUsdcBalance);
    hydrateOnChainState(session.publicKeyBase58);

    if (session.isNew) {
      // Auto-trigger real on-chain GUEST_FAUCET minting on first guest session
      requestDemoFaucet(session.publicKey).then((faucetRes) => {
        if (faucetRes.success && faucetRes.newBalance !== undefined) {
          setDemoBalance(faucetRes.newBalance);
          hydrateOnChainState(session.publicKeyBase58);
          emitArenaEvent({
            eventType: "GUEST_FAUCET",
            status: "SUCCESS",
            actor: session.publicKeyBase58,
            vault: DEPLOYED_PROGRAM_ID,
            txSignature: faucetRes.signature || null,
            errorMessage: "First-session on-chain faucet minted +1,000 Demo USDC to guest identity.",
            timestamp: new Date().toISOString(),
            details: {
              whatYouTried: "Landed on Blind Vault Liquid Arena in Zero-Wallet Guest Mode.",
              whyItHappened: "Instant ephemeral keypair provisioned in-browser with on-chain faucet & gas sponsorship.",
              txSignature: faucetRes.signature || null,
            },
          });
        }
      });
    } else {
      // Initial session boot record
      emitArenaEvent({
        eventType: "GUEST_FAUCET",
        status: "SUCCESS",
        actor: session.publicKeyBase58,
        vault: DEPLOYED_PROGRAM_ID,
        txSignature: null,
        errorMessage: "Zero-Wallet Guest Session ready with 1,000 Demo USDC & sponsored gas.",
        timestamp: new Date().toISOString(),
        details: {
          whatYouTried: "Landed on Blind Vault Liquid Arena in Zero-Wallet Guest Mode.",
          whyItHappened: "Instant ephemeral keypair provisioned in-browser with gas sponsorship.",
        },
      });
    }

    // Real-time telemetry subscription
    const unsubscribeEvents = subscribeToArenaEvents((newEvent) => {
      setEvents((prev) => {
        // One row per on-chain transaction: the relayer's verified row replaces this browser's local echo
        if (newEvent.txSignature) {
          const existing = prev.findIndex((e) => e.txSignature === newEvent.txSignature);
          if (existing >= 0) {
            if (newEvent.verified && !prev[existing].verified) {
              const next = [...prev];
              next[existing] = newEvent;
              return next;
            }
            return prev;
          }
        }
        if (prev.some((e) => e.id === newEvent.id)) return prev;
        return [newEvent, ...prev.slice(0, 49)];
      });
    });

    // Spectator presence tracking
    const unsubscribePresence = subscribeToPresence(session.publicKeyBase58, (count) => {
      setPresenceCount(count);
    });

    return () => {
      unsubscribeEvents();
      unsubscribePresence();
    };
  }, []);

  const handleMilestoneComplete = (milestone: keyof JudgeChecklist) => {
    setJudgeChecklist((prev) => ({ ...prev, [milestone]: true }));
  };

  const handleResetSession = () => {
    const fresh = resetGuestWallet();
    setGuestPubkey(fresh.publicKeyBase58);
    setDemoBalance(DEFAULT_GUEST_USDC);
    setIsHalted(false);
    setDepositorShares(0);
    setActionFeedback(null);
    setEvents([]);
    setJudgeChecklist({
      tdxRead: false,
      cap20: false,
      breaker5: false,
      safeExit: false,
    });
    setChartPoints(INITIAL_CHART_POINTS);

    emitArenaEvent({
      eventType: "GUEST_FAUCET",
      status: "SUCCESS",
      actor: fresh.publicKeyBase58,
      vault: DEPLOYED_PROGRAM_ID,
      txSignature: null,
      errorMessage: "Guest session reset. Fresh ephemeral keypair provisioned.",
      timestamp: new Date().toISOString(),
    });
  };

  const handleRequestFaucet = async () => {
    if (!guestPubkey) return;
    setFaucetLoading(true);
    try {
      const session = getOrCreateGuestWallet();
      const res = await requestDemoFaucet(session.publicKey);
      if (res.success) {
        // Re-read the on-chain balance (retry a few times after a real mint, since RPCs can lag).
        let balance = await hydrateOnChainState(guestPubkey);
        if (res.signature && !res.alreadyGranted) {
          for (let i = 0; i < 5; i++) {
            await new Promise((r) => setTimeout(r, 1000));
            balance = await hydrateOnChainState(guestPubkey);
          }
        }
        // Fallback: if on-chain reads never reflected the mint, use the cached optimistic value.
        if (balance === null && res.newBalance !== undefined) {
          setDemoBalance(res.newBalance);
          setGuestDemoBalance(res.newBalance);
        }
        emitArenaEvent({
          eventType: "GUEST_FAUCET",
          status: "SUCCESS",
          actor: guestPubkey,
          vault: DEPLOYED_PROGRAM_ID,
          txSignature: res.signature || null,
          errorMessage: res.alreadyGranted
            ? "Guest session already funded; faucet grant is idempotent (no new mint)."
            : "Faucet airdropped +1,000 Demo USDC to guest identity.",
          timestamp: new Date().toISOString(),
          details: {
            whatYouTried: "Requested +1,000 Demo USDC on-chain guest faucet airdrop.",
            whyItHappened: "Minted 1,000 Demo USDC directly on Solana Devnet to user ATA.",
            txSignature: res.signature || null,
          },
        });
      } else {
        alert(res.error || "Faucet failed");
      }
    } finally {
      setFaucetLoading(false);
    }
  };

  const activeActorPubkey = externalWalletPubkey || guestPubkey;

  const handleDeposit = async (amount: number) => {
    if (amount > demoBalance) {
      alert("Insufficient Demo USDC balance in guest wallet.");
      return;
    }

    try {
      const res = await dispatchDeposit(amount, activeActorPubkey);
      setActionFeedback(res);
      await hydrateOnChainState(activeActorPubkey);

      setChartPoints((prev) => [
        ...prev,
        {
          id: `pt-dep-${Date.now()}`,
          timestamp: Date.now(),
          label: `Deposit +$${amount.toFixed(2)}`,
          nav: tvlUsdc + amount,
          drawdownPct: 0.0,
          type: "DEPOSIT",
        },
      ]);
    } catch (err: any) {
      alert(err.message || "Deposit transaction failed");
    }
  };

  const handleWithdraw = async (amount: number) => {
    const userSharesCount = depositorShares;
    if (amount > userSharesCount) {
      alert("Withdraw amount exceeds your owned vault shares.");
      return;
    }

    try {
      const res = await dispatchWithdraw(amount, activeActorPubkey);
      setActionFeedback(res);
      await hydrateOnChainState(activeActorPubkey);

      setChartPoints((prev) => [
        ...prev,
        {
          id: `pt-wth-${Date.now()}`,
          timestamp: Date.now(),
          label: `Withdraw -$${amount.toFixed(2)}`,
          nav: Math.max(0, tvlUsdc - amount),
          drawdownPct: 0.0,
          type: "WITHDRAW",
        },
      ]);
    } catch (err: any) {
      alert(err.message || "Withdrawal failed");
    }
  };

  const handleActionResult = (result: ActionResult) => {
    setActionFeedback(result);
  };

  const handleCustomSwapSuccess = async (amountDelta: number) => {
    await hydrateOnChainState(activeActorPubkey);
    setChartPoints((prev) => [
      ...prev,
      {
        id: `pt-swap-${Date.now()}`,
        timestamp: Date.now(),
        label: `Swap ${amountDelta >= 0 ? "+" : ""}$${amountDelta.toFixed(2)}`,
        nav: tvlUsdc + amountDelta,
        drawdownPct: 0.0,
        type: "TRADE",
      },
    ]);
  };

  // The shock is a simulation: it never changes the vault, so it must not change the NAV shown here either.
  // It only drops a labelled marker on the chart at the current on-chain NAV.
  const handleMarketShock = (shockPct: number) => {
    setChartPoints((prev) => [
      ...prev,
      {
        id: `pt-shock-${Date.now()}`,
        timestamp: Date.now(),
        label: `Simulated shock ${shockPct.toFixed(1)}% (not applied on-chain)`,
        nav: tvlUsdc,
        drawdownPct: 0,
        type: "SHOCK",
      },
    ]);
  };

  const handleTradeSuccess = async () => {
    await hydrateOnChainState(activeActorPubkey);
    setChartPoints((prev) => [
      ...prev,
      {
        id: `pt-trade-${Date.now()}`,
        timestamp: Date.now(),
        label: "AI Bounded Trade",
        nav: tvlUsdc,
        drawdownPct: 0.0,
        type: "TRADE",
      },
    ]);
  };

  const handleDepositorExitSuccess = async () => {
    await hydrateOnChainState(activeActorPubkey);
    setChartPoints((prev) => [
      ...prev,
      {
        id: `pt-exit-${Date.now()}`,
        timestamp: Date.now(),
        label: `100% Exit`,
        nav: 0,
        drawdownPct: 0.0,
        type: "EXIT",
      },
    ]);
  };

  if (!mounted) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-text">
        <div className="flex items-center gap-3">
          <Shield className="h-5 w-5 animate-pulse text-accent" strokeWidth={1.5} />
          <span className="type-label">Loading Blind Vault</span>
        </div>
      </div>
    );
  }

  const explorerProgramUrl = `https://explorer.solana.com/address/${DEPLOYED_PROGRAM_ID}?cluster=devnet`;

  return (
    <div className="relative min-h-screen w-full bg-background font-body text-text">
      <Header
        activeView={currentView}
        onViewChange={setCurrentView}
        eventsCount={events.length}
        guestAddress={guestPubkey}
        demoBalance={demoBalance}
        onRequestFaucet={handleRequestFaucet}
        faucetLoading={faucetLoading}
        onExternalWalletChange={setExternalWalletPubkey}
      />

      <main>
        {currentView === "overview" && (
          <PageHero
            index="#1"
            section="Overview"
            title="A hedge fund you can verify, not see."
            description="The strategy thresholds and the order decision are held in an Intel TDX enclave. The risk guardrails are enforced on Solana L1."
            plate="vault"
            plateCaption={["Plate I", "The sealed strategy"]}
            actions={
              <>
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => setCurrentView("attack")}
                  iconRight={<ArrowRight className="h-4 w-4" strokeWidth={1.75} />}
                >
                  Stress-test the vault
                </Button>
                <Button variant="outline" size="lg" onClick={() => setCurrentView("ledger")}>
                  Read the proof ledger
                </Button>
              </>
            }
          >
            <TerminalBlock
              caption="Verify the program yourself"
              tabs={[
                {
                  id: "cli",
                  label: "CLI",
                  command: `solana program show ${DEPLOYED_PROGRAM_ID} --url devnet`,
                },
                {
                  id: "anchor",
                  label: "Anchor",
                  command: `anchor idl fetch ${DEPLOYED_PROGRAM_ID} --provider.cluster devnet`,
                },
                { id: "explorer", label: "Explorer", command: explorerProgramUrl, prompt: false },
              ]}
            />
          </PageHero>
        )}

        {currentView === "attack" && (
          <PageHero
            size="md"
            index="#2"
            section="Attack lab"
            title="Try to break the vault."
            description="Fire exploits at the guardrails. Every probe shows which invariant stopped it."
            plate="attack"
          />
        )}

        {currentView === "trade" && (
          <PageHero
            size="md"
            index="#3"
            section="AI trade"
            title="Let the model trade inside the limits."
            description="A news catalyst is scored off-chain (Firecrawl + Gemini/Groq in a serverless route). Its SHA-256 hash and the order decision are then committed inside Intel TDX, and the order is clamped by the 20% cap on Solana L1."
            plate="trade"
          />
        )}

        {currentView === "ledger" && (
          <PageHero
            size="md"
            index="#4"
            section="Proof ledger"
            title="Every action, on the record."
            description="An immutable tape of Solana L1 execution and hardware telemetry."
            plate="ledger"
          />
        )}

        <JudgeWalkthrough checklist={judgeChecklist} onNavigateToView={setCurrentView} />

        {currentView !== "ledger" && (
          <div className="mt-10">
            <KpiStrip tvlUsdc={tvlUsdc} depositorShares={depositorShares} totalShares={totalShares} isHalted={isHalted} />
          </div>
        )}

        {currentView === "overview" && (
          <OverviewView
            actorAddress={activeActorPubkey}
            isExternalWallet={!!externalWalletPubkey}
            isHalted={isHalted}
            tvlUsdc={tvlUsdc}
            quoteBalance={quoteBalance}
            targetBalance={targetBalance}
            depositorShares={depositorShares}
            totalShares={totalShares}
            demoBalance={demoBalance}
            chartData={chartPoints}
            actionFeedback={actionFeedback}
            onActionResult={handleActionResult}
            onNavigateToAttackLab={() => setCurrentView("attack")}
            onDeposit={handleDeposit}
            onWithdraw={handleWithdraw}
            onMilestoneComplete={handleMilestoneComplete}
          />
        )}

        {currentView === "attack" && (
          <AttackLabView
            actorAddress={activeActorPubkey}
            isHalted={isHalted}
            tvlUsdc={tvlUsdc}
            actionFeedback={actionFeedback}
            onDepositorExitSuccess={handleDepositorExitSuccess}
            onActionResult={handleActionResult}
            onCustomSwapSuccess={handleCustomSwapSuccess}
            onMarketShock={handleMarketShock}
            onMilestoneComplete={handleMilestoneComplete}
          />
        )}

        {currentView === "trade" && (
          <AiTradeView
            actorAddress={activeActorPubkey}
            onTradeSuccess={handleTradeSuccess}
            onActionResult={handleActionResult}
          />
        )}

        {currentView === "ledger" && (
          <ProofLedgerView events={events} onClearTape={() => setEvents([])} />
        )}
      </main>

      <SiteFooter
        presenceCount={presenceCount}
        eventsCount={events.length}
        onViewChange={setCurrentView}
        onResetSession={handleResetSession}
        onRequestFaucet={handleRequestFaucet}
        faucetLoading={faucetLoading}
      />
    </div>
  );
}
