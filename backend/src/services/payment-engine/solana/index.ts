/**
 * Shared Solana helpers (watcher + sweeper).
 *
 * - One Connection per RPC URL (Helius by default, see config.solana).
 * - SPL mints for USDC/USDT (overridable for devnet).
 * - Associated Token Account (ATA) lookup: SPL tokens never sit at the owner
 *   address itself, they sit in the owner's ATA for that mint.
 */

import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { config } from '../../../config';
import type { CryptoCurrency } from '../types';

/** USDC and USDT on Solana both use 6 decimals. */
export const SOLANA_TOKEN_DECIMALS = 6;
export const LAMPORTS_PER_SOL = 1_000_000_000;

export type SolanaToken = 'USDC' | 'USDT';

export function getSolanaMint(crypto: CryptoCurrency): string | undefined {
  if (crypto === 'USDC' || crypto === 'USDT') return config.solana.mints[crypto];
  return undefined;
}

const connections = new Map<string, Connection>();

/** Cached Connection for an RPC URL (defaults to config.solana.rpcUrl). */
export function getSolanaConnection(rpcUrl: string = config.solana.rpcUrl): Connection {
  if (!rpcUrl) {
    throw new Error('Solana RPC not configured: set HELIUS_API_KEY or SOLANA_RPC_URL');
  }
  let connection = connections.get(rpcUrl);
  if (!connection) {
    connection = new Connection(rpcUrl, { commitment: 'finalized' });
    connections.set(rpcUrl, connection);
  }
  return connection;
}

/**
 * The owner's associated token account for a mint (classic SPL Token program -
 * USDC and USDT are not Token-2022).
 */
export function getAssociatedTokenAccount(owner: string, mint: string): string {
  return getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    false,
    TOKEN_PROGRAM_ID
  ).toBase58();
}

export function solanaExplorerTxUrl(signature: string): string {
  const suffix = config.solana.cluster === 'devnet' ? '?cluster=devnet' : '';
  return `https://solscan.io/tx/${signature}${suffix}`;
}
