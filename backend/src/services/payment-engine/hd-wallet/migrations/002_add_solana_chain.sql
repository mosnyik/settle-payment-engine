-- Add Solana to the HD wallet chain ENUMs and create its derivation row.
-- Run: mysql -u root -p 2settle < 002_add_solana_chain.sql
--
-- MySQL 8.0: MODIFY COLUMN rewrites the ENUM; existing values are kept because
-- the new list is a superset with the same order. Safe to re-run.
--
-- Solana paths are SLIP-10 ed25519, all hardened: m/44'/501'/{index}'/0'.
-- derivation_path_base is informational; the code builds the full path.

ALTER TABLE hd_wallet_config
  MODIFY COLUMN chain ENUM('bitcoin', 'ethereum', 'tron', 'solana') NOT NULL;

ALTER TABLE derived_addresses
  MODIFY COLUMN chain ENUM('bitcoin', 'ethereum', 'tron', 'solana') NOT NULL;

ALTER TABLE sweep_transactions
  MODIFY COLUMN chain ENUM('bitcoin', 'ethereum', 'tron', 'solana') NOT NULL;

INSERT INTO hd_wallet_config (chain, derivation_path_base, next_index, hot_wallet_address) VALUES
  ('solana', "m/44'/501'", 0, '')
ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP;
