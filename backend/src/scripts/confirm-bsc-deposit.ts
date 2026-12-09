/**
 * Manually confirm a BSC (BEP20) USDT deposit the watcher could not see, then
 * sweep it. For when the explorer API is unavailable (e.g. Etherscan dropped
 * BSC from its free plan): the tx is verified straight from a BSC node, never
 * taken on trust.
 *
 * Dry run (default, changes nothing):
 *   node dist/scripts/confirm-bsc-deposit.js --reference pay_xxx --tx 0x...
 * Apply:
 *   node dist/scripts/confirm-bsc-deposit.js --reference pay_xxx --tx 0x... --apply
 * Options:
 *   --rpc URL     BSC JSON-RPC node (default BSC_RPC_URL, else bsc-rpc.publicnode.com)
 *   --no-sweep    confirm only; leave the funds at the deposit address
 *
 * Does what the watcher does on a confirmed deposit: claims the tx for the
 * session (one tx, one session), pending -> confirming -> confirmed, records
 * confirm_deposit, syncs legacy tables, sends payment.confirmed, starts the
 * sweep. Transfers and requests are NOT settled here (gifts settle on claim);
 * the watcher's startup resume picks confirmed transfers/requests up.
 *
 * An expired session is accepted only if the tx was mined before it expired.
 */

import pool from '../lib/mysql';
import { config } from '../config';
import { sessionManager, sessionRepository } from '../services/payment-engine/session';
import { DEFAULT_CONFIG, PaymentSession } from '../services/payment-engine/types';
import { getProcessedTxStore } from '../services/payment-engine/watcher/state';
import { checkAmountMatch, PAYMENT_WINDOW_SKEW_MS } from '../services/payment-engine/watcher/deposit-matching';
import { legacySyncService } from '../services/payment-engine/sync';
import { sendPaymentWebhook } from '../services/payment-engine/payment-webhook.service';
import { createHDWalletService, destroyHDWalletService } from '../services/payment-engine/hd-wallet';
import {
  createSweeperService,
  destroySweeperService,
  SWEEP_TOKEN_CONTRACTS,
  TOKEN_DECIMALS,
} from '../services/payment-engine/sweeper';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BSC_NETWORKS = ['bsc', 'bep20'];

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok || !text) throw new Error(`${method}: HTTP ${res.status} ${text ? '' : '(empty body)'}`);
  const body = JSON.parse(text) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

function formatUnits(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function fail(message: string): never {
  throw new Error(message);
}

async function main(): Promise<void> {
  const reference = arg('--reference');
  const txHash = arg('--tx')?.toLowerCase();
  const apply = process.argv.includes('--apply');
  const sweep = !process.argv.includes('--no-sweep');
  const rpcUrl = arg('--rpc') || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';

  if (!reference || !txHash || !/^0x[0-9a-f]{64}$/.test(txHash)) {
    fail('Usage: --reference <pay_xxx | 2S-xxx> --tx <0x 64-hex hash> [--apply] [--no-sweep] [--rpc URL]');
  }

  // 1. Session
  const session: PaymentSession =
    (await sessionRepository.findById(reference)) ??
    (await sessionRepository.findByReference(reference)) ??
    fail(`Session ${reference} not found`);

  console.log(`Session   ${session.id} (${session.reference}) type=${session.type} status=${session.status}`);
  console.log(`Expects   ${session.cryptoAmount} ${session.crypto} on ${session.network} to ${session.depositAddress}`);
  console.log(`Expires   ${session.expiresAt.toISOString()}`);

  if (session.crypto !== 'USDT' || !BSC_NETWORKS.includes(String(session.network))) {
    fail(`Only BSC USDT sessions are supported (got ${session.crypto} on ${session.network})`);
  }
  if (!session.depositAddress || !session.cryptoAmount) fail('Session has no deposit address or amount');
  if (!['pending', 'confirming', 'expired'].includes(session.status)) {
    fail(`Session is ${session.status}; nothing to confirm`);
  }
  if (session.status === 'confirming' && session.txHash && session.txHash.toLowerCase() !== txHash) {
    fail(`Session is already confirming on a different tx (${session.txHash})`);
  }

  // 2. On-chain verification
  const usdt = SWEEP_TOKEN_CONTRACTS.bsc.USDT;
  const decimals = TOKEN_DECIMALS[usdt];
  const receipt = await rpc<{
    status: string;
    blockNumber: string;
    logs: { address: string; topics: string[]; data: string }[];
  } | null>(rpcUrl, 'eth_getTransactionReceipt', [txHash]);
  if (!receipt) fail('Transaction not found (not mined, or wrong chain)');
  if (receipt.status !== '0x1') fail('Transaction reverted on-chain');

  const deposit = session.depositAddress.toLowerCase();
  let rawAmount = 0n;
  for (const log of receipt.logs) {
    if (
      log.address.toLowerCase() === usdt.toLowerCase() &&
      log.topics[0] === TRANSFER_TOPIC &&
      `0x${log.topics[2].slice(26)}`.toLowerCase() === deposit
    ) {
      rawAmount += BigInt(log.data);
    }
  }
  if (rawAmount === 0n) fail(`Transaction has no BEP20 USDT transfer to ${session.depositAddress}`);

  const blockNumber = parseInt(receipt.blockNumber, 16);
  const tip = parseInt(await rpc<string>(rpcUrl, 'eth_blockNumber', []), 16);
  const block = await rpc<{ timestamp: string }>(rpcUrl, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  const blockTime = new Date(parseInt(block.timestamp, 16) * 1000);
  const confirmations = tip - blockNumber + 1;
  const received = formatUnits(rawAmount, decimals);
  const receivedNum = Number(received);

  console.log(`\nTx        ${txHash}`);
  console.log(`Received  ${received} USDT, block ${blockNumber} at ${blockTime.toISOString()}, ${confirmations} confirmations`);

  const required = DEFAULT_CONFIG.confirmations.bsc;
  if (confirmations < required) fail(`Only ${confirmations}/${required} confirmations; wait and retry`);

  const watchFrom = new Date(session.expiresAt.getTime() - DEFAULT_CONFIG.sessionTtlMinutes * 60_000);
  if (blockTime.getTime() < watchFrom.getTime() - PAYMENT_WINDOW_SKEW_MS) {
    fail(`Tx was mined before this session's address was issued (${watchFrom.toISOString()})`);
  }
  if (session.status === 'expired' && blockTime.getTime() > session.expiresAt.getTime()) {
    fail('Session is expired and the tx was mined after it expired; not reopening it');
  }

  const match = checkAmountMatch(receivedNum, Number(session.cryptoAmount), config.watcher.amountTolerance);
  console.log(`Amount    ${match} (expected ${session.cryptoAmount})`);

  const txStore = getProcessedTxStore();
  const claimed = await txStore.getProcessed(txHash, 'mark_deposit');
  if (claimed && claimed.sessionId !== session.id) {
    fail(`Tx is already claimed by session ${claimed.sessionId}`);
  }

  if (!apply) {
    console.log('\nDry run OK. Re-run with --apply to confirm' + (sweep ? ' and sweep.' : '.'));
    return;
  }

  // 3. Confirm, exactly as the watcher does
  if (!(await txStore.claimDeposit(txHash, session.id, 'bsc'))) fail('Could not claim the tx (claimed concurrently)');

  let current = session;
  try {
    if (current.status === 'expired') {
      current = await sessionRepository.update(session.id, { status: 'pending' });
      console.log('Reopened expired session -> pending');
    }
    if (current.status === 'pending') {
      current = await sessionManager.markDeposit(session.id, txHash, receivedNum);
    }
  } catch (err) {
    await txStore.releaseDepositClaim(txHash, session.id);
    if (session.status === 'expired') await sessionRepository.update(session.id, { status: 'expired' }).catch(() => {});
    throw err;
  }

  const confirmed = await sessionManager.confirmDeposit(session.id, confirmations);
  await txStore.markProcessed({
    txHash,
    sessionId: session.id,
    chain: 'bsc',
    action: 'confirm_deposit',
    confirmations,
    processedAt: new Date(),
  });
  await legacySyncService.syncToLegacy(confirmed);
  await sendPaymentWebhook(session.id, 'payment.confirmed').catch(err =>
    console.warn('payment.confirmed webhook failed:', err instanceof Error ? err.message : err)
  );
  console.log(`\nSession ${session.reference} is confirmed.`);
  if (session.type === 'transfer' || session.type === 'request') {
    console.log('Not settled here: restart payment-engine to resume settlement of confirmed sessions.');
  }

  // 4. Sweep
  if (!sweep) return;
  if (confirmed.derivationIndex === undefined || !confirmed.hdChain) {
    console.log('Not an HD deposit address; nothing to sweep.');
    return;
  }
  if (!config.hdWallet.enabled || !config.sweeper.enabled) {
    console.log('HD wallet or sweeper disabled in config; sweep skipped.');
    return;
  }
  await createHDWalletService(
    config.hdWallet.seedEncrypted,
    config.hdWallet.seedEncryptionKey,
    config.hdWallet.hotWallets
  );
  const sweeper = await createSweeperService({
    enabled: config.sweeper.enabled,
    maxRetries: config.sweeper.maxRetries,
    hotWallets: config.hdWallet.hotWallets,
    rpc: config.sweeper.rpc,
    thresholds: config.sweeper.thresholds,
  });
  const result = await sweeper.sweep({
    sessionId: session.id,
    chain: confirmed.hdChain,
    network: confirmed.network!,
    fromAddress: confirmed.depositAddress!,
    derivationIndex: confirmed.derivationIndex,
    amount: received,
    cryptoCurrency: 'USDT',
    tokenContract: usdt,
    fundingWalletIndex: confirmed.fundingWalletIndex,
    toAddress: confirmed.parentWallet,
  });
  if (result.success) {
    console.log(`Sweep sent: ${result.txHash}`);
  } else {
    console.log(`Sweep failed: ${result.error}`);
    process.exitCode = 1;
  }
}

main()
  .catch(err => {
    console.error(`\nERROR: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    destroySweeperService();
    destroyHDWalletService();
    await pool.end().catch(() => {});
  });
