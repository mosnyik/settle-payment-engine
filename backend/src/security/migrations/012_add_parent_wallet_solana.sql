-- =============================================================================
-- Migration 012: Solana merchant wallet on api_keys
--
-- parent_wallet_solana: merchant's own Solana wallet (owner address, not a
--   token account). Used as the deposit address for SOL / USDC / USDT on
--   Solana when that asset is in merchant collection mode, and as the sweep
--   destination like the other parent_wallet_<chain> columns.
--
-- No funding_wallet_solana: SOL sweeps pay their own fee, and token sweeps use
-- the HD fee payer (m/44'/501'/0'/1'), so deposit addresses never need gas
-- pre-funding.
--
-- MySQL 8.0: plain ADD COLUMN (no IF NOT EXISTS).
-- =============================================================================

ALTER TABLE api_keys
  ADD COLUMN parent_wallet_solana VARCHAR(64) NULL COMMENT 'Merchant Solana wallet (base58 owner address)' AFTER parent_wallet_tron;
