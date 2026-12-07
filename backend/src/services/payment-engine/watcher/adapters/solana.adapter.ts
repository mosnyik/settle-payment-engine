/**
 * Solana Adapter
 *
 * Uses Solana JSON-RPC (Helius by default, see config.solana).
 *
 * - SOL deposits: signatures for the deposit (owner) address; amount is the
 *   owner's lamport balance increase in that transaction.
 * - SPL deposits (USDC/USDT): tokens land in the owner's Associated Token
 *   Account, not the owner address, so signatures are fetched for the ATA;
 *   amount is the increase in token balance owned by the deposit address for
 *   the expected mint. Other mints are never counted (fake-token protection).
 *
 * Only `finalized` transactions are returned (irreversible, ~13s). Confirmations
 * are reported as finalized slots since the transaction's slot (>= 1), so the
 * watcher's zero-confirmation guard never sees a Solana tx it should reject.
 */

import {
  Connection,
  ParsedTransactionWithMeta,
  PublicKey,
} from '@solana/web3.js';
import { ChainAdapter, GetTransactionOptions, GetTransactionsOptions } from './chain-adapter';
import { ChainTransaction, ChainWatcherConfig } from '../types';
import {
  getAssociatedTokenAccount,
  getSolanaConnection,
  LAMPORTS_PER_SOL,
} from '../../solana';

const PARSED_TX_CACHE_LIMIT = 2000;

/**
 * Turn a parsed transaction into the deposit it made to `owner`, or null if
 * it did not increase owner's balance (outgoing sweep, ATA creation, unrelated).
 *
 * @param mint - SPL mint for token deposits; omit for native SOL
 */
export function parseSolanaDeposit(
  parsed: ParsedTransactionWithMeta,
  signature: string,
  owner: string,
  finalizedSlot: number,
  mint?: string
): ChainTransaction | null {
  const meta = parsed.meta;
  if (!meta) return null;

  const accountKeys = parsed.transaction.message.accountKeys.map((k) =>
    typeof k.pubkey === 'string' ? k.pubkey : (k.pubkey as PublicKey).toBase58()
  );
  const failed = meta.err !== null && meta.err !== undefined;
  const confirmations = Math.max(1, finalizedSlot - parsed.slot + 1);

  const base = {
    txHash: signature,
    to: owner,
    confirmations,
    blockNumber: parsed.slot,
    blockTime: parsed.blockTime ?? null,
    isConfirmed: true,
    status: failed ? ('failed' as const) : ('confirmed' as const),
  };

  if (!mint) {
    const index = accountKeys.indexOf(owner);
    if (index < 0) return null;
    const delta = BigInt(meta.postBalances[index]) - BigInt(meta.preBalances[index]);
    if (delta <= 0n) return null;

    // Sender = the account that lost the most lamports
    let from = accountKeys[0] ?? '';
    let largestDrop = 0n;
    accountKeys.forEach((key, i) => {
      if (i === index) return;
      const drop = BigInt(meta.preBalances[i] ?? 0) - BigInt(meta.postBalances[i] ?? 0);
      if (drop > largestDrop) {
        largestDrop = drop;
        from = key;
      }
    });

    return {
      ...base,
      from,
      amount: delta.toString(),
      amountDecimal: Number(delta) / LAMPORTS_PER_SOL,
    };
  }

  // SPL token: sum balance change across token accounts this owner holds for the mint
  const pre = meta.preTokenBalances ?? [];
  const post = meta.postTokenBalances ?? [];
  const byAccount = new Map<number, { owner?: string; pre: bigint; post: bigint; decimals: number }>();
  for (const b of pre) {
    if (b.mint !== mint) continue;
    byAccount.set(b.accountIndex, {
      owner: b.owner,
      pre: BigInt(b.uiTokenAmount.amount),
      post: 0n,
      decimals: b.uiTokenAmount.decimals,
    });
  }
  for (const b of post) {
    if (b.mint !== mint) continue;
    const entry = byAccount.get(b.accountIndex);
    if (entry) {
      entry.post = BigInt(b.uiTokenAmount.amount);
      entry.owner = entry.owner ?? b.owner;
    } else {
      byAccount.set(b.accountIndex, {
        owner: b.owner,
        pre: 0n,
        post: BigInt(b.uiTokenAmount.amount),
        decimals: b.uiTokenAmount.decimals,
      });
    }
  }

  let delta = 0n;
  let decimals = 6;
  let from = '';
  let largestDrop = 0n;
  for (const entry of byAccount.values()) {
    const change = entry.post - entry.pre;
    if (entry.owner === owner) {
      delta += change;
      decimals = entry.decimals;
    } else if (-change > largestDrop) {
      largestDrop = -change;
      from = entry.owner ?? '';
    }
  }
  if (delta <= 0n) return null;

  return {
    ...base,
    from,
    amount: delta.toString(),
    amountDecimal: Number(delta) / 10 ** decimals,
    tokenAddress: mint,
    tokenDecimals: decimals,
  };
}

export class SolanaAdapter extends ChainAdapter {
  private readonly connection: Connection;
  /** Finalized transactions never change - cache them across polls. */
  private readonly parsedCache = new Map<string, ParsedTransactionWithMeta | null>();

  constructor(config: ChainWatcherConfig) {
    super('solana', config);
    this.connection = getSolanaConnection(config.apiUrl);
  }

  isConfigured(): boolean {
    return this.config.enabled && Boolean(this.config.apiUrl);
  }

  async getTransactions(
    address: string,
    options: GetTransactionsOptions = {}
  ): Promise<ChainTransaction[]> {
    try {
      const mint = options.tokenAddress;
      const watchAddress = mint ? getAssociatedTokenAccount(address, mint) : address;

      await this.enforceRateLimit();
      const signatures = await this.connection.getSignaturesForAddress(
        new PublicKey(watchAddress),
        { limit: options.limit ?? 10 },
        'finalized'
      );
      if (signatures.length === 0) return [];

      const finalizedSlot = await this.getCurrentBlockNumber();
      const deposits: ChainTransaction[] = [];

      // getSignaturesForAddress is newest first; keep that order
      for (const sig of signatures) {
        const parsed = await this.getParsed(sig.signature);
        if (!parsed) continue;
        const deposit = parseSolanaDeposit(parsed, sig.signature, address, finalizedSlot, mint);
        if (deposit) deposits.push(deposit);
      }

      return deposits;
    } catch (error) {
      throw this.wrapError('getTransactions', error);
    }
  }

  async getTransaction(
    txHash: string,
    options: GetTransactionOptions = {}
  ): Promise<ChainTransaction | null> {
    if (!options.address) {
      // Amount is a balance change for a specific owner - can't compute without it
      console.warn(`[SolanaAdapter] getTransaction(${txHash.slice(0, 12)}...) called without address`);
      return null;
    }
    try {
      const parsed = await this.getParsed(txHash);
      if (!parsed) return null;
      const finalizedSlot = await this.getCurrentBlockNumber();
      return parseSolanaDeposit(parsed, txHash, options.address, finalizedSlot, options.tokenAddress);
    } catch (error) {
      throw this.wrapError('getTransaction', error);
    }
  }

  /** Latest finalized slot. */
  async getCurrentBlockNumber(): Promise<number> {
    await this.enforceRateLimit();
    return this.connection.getSlot('finalized');
  }

  private async getParsed(signature: string): Promise<ParsedTransactionWithMeta | null> {
    if (this.parsedCache.has(signature)) {
      return this.parsedCache.get(signature) ?? null;
    }

    await this.enforceRateLimit();
    const parsed = await this.connection.getParsedTransaction(signature, {
      commitment: 'finalized',
      // Mainnet carries v0 and v1 transactions; asking for less makes the RPC
      // reject the read outright ("Transaction version (1) is not supported").
      maxSupportedTransactionVersion: 1,
    });

    // Only cache hits: a null may just mean "not finalized yet"
    if (parsed) {
      if (this.parsedCache.size >= PARSED_TX_CACHE_LIMIT) {
        const oldest = this.parsedCache.keys().next().value;
        if (oldest !== undefined) this.parsedCache.delete(oldest);
      }
      this.parsedCache.set(signature, parsed);
    }
    return parsed;
  }
}
