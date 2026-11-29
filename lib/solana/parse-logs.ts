/**
 * Turns real validator / simulation logs into a verdict. Nothing here invents log lines or guard names: a
 * guard is only named when its error appears in the logs, and an empty log set is "inconclusive".
 */
import idl from "./idl/blind_vault.json";

export interface SimulationOutcome {
  errorCode: string | null;
  errorNumber: number | null;
  /** Only the "Program ..." lines the validator emitted, in order. */
  programLogs: string[];
  /** true when there were no logs at all, so nothing can be concluded either way */
  inconclusive: boolean;
}

/** The program's own errors come from the IDL so there is no second table to drift. */
const PROGRAM_ERRORS: Record<number, { name: string; msg: string }> = Object.fromEntries(
  ((idl as any).errors ?? []).map((e: { code: number; name: string; msg: string }) => [e.code, { name: e.name, msg: e.msg }])
);

/** Anchor framework errors that show up in the Attack Lab (not part of the program IDL). */
const FRAMEWORK_ERRORS: Record<number, string> = {
  2001: "ConstraintHasOne",
  2003: "ConstraintRaw",
  2006: "ConstraintSeeds",
  3003: "AccountDidNotDeserialize",
  3007: "AccountOwnedByWrongProgram",
  3012: "AccountNotInitialized",
};

export function parseSimulationOutcome(logs: string[] | null | undefined): SimulationOutcome {
  const lines = (logs ?? []).filter((l) => typeof l === "string");
  const programLogs = lines.filter((l) => l.startsWith("Program "));
  if (lines.length === 0) {
    return { errorCode: null, errorNumber: null, programLogs: [], inconclusive: true };
  }

  const joined = lines.join("\n");

  // "AnchorError caused by account: x. Error Code: Name. Error Number: N." / "AnchorError occurred. Error Code: ..."
  const anchor = joined.match(/Error Code: (\w+)\. Error Number: (\d+)/);
  if (anchor) {
    return { errorCode: anchor[1], errorNumber: Number(anchor[2]), programLogs, inconclusive: false };
  }

  // "Program <id> failed: custom program error: 0x1770"
  const custom = joined.match(/failed: custom program error: 0x([0-9a-fA-F]+)/);
  if (custom) {
    const n = parseInt(custom[1], 16);
    const name = PROGRAM_ERRORS[n]?.name ?? FRAMEWORK_ERRORS[n] ?? `Custom(${n})`;
    return { errorCode: name, errorNumber: n, programLogs, inconclusive: false };
  }

  // Any other "Program <id> failed: <reason>"
  const failed = joined.match(/Program \w+ failed: (.+)/);
  if (failed) {
    return { errorCode: failed[1].trim().slice(0, 80), errorNumber: null, programLogs, inconclusive: false };
  }

  return { errorCode: null, errorNumber: null, programLogs, inconclusive: false };
}

/** "VaultIsHalted (6000)" style label. */
export function formatErrorLabel(errorName: string | null, errorNumber: number | null): string {
  if (!errorName) return "no error";
  return errorNumber !== null ? `${errorName} (${errorNumber})` : errorName;
}

/**
 * One honest sentence per error. Program errors use the message written in errors.rs (via the IDL);
 * framework errors say what actually happened at account validation.
 */
export function describeGuard(
  errorNumber: number | null,
  errorName: string | null,
  context: { capPct?: number } = {}
): string {
  const name = errorName ?? (errorNumber !== null ? PROGRAM_ERRORS[errorNumber]?.name ?? FRAMEWORK_ERRORS[errorNumber] : null);
  switch (name) {
    case "ConstraintHasOne":
      return "The signer is not the strategist recorded in the vault account, so the program rejected the call at account validation, before any trade logic ran.";
    case "ConstraintSeeds":
      return "The position account must be the PDA derived from the signer's own address; the account passed does not match, so another user's position cannot be passed in.";
    case "AccountOwnedByWrongProgram":
      return "The transaction was rejected at account validation because an account is owned by a different program than expected (for example a strategy account delegated to the TEE is owned by the delegation program on L1); the later guards, including the size cap, never ran.";
    case "AccountNotInitialized":
      return "The transaction was rejected because an account it needs does not exist on-chain (for example the position account of a wallet that never deposited); the ownership and size checks never ran.";
    case "ExceedsMaxPositionCap":
      return `The single-trade position cap fired${context.capPct ? ` (${context.capPct}% of NAV)` : ""}: the order is larger than the cap allows.`;
    default:
      break;
  }
  if (errorNumber !== null && PROGRAM_ERRORS[errorNumber]) {
    return PROGRAM_ERRORS[errorNumber].msg;
  }
  const byName = Object.values(PROGRAM_ERRORS).find((e) => e.name === name);
  if (byName) return byName.msg;
  return name ? `The program rejected the instruction with ${name}; see the validator logs.` : "The program rejected the instruction; see the validator logs.";
}
