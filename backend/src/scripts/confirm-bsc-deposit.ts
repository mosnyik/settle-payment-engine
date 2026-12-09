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
 *   --no-sweep       confirm only; leave the funds at the deposit address
 *   --to 0xADDR      sweep destination (default: session's merchant wallet, else HOT_WALLET_ETHEREUM)
 *   --ignore-window  accept a tx outside the session's payment window (manual override)
 *
 * Does what the watcher does on a confirmed deposit: claims the tx for the
 * session (one tx, one session), pending -> confirming -> confirmed, records
 * confirm_deposit, syncs legacy tables, sends payment.confirmed, starts the
 * sweep. Transfers and requests are NOT settled here (gifts settle on claim);
 * the watcher's startup resume picks confirmed transfers/requests up.
 *
 * Expired sessions can be confirmed. The tx must fall inside the session's
 * payment window (address issued -> expiry); --ignore-window overrides that,
 * after listing every session on the address so the right one is picked.
 * A tx already claimed by another session is always refused.
 */

import pool from '../lib/mysql';
import { config } from '../config';
import { isValidAddressForChain } from '../utils/address-validation';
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

/** Every session that used this deposit address, marking those whose window holds the tx. */
async function printSessionsOnAddress(address: string, currentId: string, blockTime: Date): Promise<void> {
  const [rows] = await pool.query<any[]>(
    `SELECT id, reference, type, status, crypto, crypto_amount, tx_hash, created_at, expires_at
     FROM payment_sessions WHERE deposit_address = ? ORDER BY created_at ASC`,
    [address]
  );
  console.log(`\nSessions on ${address} (* = tx mined inside its window):`);
  for (const r of rows) {
    const created = new Date(r.created_at);
    const expires = new Date(r.expires_at);
    const inWindow =
      blockTime.getTime() >= created.getTime() - PAYMENT_WINDOW_SKEW_MS && blockTime.getTime() <= expires.getTime();
    console.log(
      `${inWindow ? '*' : ' '} ${r.id} ${r.reference} ${r.type} ${r.status} ${r.crypto_amount} ${r.crypto} ` +
        `created ${created.toISOString()} expires ${expires.toISOString()}` +
        `${r.tx_hash ? ` tx ${r.tx_hash}` : ''}${r.id === currentId ? '  <- this session' : ''}`
    );
  }
}

async function main(): Promise<void> {
  const reference = arg('--reference');
  const txHash = arg('--tx')?.toLowerCase();
  const apply = process.argv.includes('--apply');
  const sweep = !process.argv.includes('--no-sweep');
  const ignoreWindow = process.argv.includes('--ignore-window');
  const toOverride = arg('--to');
  const rpcUrl = arg('--rpc') || process.env.BSC_RPC_URL || 'https://bsc-rpc.publicnode.com';

  if (!reference || !txHash || !/^0x[0-9a-f]{64}$/.test(txHash)) {
    fail('Usage: --reference <pay_xxx | 2S-xxx> --tx <0x 64-hex hash> [--apply] [--ignore-window] [--no-sweep] [--to 0xADDRESS] [--rpc URL]');
  }
  if (toOverride && !isValidAddressForChain('ethereum', toOverride)) {
    fail(`--to ${toOverride} is not a valid EVM address (checksum checked)`);
  }

  // 1. Session
  const session: PaymentSession =
    (await sessionRepository.findById(reference)) ??
    (await sessionRepository.findByReference(reference)) ??
    fail(`Session ${reference} not found`);

  console.log(`Session   ${session.id} (${session.reference}) type=${session.type} status=${session.status}`);
  console.log(`Expects   ${session.cryptoAmount} ${session.crypto} on ${session.network} to ${session.depositAddress}`);
  console.log(`Expires   ${session.expiresAt.toISOString()}`);

  // Same destination the watcher would use: the session's merchant wallet,
  // else the hot wallet. --to overrides it.
  const sweepTo = toOverride || session.parentWallet || config.hdWallet.hotWallets.ethereum;
  const sweepToSource = toOverride ? '--to' : session.parentWallet ? 'merchant wallet on the session' : 'HOT_WALLET_ETHEREUM';
  console.log(`Sweep to  ${sweepTo || '(none configured)'} (${sweepToSource})`);

  if (session.crypto !== 'USDT' || !BSC_NETWORKS.includes(String(session.network))) {
    fail(`Only BSC USDT sessions are supported (got ${session.crypto} on ${session.network})`);
  }
  if (!session.depositAddress || !session.cryptoAmount) fail('Session has no deposit address or amount');
  // Already confirmed on this same tx (e.g. an earlier run whose sweep failed
  // or was skipped): skip the confirmation steps and only sweep.
  const sweepOnly = session.status === 'confirmed' && session.txHash?.toLowerCase() === txHash;
  if (session.status === 'confirmed' && !sweepOnly) {
    fail(`Session is confirmed on a different tx (${session.txHash ?? 'none recorded'})`);
  }
  if (!sweepOnly && !['pending', 'confirming', 'expired'].includes(session.status)) {
    fail(`Session is ${session.status}; nothing to confirm`);
  }
  if (sweepOnly) {
    if (!sweep) fail('Session is already confirmed on this tx and --no-sweep was given; nothing to do');
    console.log('Already confirmed on this tx: will only sweep.');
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

  // Payment window. Deposit addresses are reused per payer, so a tx outside
  // this session's window most likely paid a different session on the same
  // address. Manual override: --ignore-window (prints the other sessions so
  // the operator can pick the right one first).
  const watchFrom = new Date(session.expiresAt.getTime() - DEFAULT_CONFIG.sessionTtlMinutes * 60_000);
  const windowProblems: string[] = [];
  if (blockTime.getTime() < watchFrom.getTime() - PAYMENT_WINDOW_SKEW_MS) {
    windowProblems.push(`tx was mined before this session's address was issued (${watchFrom.toISOString()})`);
  }
  if (blockTime.getTime() > session.expiresAt.getTime()) {
    windowProblems.push(`tx was mined after this session expired (${session.expiresAt.toISOString()})`);
  }
  if (windowProblems.length > 0) {
    await printSessionsOnAddress(session.depositAddress, session.id, blockTime);
    if (!ignoreWindow) {
      fail(
        `Outside this session's payment window: ${windowProblems.join('; ')}.\n` +
          'If you are sure this tx pays this session, re-run with --ignore-window.'
      );
    }
    console.log(`\nWARNING: ${windowProblems.join('; ')}. Overridden by --ignore-window.`);
  }

  const match = checkAmountMatch(receivedNum, Number(session.cryptoAmount), config.watcher.amountTolerance);
  console.log(`Amount    ${match} (expected ${session.cryptoAmount})`);

  const txStore = getProcessedTxStore();
  const claimed = await txStore.getProcessed(txHash, 'mark_deposit');
  if (claimed && claimed.sessionId !== session.id) {
    fail(`Tx is already claimed by session ${claimed.sessionId}`);
  }

  if (!apply) {
    console.log(
      '\nDry run OK. Re-run with --apply to ' + (sweepOnly ? 'sweep.' : 'confirm' + (sweep ? ' and sweep.' : '.'))
    );
    return;
  }

  const confirmed = sweepOnly ? session : await confirmSession(session, txHash, receivedNum, confirmations);

  // 4. Sweep
  if (!sweep) return;
  if (confirmed.derivationIndex === undefined || !confirmed.hdChain) {
    console.log('Not an HD deposit address; nothing to sweep.');
    return;
  }
  if (!sweepTo) {
    console.log('No sweep destination (no merchant wallet, HOT_WALLET_ETHEREUM unset, no --to); sweep skipped.');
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
    toAddress: sweepTo,
  });
  if (result.success) {
    console.log(`Sweep sent: ${result.txHash}`);
  } else {
    console.log(`Sweep failed: ${result.error}`);
    process.exitCode = 1;
  }
}

/** pending/expired -> confirming -> confirmed, exactly as the watcher does. */
async function confirmSession(
  session: PaymentSession,
  txHash: string,
  receivedNum: number,
  confirmations: number
): Promise<PaymentSession> {
  const txStore = getProcessedTxStore();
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
  return confirmed;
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
