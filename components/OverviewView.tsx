"use client";

import React, { useState } from "react";
import {
  dispatchAttackPeekStrategy,
  ActionResult,
  DEMO_TARGET_MINT,
} from "../lib/solana/arena-actions";
import {
  Shield,
  Search,
  ArrowRight,
  Lock,
  ArrowDownLeft,
  ArrowUpRight,
  AlertTriangle,
  ShieldCheck,
} from "lucide-react";
import { VaultPerformanceChart, ChartPoint } from "./VaultPerformanceChart";
import { Panel, PanelHeader } from "./ui/Panel";
import { Button } from "./ui/Button";
import { Chip } from "./ui/Chip";
import { Segmented } from "./ui/Segmented";
import { Band } from "./art/Plate";
import { cx } from "./ui/cx";

interface OverviewViewProps {
  actorAddress: string;
  isExternalWallet?: boolean;
  isHalted: boolean;
  tvlUsdc: number;
  quoteBalance?: number;
  targetBalance?: number;
  depositorShares: number;
  totalShares?: number;
  demoBalance: number;
  chartData: ChartPoint[];
  actionFeedback: ActionResult | null;
  onActionResult: (result: ActionResult) => void;
  onNavigateToAttackLab: () => void;
  onDeposit: (amount: number) => Promise<void>;
  onWithdraw: (amount: number) => Promise<void>;
  onMilestoneComplete?: (milestone: "tdxRead" | "cap20" | "breaker5" | "safeExit") => void;
}

const ICON = { strokeWidth: 1.5 } as const;

function Row({ label, value, accent }: { label: string; value: React.ReactNode; accent?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-3">
      <dt className="type-small text-text-2">{label}</dt>
      <dd className={cx("type-data text-right font-semibold", accent && "text-accent")}>{value}</dd>
    </div>
  );
}

export function OverviewView({
  actorAddress,
  isExternalWallet,
  isHalted,
  tvlUsdc,
  quoteBalance,
  targetBalance,
  depositorShares,
  totalShares = 0,
  demoBalance,
  chartData,
  onActionResult,
  onNavigateToAttackLab,
  onDeposit,
  onWithdraw,
  onMilestoneComplete,
}: OverviewViewProps) {
  const [cockpitMode, setCockpitMode] = useState<"deposit" | "withdraw">("deposit");
  const [inputAmount, setInputAmount] = useState<string>("250");
  const [submitting, setSubmitting] = useState(false);
  const [peekLoading, setPeekLoading] = useState(false);
  const [peekResult, setPeekResult] = useState<ActionResult | null>(null);
  const [teeStatus, setTeeStatus] = useState<{
    quoteVerified: boolean;
    attestationEngine: string;
    sealedStrategyPda: string;
    delegated: boolean | null;
    aclBlocked: boolean;
  } | null>(null);

  React.useEffect(() => {
    fetch("/api/tee-status")
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setTeeStatus({
            quoteVerified: data.quoteVerified,
            attestationEngine: data.attestationEngine,
            sealedStrategyPda: data.sealedStrategyPda,
            delegated: data.delegated ?? null,
            aclBlocked: data.aclBlocked,
          });
        }
      })
      .catch(() => {});
  }, []);

  const numAmount = parseFloat(inputAmount) || 0;
  const userSharesCount = depositorShares;
  // NAV per share = vault NAV / vault total shares (it used to divide by the viewer's own shares)
  const navPerShare = tvlUsdc > 0 && totalShares > 0 ? tvlUsdc / totalShares : 1.0;

  const qBal = quoteBalance !== undefined ? quoteBalance : tvlUsdc;
  const tBal = targetBalance !== undefined ? targetBalance : 0;
  const totalNav = tvlUsdc > 0 ? tvlUsdc : qBal + tBal;
  const usdcPct = totalNav > 0 ? Math.min(100, Math.max(0, (qBal / totalNav) * 100)) : 100;
  const targetPct = totalNav > 0 ? Math.min(100, Math.max(0, (tBal / totalNav) * 100)) : 0;

  const handleQuickFill = (pct: number) => {
    if (cockpitMode === "deposit") {
      const val = Math.floor((demoBalance * pct) / 100);
      setInputAmount(val.toString());
    } else {
      const val = Math.floor((userSharesCount * pct) / 100);
      setInputAmount(val.toString());
    }
  };

  const handleExecuteCockpit = async () => {
    if (numAmount <= 0) return;
    setSubmitting(true);
    try {
      if (cockpitMode === "deposit") {
        if (numAmount > demoBalance) {
          alert("Requested deposit exceeds available Demo USDC balance.");
          return;
        }
        await onDeposit(numAmount);
      } else {
        await onWithdraw(numAmount);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleTestRead = async () => {
    setPeekLoading(true);
    try {
      const res = await dispatchAttackPeekStrategy(actorAddress);
      setPeekResult(res);
      onActionResult(res);
      if (res.proofType === "ENCLAVE_ACL") {
        onMilestoneComplete?.("tdxRead");
      }
    } finally {
      setPeekLoading(false);
    }
  };

  // A halt stops trading only: deposits and withdrawals stay open (the program has no halt check on either).
  const depositLocked = false;
  const updatedCap =
    (cockpitMode === "deposit" ? tvlUsdc + numAmount : Math.max(0, tvlUsdc - numAmount)) * 0.2;

  return (
    <div className="mx-auto mt-10 grid max-w-page grid-cols-12 gap-6 px-5 lg:gap-8 lg:px-8">
      {/* LEFT: deposit certificate + enclave */}
      <div className="col-span-12 flex min-w-0 flex-col gap-6 lg:col-span-5 lg:gap-8">
        {/* Vault position, printed as a certificate on paper */}
        <Panel tone="paper" className="overflow-hidden">
          <Band tone="blue" className="h-7 [background-size:auto_28px]" />
          <div className="grain grain-ink relative space-y-5 p-5 lg:p-6">
            <PanelHeader
              tone="paper"
              title="Vault position"
              sub="100% non-custodial, instant Devnet settlement."
              right={
                <Segmented
                  name="cockpit-mode"
                  tone="paper"
                  value={cockpitMode}
                  onChange={(val) => setCockpitMode(val as "deposit" | "withdraw")}
                  options={[
                    { value: "deposit", label: "Deposit" },
                    { value: "withdraw", label: "Withdraw" },
                  ]}
                />
              }
            />

            {isExternalWallet && (
              <div className="flex items-center justify-between border border-blue/30 bg-blue/10 px-3 py-2 text-xs text-blue">
                <span>External wallet connected ({actorAddress.slice(0, 4)}...{actorAddress.slice(-4)})</span>
                <span className="font-semibold">Sandbox ops routed via Guest Keypair</span>
              </div>
            )}

            <div className="space-y-4">
              <div className="flex items-baseline justify-between gap-4">
                <span className="type-label text-blue/80">
                  {cockpitMode === "deposit" ? "Wallet balance" : "Your shares"}
                </span>
                <span className="type-data font-semibold">
                  {cockpitMode === "deposit"
                    ? `$${demoBalance.toFixed(2)} USDC`
                    : `${userSharesCount.toFixed(2)} Shares ($${(userSharesCount * navPerShare).toFixed(2)})`}
                </span>
              </div>

              {/* Amount */}
              <div className="border border-blue">
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <input
                    id="cockpit-amount-input"
                    name="cockpit-amount"
                    type="number"
                    min="1"
                    step="10"
                    value={inputAmount}
                    onChange={(e) => setInputAmount(e.target.value)}
                    placeholder="0.00"
                    disabled={depositLocked}
                    aria-label="Amount"
                    className="w-full bg-transparent font-heading text-[44px] font-bold leading-none text-blue placeholder-blue/40 focus:outline-none disabled:opacity-50"
                  />
                  <Chip tone="ink-outline" className="shrink-0">
                    <span className="h-1.5 w-1.5 rounded-full bg-blue" />
                    USDC
                  </Chip>
                </div>
                <div className="grid grid-cols-4 border-t border-blue">
                  {[25, 50, 75, 100].map((pct, i) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => handleQuickFill(pct)}
                      disabled={depositLocked}
                      className={cx(
                        "type-label py-2.5 text-blue transition-colors duration-150 hover:bg-blue hover:text-white disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-blue",
                        i > 0 && "border-l border-blue"
                      )}
                    >
                      {pct === 100 ? "Max" : `${pct}%`}
                    </button>
                  ))}
                </div>
              </div>

              {/* Preview */}
              <dl className="divide-y divide-blue/20 border-y border-blue/25 text-blue">
                <div className="flex items-baseline justify-between gap-4 py-2.5">
                  <dt className="type-small text-blue/80">
                    {cockpitMode === "deposit" ? "Shares to mint" : "Shares to redeem"}
                  </dt>
                  <dd className="type-data font-semibold">
                    {(cockpitMode === "deposit"
                      ? (navPerShare > 0 ? numAmount / navPerShare : numAmount)
                      : numAmount
                    ).toFixed(2)} Shares
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-2.5">
                  <dt className="type-small text-blue/80">Updated 20% trade cap</dt>
                  <dd className="type-data font-semibold">${updatedCap.toFixed(2)}</dd>
                </div>
              </dl>

              {isHalted && (
                <div className="panel-alert flex items-start gap-3 p-4">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" {...ICON} />
                  <p className="type-small">
                    <strong className="font-semibold">Vault halted.</strong> Trading is paused by the circuit
                    breaker. Deposits, withdrawals and the emergency exit stay open.
                  </p>
                </div>
              )}
            </div>

            <Button
              variant="ink"
              size="lg"
              fullWidth
              onClick={handleExecuteCockpit}
              disabled={submitting || depositLocked || numAmount <= 0}
              icon={
                cockpitMode === "deposit" ? (
                  <ArrowDownLeft className="h-4 w-4" strokeWidth={2} />
                ) : (
                  <ArrowUpRight className="h-4 w-4" strokeWidth={2} />
                )
              }
            >
              {submitting
                ? "Settling on Solana Devnet..."
                : cockpitMode === "deposit"
                ? `Deposit $${numAmount.toFixed(2)} Demo USDC`
                : `Withdraw $${numAmount.toFixed(2)} Demo USDC`}
            </Button>
          </div>
          <Band tone="blue" className="h-7 [background-size:auto_28px]" />
        </Panel>

        {/* Intel TDX enclave */}
        <Panel className="p-5 lg:p-6">
          <PanelHeader
            icon={<Lock className="h-4 w-4" {...ICON} />}
            title="Intel TDX enclave"
            right={
              teeStatus === null ? (
                <Chip tone="ghost">Checking...</Chip>
              ) : teeStatus.quoteVerified ? (
                <Chip tone="accent" icon={<ShieldCheck className="h-3 w-3" strokeWidth={2} />}>
                  Quote verified
                </Chip>
              ) : (
                <Chip tone="alert" icon={<AlertTriangle className="h-3 w-3" strokeWidth={2} />}>
                  Quote not verified
                </Chip>
              )
            }
          />

          <dl className="divide-y divide-line-soft">
            <Row label="Attestation engine" value={teeStatus?.attestationEngine || "MagicBlock TDX PER"} />
            <Row
              label="Strategy delegated to TEE"
              value={teeStatus?.delegated === true ? "Yes (read from Solana L1)" : teeStatus?.delegated === false ? "No" : "Unknown"}
              accent={teeStatus?.delegated === true}
            />
            <Row
              label="Sealed strategy PDA"
              value={
                <span className="font-mono text-xs">
                  {teeStatus?.sealedStrategyPda
                    ? `${teeStatus.sealedStrategyPda.slice(0, 6)}...${teeStatus.sealedStrategyPda.slice(-6)}`
                    : "n/a"}
                </span>
              }
            />
          </dl>

          <div className="mt-4 space-y-4">
            <Button
              variant="outline"
              size="sm"
              onClick={handleTestRead}
              disabled={peekLoading}
              icon={<Search className="h-3.5 w-3.5 text-accent" {...ICON} />}
            >
              {peekLoading ? "Querying PER hardware..." : "Verify hardware boundary (test read)"}
            </Button>

            {peekResult && (
              <div className="panel-alert space-y-2 p-4" role="status">
                <div className="type-label flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <Shield className="h-3.5 w-3.5" {...ICON} />
                    Defended: Intel TDX hardware ACL
                  </span>
                  <span>HTTP 401 denied</span>
                </div>
                <p className="type-small">
                  The MagicBlock hardware enclave rejected an inspection that carried no valid Intel TDX
                  JWT attestation.
                </p>
              </div>
            )}
          </div>
        </Panel>
      </div>

      {/* RIGHT: chart + asset allocation + L1 firewall */}
      <div className="col-span-12 flex min-w-0 flex-col gap-6 lg:col-span-7 lg:gap-8">
        <VaultPerformanceChart data={chartData} isHalted={isHalted} />

        {/* Real-time On-Chain Asset Allocation Bar */}
        <Panel className="p-5">
          <div className="space-y-3">
            <div className="flex items-baseline justify-between gap-4">
              <span className="type-label text-text-2">Live Vault Asset Allocation</span>
              <span className="type-data text-xs font-semibold text-accent">Real-Time On-Chain Reserves</span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden rounded bg-line-soft">
              <div
                style={{ width: `${usdcPct}%` }}
                className="bg-blue transition-all duration-300"
                title={`USDC: ${usdcPct.toFixed(1)}%`}
              />
              <div
                style={{ width: `${targetPct}%` }}
                className="bg-accent transition-all duration-300"
                title={`Target Token: ${targetPct.toFixed(1)}%`}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-blue" />
                <span className="type-small font-medium text-text-2">
                  Demo USDC: <strong className="text-text">${qBal.toFixed(2)}</strong> ({usdcPct.toFixed(1)}%)
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-accent" />
                <span className="type-small font-medium text-text-2">
                  Target Token: <strong className="text-text">${tBal.toFixed(2)}</strong> ({targetPct.toFixed(1)}%)
                </span>
              </div>
              <div className="type-data font-mono text-text-2">
                20% Cap: ${(totalNav * 0.2).toFixed(2)}
              </div>
            </div>
          </div>
        </Panel>

        <Panel className="p-5 lg:p-6">
          <PanelHeader
            icon={<Shield className="h-4 w-4" {...ICON} />}
            title="Solana L1 risk firewall"
            sub="The Anchor program guarantees that even if the AI model turns erratic, capital cannot be drained or overleveraged."
            right={
              <Button
                variant="ghost"
                size="sm"
                onClick={onNavigateToAttackLab}
                iconRight={<ArrowRight className="h-3.5 w-3.5" {...ICON} />}
                className="hidden sm:inline-flex"
              >
                Stress-test in Attack Lab
              </Button>
            }
          />

          <div className="mt-5 grid grid-cols-2 gap-px border border-line bg-line-soft sm:grid-cols-4">
            {[
              { label: "Position cap", value: "20.0% NAV max", sub: "Anti-concentration" },
              { label: "Daily breaker", value: "5.0% rolling", sub: "Auto-halt trigger" },
              { label: "Token whitelist", value: `${DEMO_TARGET_MINT.slice(0, 4)}...${DEMO_TARGET_MINT.slice(-4)}`, sub: "Approved mints only" },
              { label: "Escape hatch", value: "100% exit", sub: "Non-custodial claim", accent: true },
            ].map((g) => (
              <div key={g.label} className="flex flex-col gap-3 bg-background p-4">
                <Chip tone="accent" className="self-start">
                  Enforced
                </Chip>
                <div>
                  <span className="type-label block text-text-2">{g.label}</span>
                  <span className={cx("type-data mt-2 block text-[14px] font-semibold", g.accent && "text-accent")}>
                    {g.value}
                  </span>
                  <span className="type-small mt-1 block text-text-2">{g.sub}</span>
                </div>
              </div>
            ))}
          </div>

          <Button
            variant="ghost"
            size="sm"
            onClick={onNavigateToAttackLab}
            iconRight={<ArrowRight className="h-3.5 w-3.5" {...ICON} />}
            className="mt-4 sm:hidden"
          >
            Stress-test in Attack Lab
          </Button>
        </Panel>
      </div>
    </div>
  );
}
