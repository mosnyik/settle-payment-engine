-- =============================================================================
-- Migration 018: Solana reusable deposit wallet on session_owners
--
-- Mirrors the bitcoin/ethereum/tron columns from 011: one derived Solana
-- address per session owner, reused across that owner's SOL / USDC / USDT
-- (Solana) sessions.
--
-- payment_sessions needs no change: crypto VARCHAR(10), network VARCHAR(20),
-- hd_chain VARCHAR(20) already fit 'SOL' / 'solana'. crypto_amount is
-- DECIMAL(18,8), one decimal short of SOL's 9 (1 lamport); within the 2%
-- amount tolerance this does not matter.
--
-- MySQL 8.0: plain ADD COLUMN (no IF NOT EXISTS).
-- =============================================================================

ALTER TABLE session_owners
  ADD COLUMN solana_wallet_address VARCHAR(100) NULL AFTER tron_derivation_index,
  ADD COLUMN solana_derivation_index BIGINT UNSIGNED NULL AFTER solana_wallet_address,
  ADD INDEX idx_session_owner_solana_wallet (solana_wallet_address);
