use anchor_lang::prelude::*;

#[error_code]
pub enum CustomError {
    #[msg("Vault is halted due to a risk circuit breaker.")]
    VaultIsHalted,
    #[msg("Trade size exceeds the 20% single-trade position cap.")]
    ExceedsMaxPositionCap,
    #[msg("Destination token mint is not on the vault allowlist.")]
    UnapprovedMint,
    #[msg("Rolling 24-hour loss exceeded 5%. Circuit breaker activated; vault is halted.")]
    DailyDrawdownHalted,
    #[msg("Order nonce is not newer than the last executed trade (stale or replayed order).")]
    InvalidTradeNonce,
    #[msg("Signer is not the owner of this depositor position.")]
    UnauthorizedDepositor,
    #[msg("Withdrawal requested more shares than owned.")]
    InsufficientShares,
    #[msg("Hardware Intel TDX Access Denied: Unauthorized strategy inspection.")]
    AclAccessDenied,
    #[msg("Invalid calculation or arithmetic overflow.")]
    MathOverflow,
    #[msg("Vault is not halted; there is nothing to reset.")]
    VaultNotHalted,
    #[msg("There is no actionable order: the enclave's latest decision was HOLD.")]
    NoPendingOrder,
    #[msg("Amount must be greater than zero.")]
    InvalidAmount,
    #[msg("Order account is not the vault's PendingOrder PDA or is not owned by this program or the delegation program.")]
    InvalidOrderAccount,
}
