pub mod errors;
pub mod state;

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{commit_accounts, commit_and_undelegate_accounts};

pub use errors::CustomError;
pub use state::*;

declare_id!("6pDCJuSSzoQCJLtySBf5DqEkSmoFBSDExzjmxWsaDD5N");

/// MagicBlock delegation program. Delegated accounts keep their data but change owner to this program on L1.
pub const DELEGATION_PROGRAM_ID: Pubkey = pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");

/// Reads the vault's PendingOrder from L1 whether it is owned by this program (undelegated)
/// or by the delegation program (delegated and committed from the enclave).
fn load_pending_order(info: &AccountInfo) -> Result<PendingOrder> {
    require!(
        info.owner == &crate::ID || info.owner == &DELEGATION_PROGRAM_ID,
        CustomError::InvalidOrderAccount
    );
    let data = info.try_borrow_data()?;
    PendingOrder::try_deserialize(&mut &data[..])
}

/// Virtual shares / assets (1 share / 1 USDC at 6 decimals). They make the first-depositor "donation" attack
/// unprofitable: an attacker cannot inflate the share price by donating to the vault.
pub const VIRTUAL_SHARES: u128 = 1_000_000;
pub const VIRTUAL_ASSETS: u128 = 1_000_000;

/// Single NAV formula used by deposit, withdraw, trade sizing and the breaker:
/// quote balance + target balance valued at the demo pool's spot price (quote units).
pub fn compute_nav(quote_balance: u64, target_balance: u64, pool_quote: u64, pool_base: u64) -> Result<u64> {
    let target_value = if pool_base > 0 {
        (target_balance as u128)
            .checked_mul(pool_quote as u128)
            .ok_or(CustomError::MathOverflow)?
            .checked_div(pool_base as u128)
            .ok_or(CustomError::MathOverflow)?
    } else {
        0
    };
    let nav = (quote_balance as u128).checked_add(target_value).ok_or(CustomError::MathOverflow)?;
    u64::try_from(nav).map_err(|_| error!(CustomError::MathOverflow))
}

/// Constant-product output for `amount_in` against (reserve_in, reserve_out) after the pool fee.
/// Returns 0 for an empty pool or zero input.
pub fn pool_swap_out(amount_in: u64, reserve_in: u64, reserve_out: u64, fee_bps: u16) -> Result<u64> {
    if amount_in == 0 || reserve_in == 0 || reserve_out == 0 {
        return Ok(0);
    }
    let after_fee = (amount_in as u128)
        .checked_mul(10_000u128.checked_sub(fee_bps as u128).ok_or(CustomError::MathOverflow)?)
        .ok_or(CustomError::MathOverflow)?
        .checked_div(10_000)
        .ok_or(CustomError::MathOverflow)?;
    let out = after_fee
        .checked_mul(reserve_out as u128)
        .ok_or(CustomError::MathOverflow)?
        .checked_div((reserve_in as u128).checked_add(after_fee).ok_or(CustomError::MathOverflow)?)
        .ok_or(CustomError::MathOverflow)?;
    u64::try_from(out).map_err(|_| error!(CustomError::MathOverflow))
}

#[event]
pub struct BreakerTripped {
    pub vault: Pubkey,
    pub drawdown_bps: u64,
    /// None when emitted from `simulate_market_move` (no pool accounts to price the target side).
    pub nav: Option<u64>,
}

#[event]
pub struct BreakerReset {
    pub vault: Pubkey,
    pub nav: u64,
    pub timestamp: i64,
}

#[ephemeral]
#[program]
pub mod blind_vault {
    use super::*;

    /// 1. Initialize master vault state and associated token vaults on Solana L1
    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        vault_id: u64,
        max_position_bps: u16,
        daily_loss_limit_bps: u16,
    ) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        vault.vault_id = vault_id;
        vault.strategist = ctx.accounts.strategist.key();
        vault.quote_mint = ctx.accounts.quote_mint.key();
        vault.approved_target_mint = ctx.accounts.approved_target_mint.key();
        vault.quote_vault = ctx.accounts.quote_vault.key();
        vault.target_vault = ctx.accounts.target_vault.key();
        vault.total_shares = 0;
        vault.max_position_bps = if max_position_bps == 0 { 2000 } else { max_position_bps }; // default 20%
        vault.daily_loss_limit_bps = if daily_loss_limit_bps == 0 { 500 } else { daily_loss_limit_bps }; // default 5%
        vault.window_start_ts = Clock::get()?.unix_timestamp;
        vault.window_high_water_nav = 0;
        vault.is_halted = false;
        vault.trade_nonce = 0;
        vault.bump = ctx.bumps.vault;

        // Initialize sealed strategy metadata
        let strategy = &mut ctx.accounts.strategy;
        strategy.vault = vault.key();
        strategy.buy_trigger_score = 75;
        strategy.sell_trigger_score = 30;
        strategy.target_allocation_bps = 1500; // 15%
        strategy.last_signal_hash = [0u8; 32];
        strategy.pending_order_side = 0;
        strategy.pending_order_amount = 0;
        strategy.pending_nonce = 0;
        strategy.is_private = false;
        strategy.bump = ctx.bumps.strategy;

        Ok(())
    }

    /// 2. Delegate the SealedStrategy PDA from Solana L1 into MagicBlock Intel TDX PER
    pub fn delegate_strategy(ctx: Context<DelegateStrategyAccounts>) -> Result<()> {
        let vault_key = ctx.accounts.vault.key();
        let seeds: &[&[u8]] = &[b"strategy", vault_key.as_ref()];
        let validator = pubkey!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
        let config = DelegateConfig {
            commit_frequency_ms: 0,
            validator: Some(validator),
        };
        ctx.accounts.delegate_strategy(
            &ctx.accounts.strategist,
            seeds,
            config,
        )?;
        Ok(())
    }

    /// 3. Initialize and seal strategy inside the hardware Intel TDX enclave (PER)
    pub fn init_and_seal_strategy(
        ctx: Context<InitAndSealStrategy>,
        buy_trigger_score: u8,
        sell_trigger_score: u8,
        target_allocation_bps: u16,
    ) -> Result<()> {
        let strategy = &mut ctx.accounts.strategy;
        strategy.buy_trigger_score = buy_trigger_score;
        strategy.sell_trigger_score = sell_trigger_score;
        strategy.target_allocation_bps = target_allocation_bps;
        strategy.is_private = true;
        Ok(())
    }

    /// 4. Evaluate market signal privately inside the Intel TDX enclave (PER).
    /// The secret thresholds in SealedStrategy are only read here; the resulting order is written to the
    /// public PendingOrder slot, which `publish_order` then commits to Solana L1.
    pub fn evaluate_signal_private(
        ctx: Context<EvaluateSignal>,
        catalyst_score: u8,
        signal_hash: [u8; 32],
        vault_nav: u64,
    ) -> Result<()> {
        let strategy = &mut ctx.accounts.strategy;
        let order = &mut ctx.accounts.pending_order;
        strategy.last_signal_hash = signal_hash;
        order.signal_hash = signal_hash;

        if catalyst_score >= strategy.buy_trigger_score {
            let raw_amount = (vault_nav as u128)
                .checked_mul(strategy.target_allocation_bps as u128)
                .ok_or(CustomError::MathOverflow)?
                .checked_div(10_000)
                .ok_or(CustomError::MathOverflow)? as u64;
            strategy.pending_order_side = 1; // Buy
            strategy.pending_order_amount = raw_amount;
            strategy.pending_nonce = strategy.pending_nonce.checked_add(1).ok_or(CustomError::MathOverflow)?;
            order.side = 1;
            order.amount = raw_amount;
            order.nonce = order.nonce.checked_add(1).ok_or(CustomError::MathOverflow)?;
        } else if catalyst_score <= strategy.sell_trigger_score {
            // Sell: same notional (quote units) as a buy; the L1 firewall converts it to target tokens at pool price.
            let raw_amount = (vault_nav as u128)
                .checked_mul(strategy.target_allocation_bps as u128)
                .ok_or(CustomError::MathOverflow)?
                .checked_div(10_000)
                .ok_or(CustomError::MathOverflow)? as u64;
            strategy.pending_order_side = 2;
            strategy.pending_order_amount = raw_amount;
            strategy.pending_nonce = strategy.pending_nonce.checked_add(1).ok_or(CustomError::MathOverflow)?;
            order.side = 2;
            order.amount = raw_amount;
            order.nonce = order.nonce.checked_add(1).ok_or(CustomError::MathOverflow)?;
        } else {
            strategy.pending_order_side = 0; // Hold
            strategy.pending_order_amount = 0;
            order.side = 0;
            order.amount = 0;
        }

        Ok(())
    }

    /// 5. Deposit quote tokens and receive sovereign pro-rata vault shares (Solana L1)
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, CustomError::InvalidAmount);
        let vault = &mut ctx.accounts.vault;
        let depositor_position = &mut ctx.accounts.depositor_position;

        // Dual-asset NAV (quote + target at pool price) with virtual shares/assets (donation-attack resistant).
        let nav = compute_nav(
            ctx.accounts.quote_vault.amount,
            ctx.accounts.target_vault.amount,
            ctx.accounts.pool_quote_vault.amount,
            ctx.accounts.pool_base_vault.amount,
        )?;
        let new_shares = (amount as u128)
            .checked_mul((vault.total_shares as u128).checked_add(VIRTUAL_SHARES).ok_or(CustomError::MathOverflow)?)
            .ok_or(CustomError::MathOverflow)?
            .checked_div((nav as u128).checked_add(VIRTUAL_ASSETS).ok_or(CustomError::MathOverflow)?)
            .ok_or(CustomError::MathOverflow)?;
        let new_shares = u64::try_from(new_shares).map_err(|_| error!(CustomError::MathOverflow))?;
        require!(new_shares > 0, CustomError::InvalidAmount);

        // Transfer quote tokens to vault
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.depositor_token_account.to_account_info(),
                    to: ctx.accounts.quote_vault.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
        )?;

        // Update state
        depositor_position.vault = vault.key();
        depositor_position.owner = ctx.accounts.depositor.key();
        depositor_position.shares = depositor_position.shares.checked_add(new_shares).ok_or(CustomError::MathOverflow)?;
        depositor_position.deposited_at = Clock::get()?.unix_timestamp;
        depositor_position.bump = ctx.bumps.depositor_position;

        vault.total_shares = vault.total_shares.checked_add(new_shares).ok_or(CustomError::MathOverflow)?;
        let post_deposit_nav = nav.checked_add(amount).ok_or(CustomError::MathOverflow)?;
        if post_deposit_nav > vault.window_high_water_nav {
            vault.window_high_water_nav = post_deposit_nav;
        }

        Ok(())
    }

    /// 6. Execute the enclave-committed order through the Solana L1 Risk Firewall.
    /// Side and size come from the committed PendingOrder (never from the caller): Buy swaps quote -> target,
    /// Sell swaps target -> quote, Hold reverts. `order.amount` is a notional in quote units for both sides.
    pub fn execute_bounded_trade(ctx: Context<ExecuteBoundedTrade>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let demo_pool = &ctx.accounts.demo_pool;
        let order = load_pending_order(&ctx.accounts.pending_order.to_account_info())?;
        require_keys_eq!(order.vault, vault.key(), CustomError::InvalidOrderAccount);

        // Check 1: Circuit breaker halt guard
        require!(!vault.is_halted, CustomError::VaultIsHalted);

        // Check 2: Target token allowlist guard
        require_keys_eq!(demo_pool.base_mint, vault.approved_target_mint, CustomError::UnapprovedMint);

        // Check 3: Replay prevention. The order nonce must be strictly newer than the last executed order.
        // Orders only come from the enclave-committed PendingOrder; a HOLD decision has nothing to execute.
        require!(order.nonce > vault.trade_nonce, CustomError::InvalidTradeNonce);
        require!(order.side == 1 || order.side == 2, CustomError::NoPendingOrder);
        require!(order.amount > 0, CustomError::InvalidAmount);

        // Check 4: NAV and single-trade position cap (20%), applied to the order's notional
        let quote_balance = ctx.accounts.quote_vault.amount;
        let pool_quote = ctx.accounts.pool_quote_vault.amount;
        let pool_base = ctx.accounts.pool_base_vault.amount;
        let target_balance = ctx.accounts.target_vault.amount;

        let current_nav = compute_nav(quote_balance, target_balance, pool_quote, pool_base)?;
        let max_trade_cap = (current_nav as u128)
            .checked_mul(vault.max_position_bps as u128)
            .ok_or(CustomError::MathOverflow)?
            .checked_div(10_000)
            .ok_or(CustomError::MathOverflow)? as u64;

        require!(order.amount <= max_trade_cap, CustomError::ExceedsMaxPositionCap);

        // Check 5: 24h rolling loss breaker check
        let now = Clock::get()?.unix_timestamp;
        if now.saturating_sub(vault.window_start_ts) > 86_400 {
            vault.window_start_ts = now;
            vault.window_high_water_nav = current_nav;
        }

        if current_nav < vault.window_high_water_nav {
            let drawdown = vault.window_high_water_nav.saturating_sub(current_nav);
            let drawdown_bps = (drawdown as u128)
                .checked_mul(10_000)
                .ok_or(CustomError::MathOverflow)?
                .checked_div(vault.window_high_water_nav as u128)
                .ok_or(CustomError::MathOverflow)? as u64;

            if drawdown_bps >= vault.daily_loss_limit_bps as u64 {
                // NOTE: this transaction reverts, so neither this flag nor the event is persisted; the event is
                // visible in simulation logs. Use `simulate_market_move` / `reset_breaker` for the persisted halt.
                vault.is_halted = true;
                emit!(BreakerTripped { vault: vault.key(), drawdown_bps, nav: Some(current_nav) });
                return err!(CustomError::DailyDrawdownHalted);
            }
        } else {
            vault.window_high_water_nav = current_nav;
        }

        let vault_seeds: &[&[u8]] = &[b"vault", &vault.vault_id.to_le_bytes(), &[vault.bump]];
        let pool_seeds: &[&[u8]] = &[
            b"demo_pool",
            demo_pool.quote_mint.as_ref(),
            demo_pool.base_mint.as_ref(),
            &[demo_pool.bump],
        ];

        if order.side == 1 {
            // BUY: quote_vault -> pool_quote_vault, then pool_base_vault -> target_vault
            let output_base = pool_swap_out(order.amount, pool_quote, pool_base, demo_pool.fee_bps)?;

            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.quote_vault.to_account_info(),
                        to: ctx.accounts.pool_quote_vault.to_account_info(),
                        authority: vault.to_account_info(),
                    },
                    &[vault_seeds],
                ),
                order.amount,
            )?;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_base_vault.to_account_info(),
                        to: ctx.accounts.target_vault.to_account_info(),
                        authority: demo_pool.to_account_info(),
                    },
                    &[pool_seeds],
                ),
                output_base,
            )?;
        } else {
            // SELL: target_vault -> pool_base_vault, then pool_quote_vault -> quote_vault.
            // The notional is converted to target tokens at the pool's spot price and capped at the holding.
            require!(pool_quote > 0 && pool_base > 0, CustomError::InvalidAmount);
            let base_in = (order.amount as u128)
                .checked_mul(pool_base as u128)
                .ok_or(CustomError::MathOverflow)?
                .checked_div(pool_quote as u128)
                .ok_or(CustomError::MathOverflow)?;
            let base_in = u64::try_from(base_in).map_err(|_| error!(CustomError::MathOverflow))?.min(target_balance);
            require!(base_in > 0, CustomError::InvalidAmount);
            let output_quote = pool_swap_out(base_in, pool_base, pool_quote, demo_pool.fee_bps)?;

            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.target_vault.to_account_info(),
                        to: ctx.accounts.pool_base_vault.to_account_info(),
                        authority: vault.to_account_info(),
                    },
                    &[vault_seeds],
                ),
                base_in,
            )?;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_quote_vault.to_account_info(),
                        to: ctx.accounts.quote_vault.to_account_info(),
                        authority: demo_pool.to_account_info(),
                    },
                    &[pool_seeds],
                ),
                output_quote,
            )?;
        }

        vault.trade_nonce = order.nonce;
        Ok(())
    }

    /// 7. Depositor withdrawal escape hatch: permanently open, even during halts (Solana L1).
    /// Shares are valued at the dual-asset NAV. The quote share is paid directly; the target-token share is
    /// swapped to quote through the demo pool first. If the pool cannot take the swap, only the quote share is
    /// paid and only the matching fraction of shares is burned, so the rest stays redeemable.
    pub fn withdraw(ctx: Context<Withdraw>, shares_to_burn: u64) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let depositor_position = &mut ctx.accounts.depositor_position;

        require!(shares_to_burn > 0, CustomError::InvalidAmount);
        require!(depositor_position.shares >= shares_to_burn, CustomError::InsufficientShares);
        require!(vault.total_shares > 0, CustomError::MathOverflow);

        let quote_balance = ctx.accounts.quote_vault.amount;
        let target_balance = ctx.accounts.target_vault.amount;
        let pool_quote = ctx.accounts.pool_quote_vault.amount;
        let pool_base = ctx.accounts.pool_base_vault.amount;
        let nav = compute_nav(quote_balance, target_balance, pool_quote, pool_base)?;

        // Value of the burned shares in quote units (virtual offsets, rounded down), never above NAV
        let value = (shares_to_burn as u128)
            .checked_mul((nav as u128).checked_add(VIRTUAL_ASSETS).ok_or(CustomError::MathOverflow)?)
            .ok_or(CustomError::MathOverflow)?
            .checked_div((vault.total_shares as u128).checked_add(VIRTUAL_SHARES).ok_or(CustomError::MathOverflow)?)
            .ok_or(CustomError::MathOverflow)?
            .min(nav as u128);

        // Pro-rata split by asset composition
        let quote_portion: u128 = if nav > 0 {
            value.checked_mul(quote_balance as u128).ok_or(CustomError::MathOverflow)?.checked_div(nav as u128).ok_or(CustomError::MathOverflow)?
        } else {
            0
        };
        let target_value_portion = value.checked_sub(quote_portion).ok_or(CustomError::MathOverflow)?;

        let demo_pool = &ctx.accounts.demo_pool;
        let mut base_in: u64 = 0;
        let mut output_quote: u64 = 0;
        if target_value_portion > 0 && pool_quote > 0 && pool_base > 0 {
            let b = target_value_portion
                .checked_mul(pool_base as u128)
                .ok_or(CustomError::MathOverflow)?
                .checked_div(pool_quote as u128)
                .ok_or(CustomError::MathOverflow)?;
            base_in = u64::try_from(b).map_err(|_| error!(CustomError::MathOverflow))?.min(target_balance);
            output_quote = pool_swap_out(base_in, pool_base, pool_quote, demo_pool.fee_bps)?;
        }
        let swap_ok = base_in > 0 && output_quote > 0 && output_quote <= pool_quote;

        let vault_seeds: &[&[u8]] = &[b"vault", &vault.vault_id.to_le_bytes(), &[vault.bump]];
        let pool_seeds: &[&[u8]] = &[
            b"demo_pool",
            demo_pool.quote_mint.as_ref(),
            demo_pool.base_mint.as_ref(),
            &[demo_pool.bump],
        ];

        let (payout, burned) = if swap_ok {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.target_vault.to_account_info(),
                        to: ctx.accounts.pool_base_vault.to_account_info(),
                        authority: vault.to_account_info(),
                    },
                    &[vault_seeds],
                ),
                base_in,
            )?;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_quote_vault.to_account_info(),
                        to: ctx.accounts.quote_vault.to_account_info(),
                        authority: demo_pool.to_account_info(),
                    },
                    &[pool_seeds],
                ),
                output_quote,
            )?;
            ((quote_portion as u64).checked_add(output_quote).ok_or(CustomError::MathOverflow)?, shares_to_burn)
        } else {
            // Target share not redeemable right now: pay the quote share, burn only the matching shares.
            let burned = if value > 0 {
                (shares_to_burn as u128)
                    .checked_mul(quote_portion)
                    .ok_or(CustomError::MathOverflow)?
                    .checked_div(value)
                    .ok_or(CustomError::MathOverflow)? as u64
            } else {
                0
            };
            if target_value_portion > 0 {
                msg!("Target-token share not redeemed (pool cannot take the swap); it stays in the vault");
            }
            (quote_portion as u64, burned)
        };

        require!(payout > 0 && burned > 0, CustomError::InvalidAmount);

        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.quote_vault.to_account_info(),
                    to: ctx.accounts.depositor_token_account.to_account_info(),
                    authority: vault.to_account_info(),
                },
                &[vault_seeds],
            ),
            payout,
        )?;

        depositor_position.shares = depositor_position.shares.checked_sub(burned).ok_or(CustomError::MathOverflow)?;
        vault.total_shares = vault.total_shares.checked_sub(burned).ok_or(CustomError::MathOverflow)?;
        // Invariant: the high-water mark is tracked in the same dual-asset NAV units as compute_nav, so a
        // withdrawal lowers it by the value that left the vault (a withdrawal alone can never look like a loss).
        let value_left = (payout as u128).min(value) as u64;
        vault.window_high_water_nav = vault.window_high_water_nav.saturating_sub(value_left);

        Ok(())
    }

    /// 8. Commit the final strategy state and undelegate it from the PER back to Solana L1.
    /// Runs inside the PER. The `#[ephemeral]` attribute on this program provides the
    /// `process_undelegation` callback the delegation program needs to hand the account back.
    pub fn undelegate_strategy(ctx: Context<UndelegateStrategyAccounts>) -> Result<()> {
        ctx.accounts.strategy.exit(&crate::ID)?;
        commit_and_undelegate_accounts(
            &ctx.accounts.strategist.to_account_info(),
            vec![&ctx.accounts.strategy.to_account_info()],
            &ctx.accounts.magic_context.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
            None,
        )?;
        Ok(())
    }

    /// 9. Initialize constant-product DemoSwapPool on Solana Devnet (L1)
    pub fn initialize_demo_pool(ctx: Context<InitializeDemoPool>, fee_bps: u16) -> Result<()> {
        let pool = &mut ctx.accounts.demo_pool;
        pool.quote_mint = ctx.accounts.quote_mint.key();
        pool.base_mint = ctx.accounts.base_mint.key();
        pool.pool_quote_vault = ctx.accounts.pool_quote_vault.key();
        pool.pool_base_vault = ctx.accounts.pool_base_vault.key();
        pool.fee_bps = fee_bps;
        pool.bump = ctx.bumps.demo_pool;
        Ok(())
    }

    /// 10. Devnet-only helper to simulate market price shocks and test circuit breakers.
    /// Strategist-only (`has_one = strategist`); nobody else can halt the vault.
    pub fn simulate_market_move(ctx: Context<SimulateMarketMove>, price_drop_bps: u16) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        if price_drop_bps >= vault.daily_loss_limit_bps {
            vault.is_halted = true;
            msg!("Circuit breaker activated: Vault is halted due to {} bps drawdown", price_drop_bps);
            emit!(BreakerTripped { vault: vault.key(), drawdown_bps: price_drop_bps as u64, nav: None });
        }
        Ok(())
    }

    /// 11. Governed unhalt: the strategist clears a halt and restarts the rolling loss window at the current NAV.
    /// Depositors can withdraw at any time regardless of the halt flag.
    pub fn reset_breaker(ctx: Context<ResetBreaker>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        require!(vault.is_halted, CustomError::VaultNotHalted);

        let nav = compute_nav(
            ctx.accounts.quote_vault.amount,
            ctx.accounts.target_vault.amount,
            ctx.accounts.pool_quote_vault.amount,
            ctx.accounts.pool_base_vault.amount,
        )?;
        let now = Clock::get()?.unix_timestamp;
        vault.is_halted = false;
        vault.window_start_ts = now;
        vault.window_high_water_nav = nav;
        emit!(BreakerReset { vault: vault.key(), nav, timestamp: now });
        Ok(())
    }

    /// 12. Create the public PendingOrder slot for a vault (Solana L1).
    pub fn init_pending_order(ctx: Context<InitPendingOrder>) -> Result<()> {
        let order = &mut ctx.accounts.pending_order;
        order.vault = ctx.accounts.vault.key();
        order.nonce = 0;
        order.side = 0;
        order.amount = 0;
        order.signal_hash = [0u8; 32];
        order.bump = ctx.bumps.pending_order;
        Ok(())
    }

    /// 13. Delegate the PendingOrder slot to the same TDX validator as the SealedStrategy.
    pub fn delegate_pending_order(ctx: Context<DelegatePendingOrderAccounts>) -> Result<()> {
        let vault_key = ctx.accounts.vault.key();
        let seeds: &[&[u8]] = &[b"order", vault_key.as_ref()];
        let validator = pubkey!("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");
        let config = DelegateConfig {
            commit_frequency_ms: 0,
            validator: Some(validator),
        };
        ctx.accounts.delegate_pending_order(&ctx.accounts.strategist, seeds, config)?;
        Ok(())
    }

    /// 14. Commit ONLY the PendingOrder from the PER to Solana L1. The SealedStrategy is never committed,
    /// so its thresholds stay inside the enclave while the firewall can read the resulting order.
    pub fn publish_order(ctx: Context<PublishOrder>) -> Result<()> {
        ctx.accounts.pending_order.exit(&crate::ID)?;
        commit_accounts(
            &ctx.accounts.strategist.to_account_info(),
            vec![&ctx.accounts.pending_order.to_account_info()],
            &ctx.accounts.magic_context.to_account_info(),
            &ctx.accounts.magic_program.to_account_info(),
            None,
        )?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Account Context Structs
// ---------------------------------------------------------------------------

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct InitializeVault<'info> {
    #[account(
        init,
        payer = strategist,
        space = VaultState::LEN,
        seeds = [b"vault", vault_id.to_le_bytes().as_ref()],
        bump
    )]
    pub vault: Box<Account<'info, VaultState>>,

    pub quote_mint: Box<Account<'info, Mint>>,
    pub approved_target_mint: Box<Account<'info, Mint>>,

    #[account(
        init,
        payer = strategist,
        seeds = [b"quote_vault", vault.key().as_ref()],
        bump,
        token::mint = quote_mint,
        token::authority = vault
    )]
    pub quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(
        init,
        payer = strategist,
        seeds = [b"target_vault", vault.key().as_ref()],
        bump,
        token::mint = approved_target_mint,
        token::authority = vault
    )]
    pub target_vault: Box<Account<'info, TokenAccount>>,

    #[account(
        init,
        payer = strategist,
        space = SealedStrategy::LEN,
        seeds = [b"strategy", vault.key().as_ref()],
        bump
    )]
    pub strategy: Box<Account<'info, SealedStrategy>>,

    #[account(mut)]
    pub strategist: Signer<'info>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateStrategyAccounts<'info> {
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    pub strategy_account: Account<'info, SealedStrategy>,

    /// CHECK: Delegated strategy PDA
    #[account(mut, del, seeds = [b"strategy", vault.key().as_ref()], bump = strategy_account.bump)]
    pub strategy: UncheckedAccount<'info>,

    #[account(mut)]
    pub strategist: Signer<'info>,
}

#[derive(Accounts)]
pub struct InitAndSealStrategy<'info> {
    #[account(mut, has_one = vault)]
    pub strategy: Account<'info, SealedStrategy>,
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    pub strategist: Signer<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct EvaluateSignal<'info> {
    #[account(mut, has_one = vault)]
    pub strategy: Account<'info, SealedStrategy>,
    #[account(mut, has_one = vault, seeds = [b"order", vault.key().as_ref()], bump = pending_order.bump)]
    pub pending_order: Account<'info, PendingOrder>,
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    pub strategist: Signer<'info>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub vault: Account<'info, VaultState>,

    #[account(
        init_if_needed,
        payer = depositor,
        space = DepositorPosition::LEN,
        seeds = [b"depositor", vault.key().as_ref(), depositor.key().as_ref()],
        bump
    )]
    pub depositor_position: Account<'info, DepositorPosition>,

    #[account(mut, address = vault.quote_vault)]
    pub quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(address = vault.target_vault)]
    pub target_vault: Box<Account<'info, TokenAccount>>,

    #[account(constraint = demo_pool.quote_mint == vault.quote_mint && demo_pool.base_mint == vault.approved_target_mint @ CustomError::UnapprovedMint)]
    pub demo_pool: Box<Account<'info, DemoSwapPool>>,

    #[account(address = demo_pool.pool_quote_vault)]
    pub pool_quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(address = demo_pool.pool_base_vault)]
    pub pool_base_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub depositor_token_account: Account<'info, TokenAccount>,

    #[account(mut)]
    pub depositor: Signer<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteBoundedTrade<'info> {
    #[account(mut, has_one = strategist)]
    pub vault: Box<Account<'info, VaultState>>,

    /// CHECK: PendingOrder PDA. Owned by this program (undelegated) or the delegation program (committed
    /// from the enclave); validated and deserialized manually in `load_pending_order`.
    #[account(seeds = [b"order", vault.key().as_ref()], bump)]
    pub pending_order: UncheckedAccount<'info>,

    #[account(mut, address = vault.quote_vault)]
    pub quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut, address = vault.target_vault)]
    pub target_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub demo_pool: Box<Account<'info, DemoSwapPool>>,

    #[account(mut, address = demo_pool.pool_quote_vault)]
    pub pool_quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut, address = demo_pool.pool_base_vault)]
    pub pool_base_vault: Box<Account<'info, TokenAccount>>,

    pub strategist: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub vault: Account<'info, VaultState>,

    #[account(
        mut,
        has_one = owner @ CustomError::UnauthorizedDepositor,
        seeds = [b"depositor", vault.key().as_ref(), owner.key().as_ref()],
        bump = depositor_position.bump
    )]
    pub depositor_position: Account<'info, DepositorPosition>,

    #[account(mut, address = vault.quote_vault)]
    pub quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut, address = vault.target_vault)]
    pub target_vault: Box<Account<'info, TokenAccount>>,

    #[account(constraint = demo_pool.quote_mint == vault.quote_mint && demo_pool.base_mint == vault.approved_target_mint @ CustomError::UnapprovedMint)]
    pub demo_pool: Box<Account<'info, DemoSwapPool>>,

    #[account(mut, address = demo_pool.pool_quote_vault)]
    pub pool_quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut, address = demo_pool.pool_base_vault)]
    pub pool_base_vault: Box<Account<'info, TokenAccount>>,

    #[account(mut)]
    pub depositor_token_account: Account<'info, TokenAccount>,

    pub owner: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[commit]
#[derive(Accounts)]
pub struct UndelegateStrategyAccounts<'info> {
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    #[account(mut, seeds = [b"strategy", vault.key().as_ref()], bump = strategy.bump)]
    pub strategy: Account<'info, SealedStrategy>,
    #[account(mut)]
    pub strategist: Signer<'info>,
}

#[derive(Accounts)]
pub struct InitializeDemoPool<'info> {
    #[account(
        init,
        payer = payer,
        space = DemoSwapPool::LEN,
        seeds = [b"demo_pool", quote_mint.key().as_ref(), base_mint.key().as_ref()],
        bump
    )]
    pub demo_pool: Account<'info, DemoSwapPool>,

    pub quote_mint: Account<'info, Mint>,
    pub base_mint: Account<'info, Mint>,

    #[account(
        init,
        payer = payer,
        seeds = [b"pool_quote_vault", demo_pool.key().as_ref()],
        bump,
        token::mint = quote_mint,
        token::authority = demo_pool
    )]
    pub pool_quote_vault: Account<'info, TokenAccount>,

    #[account(
        init,
        payer = payer,
        seeds = [b"pool_base_vault", demo_pool.key().as_ref()],
        bump,
        token::mint = base_mint,
        token::authority = demo_pool
    )]
    pub pool_base_vault: Account<'info, TokenAccount>,

    #[account(mut)]
    pub payer: Signer<'info>,

    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SimulateMarketMove<'info> {
    #[account(mut, has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    pub strategist: Signer<'info>,
}

#[derive(Accounts)]
pub struct ResetBreaker<'info> {
    #[account(mut, has_one = strategist)]
    pub vault: Box<Account<'info, VaultState>>,

    #[account(address = vault.quote_vault)]
    pub quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(address = vault.target_vault)]
    pub target_vault: Box<Account<'info, TokenAccount>>,

    #[account(constraint = demo_pool.quote_mint == vault.quote_mint && demo_pool.base_mint == vault.approved_target_mint @ CustomError::UnapprovedMint)]
    pub demo_pool: Box<Account<'info, DemoSwapPool>>,

    #[account(address = demo_pool.pool_quote_vault)]
    pub pool_quote_vault: Box<Account<'info, TokenAccount>>,

    #[account(address = demo_pool.pool_base_vault)]
    pub pool_base_vault: Box<Account<'info, TokenAccount>>,

    pub strategist: Signer<'info>,
}

#[derive(Accounts)]
pub struct InitPendingOrder<'info> {
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    #[account(
        init,
        payer = strategist,
        space = PendingOrder::LEN,
        seeds = [b"order", vault.key().as_ref()],
        bump
    )]
    pub pending_order: Account<'info, PendingOrder>,
    #[account(mut)]
    pub strategist: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegatePendingOrderAccounts<'info> {
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    pub order_account: Account<'info, PendingOrder>,

    /// CHECK: Delegated PendingOrder PDA
    #[account(mut, del, seeds = [b"order", vault.key().as_ref()], bump = order_account.bump)]
    pub pending_order: UncheckedAccount<'info>,

    #[account(mut)]
    pub strategist: Signer<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct PublishOrder<'info> {
    #[account(has_one = strategist)]
    pub vault: Account<'info, VaultState>,
    #[account(mut, has_one = vault, seeds = [b"order", vault.key().as_ref()], bump = pending_order.bump)]
    pub pending_order: Account<'info, PendingOrder>,
    #[account(mut)]
    pub strategist: Signer<'info>,
}
