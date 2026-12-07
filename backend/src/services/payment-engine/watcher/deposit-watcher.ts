/**
 * Deposit Watcher Service
 *
 * On-demand blockchain monitoring - only watches addresses with active sessions.
 * Starts polling when a wallet is assigned, stops when deposit is confirmed or session expires.
 */

import { EventEmitter } from 'events';
import { sessionManager, sessionRepository } from '../session';
import { Network, CryptoCurrency, HDChain, DEFAULT_CONFIG } from '../types';
import { getSweeperService } from '../sweeper';
import {
  WatcherConfig,
  WatchedSession,
  WatchedHDWallet,
  WatchableChain,
  WatcherEvent,
  ChainTransaction,
  AmountMatchResult,
  TransactionValidationResult,
  NETWORK_TO_WATCHABLE_CHAIN,
  REQUIRED_CONFIRMATIONS,
  DUST_THRESHOLDS,
  VERIFIED_TOKENS,
} from './types';
import {
  ChainAdapter,
  BitcoinAdapter,
  EthereumAdapter,
  BscAdapter,
  TronAdapter,
  SolanaAdapter,
} from './adapters';
import { getProcessedTxStore } from './state';
import { checkAmountMatch, isWithinPaymentWindow, rankDepositCandidates } from './deposit-matching';
import * as walletService from '../../wallet-api/wallet.service';
import { sendWebhook } from '../../wallet-api/webhook.service';
import { getApiKeyById, getWebhookConfig } from '../../../security/services/apiKey.service';
import { sendPaymentWebhook } from '../payment-webhook.service';
import { settlementService } from '../settlement/settlement.service';
import { legacySyncService } from '../sync';

// =============================================================================
// TYPES
// =============================================================================

interface ActiveWatch {
  session: WatchedSession;
  timer: NodeJS.Timeout;
  lastCheck: Date;
}

interface ActiveWalletWatch {
  wallet: WatchedHDWallet;
  timer: NodeJS.Timeout;
  lastCheck: Date;
}

// =============================================================================
// DEPOSIT WATCHER
// =============================================================================

/**
 * DepositWatcher monitors blockchain addresses on-demand.
 *
 * Instead of continuously polling all chains, it:
 * 1. Starts watching when a session is created (wallet assigned)
 * 2. Polls only the specific address at chain-appropriate intervals
 * 3. Stops watching when deposit is confirmed or session expires
 */
export class DepositWatcher extends EventEmitter {
  private readonly config: WatcherConfig;
  private readonly adapters: Map<WatchableChain, ChainAdapter> = new Map();
  private readonly activeWatches: Map<string, ActiveWatch> = new Map(); // sessionId -> watch
  private readonly activeWalletWatches: Map<string, ActiveWalletWatch> = new Map(); // walletId -> watch
  private isRunning: boolean = false;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(config: WatcherConfig) {
    super();
    this.config = config;
    this.initializeAdapters();
  }

  /**
   * Initialize chain adapters based on configuration.
   */
  private initializeAdapters(): void {
    if (this.config.chains.bitcoin.enabled) {
      this.adapters.set('bitcoin', new BitcoinAdapter(this.config.chains.bitcoin));
    }
    if (this.config.chains.ethereum.enabled && this.config.chains.ethereum.apiKey) {
      this.adapters.set('ethereum', new EthereumAdapter(this.config.chains.ethereum));
    }
    if (this.config.chains.bsc.enabled && this.config.chains.bsc.apiKey) {
      this.adapters.set('bsc', new BscAdapter(this.config.chains.bsc));
    }
    if (this.config.chains.tron.enabled) {
      this.adapters.set('tron', new TronAdapter(this.config.chains.tron));
    }
    const solana = this.config.chains.solana;
    if (solana?.enabled && solana.apiUrl) {
      this.adapters.set('solana', new SolanaAdapter(solana));
    } else if (solana?.enabled) {
      console.warn('[DepositWatcher] Solana watcher disabled: set HELIUS_API_KEY or SOLANA_RPC_URL');
    }
  }

  /**
   * Start the watcher service.
   * This just enables watching - actual polling starts when watchSession() is called.
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      console.warn('[DepositWatcher] Already running');
      return;
    }

    this.isRunning = true;
    this.emitEvent({ type: 'watcher_started', timestamp: new Date() });

    console.log(
      `[DepositWatcher] Started with chains: ${Array.from(this.adapters.keys()).join(', ')}`
    );

    // Load existing HDWaaS wallets that need watching
    await this.loadExistingWallets();

    // Resume payment sessions that were in-flight before a restart.
    await this.loadExistingSessions();
    await this.resumeConfirmedSettlements();

    console.log('[DepositWatcher] Waiting for sessions to watch...');

    // Start cleanup timer to remove expired sessions
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpiredWatches();
    }, 60000); // Check every minute
  }

  /**
   * Load existing HDWaaS wallets that need watching.
   * Called on startup to resume watching wallets created before restart.
   */
  private async loadExistingWallets(): Promise<void> {
    try {
      const wallets = await walletService.getWatchingWallets();
      console.log(`[DepositWatcher] Loading ${wallets.length} existing HDWaaS wallets...`);

      for (const wallet of wallets) {
        this.watchWallet({
          id: wallet.id,
          apiKeyId: wallet.apiKeyId,
          address: wallet.address,
          network: wallet.network,
          crypto: wallet.crypto,
          derivationIndex: wallet.derivationIndex,
          hdChain: wallet.hdChain,
          expiresAt: wallet.expiresAt,
        });
      }

      console.log(`[DepositWatcher] Loaded ${wallets.length} HDWaaS wallets`);
    } catch (error) {
      console.error('[DepositWatcher] Failed to load existing wallets:', error);
    }
  }

  /**
   * Load existing payment sessions that still need deposit or confirmation checks.
   * Pending sessions are resumed only while unexpired; confirming sessions are
   * always resumed because funds have already been detected on-chain.
   */
  private async loadExistingSessions(): Promise<void> {
    try {
      const sessions = await sessionRepository.findResumableWatcherSessions();
      console.log(`[DepositWatcher] Loading ${sessions.length} existing payment sessions...`);

      for (const session of sessions) {
        if (!session.depositAddress || !session.network || !session.crypto || !session.cryptoAmount) {
          continue;
        }

        const apiKey = session.apiKeyId ? await getApiKeyById(session.apiKeyId) : null;

        this.watch({
          sessionId: session.id,
          type: session.type,
          depositAddress: session.depositAddress,
          network: session.network,
          cryptoCurrency: session.crypto,
          expectedAmount: session.cryptoAmount,
          walletId: session.walletId,
          derivationIndex: session.derivationIndex,
          hdChain: session.hdChain,
          fundingWalletIndex: session.fundingWalletIndex,
          toAddress: session.parentWallet,
          expiresAt: session.expiresAt,
          confirmationThresholds: apiKey?.confirmationThresholds ?? undefined,
          status: session.status === 'confirming' ? 'confirming' : 'pending',
          txHash: session.txHash,
          receivedAmount: session.receivedAmount,
        });
      }

      console.log(`[DepositWatcher] Loaded ${sessions.length} payment sessions`);
    } catch (error) {
      console.error('[DepositWatcher] Failed to load existing payment sessions:', error);
    }
  }

  /**
   * Resume payout for sessions that were confirmed before a restart but did not
   * make it into the settlement flow.
   */
  private async resumeConfirmedSettlements(): Promise<void> {
    try {
      const sessions = await sessionRepository.findConfirmedAwaitingSettlement();
      console.log(`[DepositWatcher] Resuming settlement for ${sessions.length} confirmed sessions...`);

      for (const session of sessions) {
        settlementService.settleSession(session.id).catch(err =>
          console.error(`[DepositWatcher] Settlement resume error for session ${session.id.slice(0, 8)}...:`, err.message)
        );
      }
    } catch (error) {
      console.error('[DepositWatcher] Failed to resume confirmed settlements:', error);
    }
  }

  /**
   * Stop the watcher service.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) return;

    this.isRunning = false;

    // Clear cleanup timer
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    // Stop all active session watches
    for (const [sessionId, watch] of this.activeWatches) {
      clearInterval(watch.timer);
      console.log(`[DepositWatcher] Stopped watching session ${sessionId.slice(0, 8)}...`);
    }
    this.activeWatches.clear();

    // Stop all active wallet watches
    for (const [walletId, watch] of this.activeWalletWatches) {
      clearInterval(watch.timer);
      console.log(`[DepositWatcher] Stopped watching wallet ${walletId}...`);
    }
    this.activeWalletWatches.clear();

    this.emitEvent({ type: 'watcher_stopped', timestamp: new Date() });
    console.log('[DepositWatcher] Stopped');
  }

  /**
   * Start watching a session for deposits.
   * Called when a wallet is assigned to a payment session.
   */
  watchSession(session: WatchedSession): void {
    if (!this.isRunning) {
      console.warn('[DepositWatcher] Cannot watch session - watcher not running');
      return;
    }

    // Check if already watching
    if (this.activeWatches.has(session.id)) {
      console.warn(`[DepositWatcher] Already watching session ${session.id.slice(0, 8)}...`);
      return;
    }

    const chain = session.chain;
    const adapter = this.adapters.get(chain);

    if (!adapter) {
      console.warn(`[DepositWatcher] No adapter for chain ${chain}, cannot watch session`);
      return;
    }

    const interval = this.config.chains[chain].pollingIntervalMs;

    console.log(
      `[DepositWatcher] Watching session ${session.id.slice(0, 8)}... ` +
        `(${session.cryptoCurrency} on ${chain}, polling every ${interval}ms)`
    );

    // Start polling for this session
    const timer = setInterval(() => {
      this.checkSession(session.id).catch((err) => {
        console.error(`[DepositWatcher] Error checking session ${session.id.slice(0, 8)}:`, err.message);
      });
    }, interval);

    // Do an immediate check
    this.checkSession(session.id).catch((err) => {
      console.error(`[DepositWatcher] Error checking session ${session.id.slice(0, 8)}:`, err.message);
    });

    this.activeWatches.set(session.id, {
      session,
      timer,
      lastCheck: new Date(),
    });
  }

  /**
   * Start watching a session by providing minimal info.
   * This is the main entry point called from session manager.
   */
  watch(params: {
    sessionId: string;
    type: 'transfer' | 'gift' | 'request' | 'merchant' | 'bank_confirmation';
    depositAddress: string;
    network: Network;
    cryptoCurrency: CryptoCurrency;
    expectedAmount: number;
    walletId?: number; // Deprecated: use derivationIndex
    derivationIndex?: number; // HD wallet derivation index
    hdChain?: HDChain; // HD wallet chain (for sweeper)
    fundingWalletIndex?: number;
    toAddress?: string;
    expiresAt: Date;
    /** Defaults to expiresAt minus the session TTL, i.e. when the address was assigned */
    watchFrom?: Date;
    confirmationThresholds?: Partial<Record<string, number>>;
    status?: 'pending' | 'confirming';
    txHash?: string;
    receivedAmount?: number;
  }): void {
    const chain = NETWORK_TO_WATCHABLE_CHAIN[params.network];

    const session: WatchedSession = {
      id: params.sessionId,
      type: params.type,
      depositAddress: params.depositAddress,
      network: params.network,
      chain,
      cryptoCurrency: params.cryptoCurrency,
      expectedAmount: params.expectedAmount,
      walletId: params.walletId,
      derivationIndex: params.derivationIndex,
      hdChain: params.hdChain,
      fundingWalletIndex: params.fundingWalletIndex,
      toAddress: params.toAddress,
      confirmationThresholds: params.confirmationThresholds,
      status: params.status ?? (params.txHash ? 'confirming' : 'pending'),
      txHash: params.txHash,
      receivedAmount: params.receivedAmount,
      expiresAt: params.expiresAt,
      watchFrom:
        params.watchFrom ??
        new Date(params.expiresAt.getTime() - DEFAULT_CONFIG.sessionTtlMinutes * 60 * 1000),
    };

    this.watchSession(session);
  }

  /**
   * Stop watching a session.
   * Called when deposit is confirmed, session expires, or is cancelled.
   */
  unwatchSession(sessionId: string): void {
    const watch = this.activeWatches.get(sessionId);
    if (!watch) return;

    clearInterval(watch.timer);
    this.activeWatches.delete(sessionId);

    console.log(`[DepositWatcher] Stopped watching session ${sessionId.slice(0, 8)}...`);
  }

  // ===========================================================================
  // HDWAAS WALLET WATCHING
  // ===========================================================================

  /**
   * Start watching an HDWaaS wallet for deposits.
   * Called when a wallet is created via the wallet API.
   */
  watchWallet(params: {
    id: string;
    apiKeyId: number;
    address: string;
    network: string;
    crypto: string;
    derivationIndex: number;
    hdChain: string;
    expiresAt?: Date;
  }): void {
    if (!this.isRunning) {
      console.warn('[DepositWatcher] Cannot watch wallet - watcher not running');
      return;
    }

    // Check if already watching
    if (this.activeWalletWatches.has(params.id)) {
      console.warn(`[DepositWatcher] Already watching wallet ${params.id}`);
      return;
    }

    const chain = NETWORK_TO_WATCHABLE_CHAIN[params.network as Network];
    if (!chain) {
      console.warn(`[DepositWatcher] Unknown network ${params.network} for wallet ${params.id}`);
      return;
    }

    const adapter = this.adapters.get(chain);
    if (!adapter) {
      console.warn(`[DepositWatcher] No adapter for chain ${chain}, cannot watch wallet`);
      return;
    }

    const wallet: WatchedHDWallet = {
      id: params.id,
      apiKeyId: params.apiKeyId,
      depositAddress: params.address,
      network: params.network,
      chain,
      cryptoCurrency: params.crypto,
      derivationIndex: params.derivationIndex,
      hdChain: params.hdChain,
      status: 'watching',
      expiresAt: params.expiresAt,
    };

    const interval = this.config.chains[chain].pollingIntervalMs;

    console.log(
      `[DepositWatcher] Watching wallet ${wallet.id} ` +
        `(${wallet.cryptoCurrency} on ${chain}, polling every ${interval}ms)`
    );

    // Start polling for this wallet
    const timer = setInterval(() => {
      this.checkWallet(wallet.id).catch((err) => {
        console.error(`[DepositWatcher] Error checking wallet ${wallet.id}:`, err.message);
      });
    }, interval);

    // Do an immediate check
    this.checkWallet(wallet.id).catch((err) => {
      console.error(`[DepositWatcher] Error checking wallet ${wallet.id}:`, err.message);
    });

    this.activeWalletWatches.set(wallet.id, {
      wallet,
      timer,
      lastCheck: new Date(),
    });
  }

  /**
   * Stop watching an HDWaaS wallet.
   */
  unwatchWallet(walletId: string): void {
    const watch = this.activeWalletWatches.get(walletId);
    if (!watch) return;

    clearInterval(watch.timer);
    this.activeWalletWatches.delete(walletId);

    console.log(`[DepositWatcher] Stopped watching wallet ${walletId}`);
  }

  /**
   * Check an HDWaaS wallet for deposits.
   */
  private async checkWallet(walletId: string): Promise<void> {
    const watch = this.activeWalletWatches.get(walletId);
    if (!watch) return;

    const { wallet } = watch;
    watch.lastCheck = new Date();

    // Check if wallet has expired
    if (wallet.expiresAt && new Date() > wallet.expiresAt) {
      await walletService.expireOldWallets();
      this.unwatchWallet(walletId);
      return;
    }

    const adapter = this.adapters.get(wallet.chain);
    if (!adapter) return;

    try {
      if (wallet.status === 'watching') {
        await this.checkWalletForDeposit(wallet, adapter);
      } else if (wallet.status === 'confirming' && wallet.txHash) {
        await this.checkWalletConfirmations(wallet, adapter);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`[DepositWatcher] Error checking wallet ${walletId}:`, errorMessage);
    }
  }

  /**
   * Check for new deposits to an HDWaaS wallet.
   */
  private async checkWalletForDeposit(
    wallet: WatchedHDWallet,
    adapter: ChainAdapter
  ): Promise<void> {
    const txStore = getProcessedTxStore();
    const tokenAddress = this.getTokenAddress(wallet.network as Network, wallet.cryptoCurrency as CryptoCurrency);

    const transactions = await adapter.getTransactions(wallet.depositAddress, {
      tokenAddress,
      limit: 10,
    });

    for (const tx of transactions) {
      // Skip if already processed
      const txKey = `wallet:${wallet.id}:${tx.txHash}`;
      if (await txStore.isProcessed(tx.txHash, 'mark_deposit')) {
        continue;
      }

      // Basic validation (must have at least 1 confirmation)
      if (tx.confirmations < 1) continue;

      // Check dust threshold
      const dustThreshold = DUST_THRESHOLDS[wallet.chain];
      if (tx.amountDecimal < dustThreshold) continue;

      // Verify token contract if applicable
      if (tx.tokenAddress) {
        const expectedToken = tokenAddress;
        if (!expectedToken || tx.tokenAddress.toLowerCase() !== expectedToken.toLowerCase()) {
          continue; // Skip fake tokens
        }
      }

      // Deposit detected!
      try {
        // Update wallet status in database
        const updatedWallet = await walletService.markDepositDetected(
          wallet.id,
          tx.txHash,
          tx.amountDecimal
        );

        if (!updatedWallet) {
          console.warn(`[DepositWatcher] Failed to mark deposit for wallet ${wallet.id}`);
          continue;
        }

        // Update local state for confirmation tracking
        const watch = this.activeWalletWatches.get(wallet.id);
        if (watch) {
          watch.wallet = {
            ...wallet,
            status: 'confirming',
            txHash: tx.txHash,
            amount: tx.amountDecimal,
          };
        }

        console.log(
          `[DepositWatcher] Deposit detected for wallet ${wallet.id}: ` +
            `${tx.amountDecimal} ${wallet.cryptoCurrency}`
        );

        // Send webhook (non-blocking)
        sendWebhook(updatedWallet, 'deposit.detected').catch((err) => {
          console.error(`[DepositWatcher] Failed to send deposit webhook for wallet ${wallet.id}:`, err.message);
        });

        return; // Found a match, stop checking
      } catch (error) {
        console.error(`[DepositWatcher] Error marking wallet deposit:`, error);
      }
    }
  }

  /**
   * Check confirmations for an HDWaaS wallet with a detected deposit.
   */
  private async checkWalletConfirmations(
    wallet: WatchedHDWallet,
    adapter: ChainAdapter
  ): Promise<void> {
    if (!wallet.txHash) return;

    const tx = await adapter.getTransaction(wallet.txHash);
    if (!tx) {
      console.warn(`[DepositWatcher] TX ${wallet.txHash.slice(0, 12)}... not found for wallet ${wallet.id}`);
      return;
    }

    const requiredConfirmations = REQUIRED_CONFIRMATIONS[wallet.chain];
    const effectiveRequired =
      wallet.chain === 'bitcoin' && tx.isRbfEnabled
        ? Math.max(requiredConfirmations, 3)
        : requiredConfirmations;

    // Update confirmations count
    await walletService.updateConfirmations(wallet.id, tx.confirmations);

    if (tx.confirmations >= effectiveRequired) {
      // Confirmed!
      try {
        const updatedWallet = await walletService.markDepositConfirmed(
          wallet.id,
          tx.confirmations
        );

        if (!updatedWallet) {
          console.warn(`[DepositWatcher] Failed to confirm deposit for wallet ${wallet.id}`);
          return;
        }

        console.log(
          `[DepositWatcher] Deposit confirmed for wallet ${wallet.id}: ` +
            `${tx.confirmations} confirmations`
        );

        // Send confirmation webhook (non-blocking)
        sendWebhook(updatedWallet, 'deposit.confirmed').catch((err) => {
          console.error(`[DepositWatcher] Failed to send confirm webhook for wallet ${wallet.id}:`, err.message);
        });

        // Trigger sweeper if sweep address is configured
        const webhookConfig = await getWebhookConfig(wallet.apiKeyId);
        if (webhookConfig?.sweepAddress) {
          const sweeper = getSweeperService();
          if (sweeper?.isEnabled()) {
            sweeper.sweep({
              sessionId: wallet.id,
              chain: wallet.hdChain as HDChain,
              network: wallet.network as Network,
              fromAddress: wallet.depositAddress,
              derivationIndex: wallet.derivationIndex,
              amount: (wallet.amount || tx.amountDecimal).toString(),
              cryptoCurrency: wallet.cryptoCurrency as CryptoCurrency,
              tokenContract: tx.tokenAddress,
              toAddress: webhookConfig.sweepAddress, // Sweep to developer's address
            }).then(async (result) => {
              if (result.success && result.txHash) {
                console.log(`[DepositWatcher] Sweep initiated for wallet ${wallet.id}: ${result.txHash}`);
                // Mark as swept
                const sweptWallet = await walletService.markSwept(wallet.id, result.txHash);
                if (sweptWallet) {
                  sendWebhook(sweptWallet, 'sweep.completed').catch((err) => {
                    console.error(`[DepositWatcher] Failed to send sweep webhook:`, err.message);
                  });
                }
              } else {
                console.warn(`[DepositWatcher] Sweep failed for wallet ${wallet.id}: ${result.error}`);
              }
            }).catch((err) => {
              console.error(`[DepositWatcher] Sweep error for wallet ${wallet.id}:`, err.message);
            });
          }
        }

        // Stop watching this wallet
        this.unwatchWallet(wallet.id);
      } catch (error) {
        console.error(`[DepositWatcher] Error confirming wallet deposit:`, error);
      }
    }
  }

  // ===========================================================================
  // SESSION CHECKING (existing functionality)
  // ===========================================================================

  /**
   * Check a specific session for deposits.
   */
  private async checkSession(sessionId: string): Promise<void> {
    const watch = this.activeWatches.get(sessionId);
    if (!watch) return;

    const { session } = watch;
    watch.lastCheck = new Date();

    // Check if session has expired
    if (session.status === 'pending' && new Date() > session.expiresAt) {
      this.emitEvent({
        type: 'session_expired',
        chain: session.chain,
        sessionId: session.id,
        timestamp: new Date(),
      });
      this.unwatchSession(sessionId);
      return;
    }

    const adapter = this.adapters.get(session.chain);
    if (!adapter) return;

    const txStore = getProcessedTxStore();

    try {
      if (session.status === 'pending') {
        // Look for new deposits
        await this.checkForDeposit(session, adapter);
      } else if (session.status === 'confirming' && session.txHash) {
        // Track confirmations
        await this.checkConfirmations(session, adapter);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emitEvent({
        type: 'api_error',
        chain: session.chain,
        sessionId: session.id,
        details: { error: errorMessage },
        timestamp: new Date(),
      });
    }
  }

  /**
   * Check for new deposits to a pending session.
   */
  private async checkForDeposit(
    session: WatchedSession,
    adapter: ChainAdapter
  ): Promise<void> {
    const txStore = getProcessedTxStore();
    const tokenAddress = this.getTokenAddress(session.network, session.cryptoCurrency);

    const transactions = await adapter.getTransactions(session.depositAddress, {
      tokenAddress,
      limit: 10,
    });

    const candidates = rankDepositCandidates(
      await this.getEligibleDeposits(session, transactions),
      session.expectedAmount,
      this.config.amountTolerance
    );

    for (const tx of candidates) {
      // Claim before marking so the same tx can never fund two sessions
      if (!(await txStore.claimDeposit(tx.txHash, session.id, session.chain))) {
        continue;
      }

      // Check amount match
      const amountMatch = this.checkAmountMatch(tx.amountDecimal, session.expectedAmount);

      if (amountMatch === 'underpaid') {
        const event: WatcherEvent = {
          type: 'underpaid_deposit',
          chain: session.chain,
          sessionId: session.id,
          txHash: tx.txHash,
          details: {
            expected: session.expectedAmount,
            received: tx.amountDecimal,
            shortfall: session.expectedAmount - tx.amountDecimal,
          },
          timestamp: new Date(),
        };
        this.emitEvent(event);
        await txStore.logFraudEvent(event);
      }

      // Deposit detected!
      try {
        await sessionManager.markDeposit(session.id, tx.txHash, tx.amountDecimal);
        await sessionManager.updateConfirmations(session.id, tx.confirmations);

        sendPaymentWebhook(session.id, 'payment.confirming').catch(() => {});

        // Update session state for confirmation tracking
        const watch = this.activeWatches.get(session.id);
        if (watch) {
          watch.session = {
            ...session,
            status: 'confirming',
            txHash: tx.txHash,
            receivedAmount: tx.amountDecimal,
          };
        }

        this.emitEvent({
          type: 'deposit_detected',
          chain: session.chain,
          sessionId: session.id,
          txHash: tx.txHash,
          details: {
            expected: session.expectedAmount,
            received: tx.amountDecimal,
            amountMatch,
            confirmations: tx.confirmations,
            isRbfEnabled: tx.isRbfEnabled,
          },
          timestamp: new Date(),
        });

        console.log(
          `[DepositWatcher] Deposit detected for session ${session.id.slice(0, 8)}...: ` +
            `${tx.amountDecimal} ${session.cryptoCurrency}`
        );

        return; // Found a match, stop checking
      } catch (error) {
        console.error(`[DepositWatcher] Error marking deposit:`, error);
        await txStore.releaseDepositClaim(tx.txHash, session.id).catch(() => {});
      }
    }
  }

  /**
   * Transactions to this session's address that could be this session's payment:
   * valid, mined inside the payment window, and not already claimed by another
   * session. Invalid in-window txs are reported as security events.
   */
  private async getEligibleDeposits(
    session: WatchedSession,
    transactions: ChainTransaction[],
    excludeTxHash?: string
  ): Promise<ChainTransaction[]> {
    const txStore = getProcessedTxStore();
    const eligible: ChainTransaction[] = [];

    for (const tx of transactions) {
      if (tx.txHash === excludeTxHash) continue;
      if (!isWithinPaymentWindow(tx, session.watchFrom)) continue;

      const claim = await txStore.getProcessed(tx.txHash, 'mark_deposit');
      if (claim && claim.sessionId !== session.id) continue;

      const validation = this.validateTransaction(tx, session);
      if (!validation.valid) {
        await this.handleInvalidTransaction(tx, session, validation);
        continue;
      }

      eligible.push(tx);
    }

    return eligible;
  }

  /**
   * Check confirmations for a confirming session.
   */
  private async checkConfirmations(
    session: WatchedSession,
    adapter: ChainAdapter
  ): Promise<void> {
    if (!session.txHash) return;

    const txStore = getProcessedTxStore();

    // Skip if already confirmed
    if (await txStore.isProcessed(session.txHash, 'confirm_deposit')) {
      this.unwatchSession(session.id);
      return;
    }

    const tokenAddress = this.getTokenAddress(session.network, session.cryptoCurrency);
    let tx = await adapter.getTransaction(session.txHash, {
      address: session.depositAddress,
      tokenAddress,
    });

    if (!tx) {
      const replacement = await this.findReplacementDeposit(session, adapter);
      if (replacement) {
        await sessionManager.replaceDepositTx(
          session.id,
          replacement.txHash,
          replacement.amountDecimal,
          replacement.confirmations
        );

        const watch = this.activeWatches.get(session.id);
        if (watch) {
          watch.session = {
            ...session,
            txHash: replacement.txHash,
            receivedAmount: replacement.amountDecimal,
          };
        }

        tx = replacement;
      } else {
        // Transaction not found - possible reorg
        const event: WatcherEvent = {
          type: 'reorg_detected',
          chain: session.chain,
          sessionId: session.id,
          txHash: session.txHash,
          timestamp: new Date(),
        };
        this.emitEvent(event);
        await txStore.logFraudEvent(event);
        console.warn(
          `[DepositWatcher] Possible reorg: TX ${session.txHash.slice(0, 12)}... not found`
        );
        return;
      }
    }

    const validation = this.validateTransaction(tx, session);
    if (!validation.valid) {
      await this.handleInvalidTransaction(tx, session, validation);
      return;
    }

    const amountMatch = this.checkAmountMatch(tx.amountDecimal, session.expectedAmount);
    if (amountMatch === 'underpaid') {
      const event: WatcherEvent = {
        type: 'underpaid_deposit',
        chain: session.chain,
        sessionId: session.id,
        txHash: tx.txHash,
        details: {
          expected: session.expectedAmount,
          received: tx.amountDecimal,
          shortfall: session.expectedAmount - tx.amountDecimal,
        },
        timestamp: new Date(),
      };
      this.emitEvent(event);
      await txStore.logFraudEvent(event);
    }

    // Check for RBF replacement (Bitcoin)
    if (tx.replacedByTxHash) {
      const event: WatcherEvent = {
        type: 'rbf_replacement',
        chain: session.chain,
        sessionId: session.id,
        txHash: session.txHash,
        details: { replacedBy: tx.replacedByTxHash },
        timestamp: new Date(),
      };
      this.emitEvent(event);
      await txStore.logFraudEvent(event);
      return;
    }

    const baseConfirmations =
      session.confirmationThresholds?.[session.chain] ?? REQUIRED_CONFIRMATIONS[session.chain];
    // Require more confirmations for RBF-enabled Bitcoin transactions
    const effectiveRequired =
      session.chain === 'bitcoin' && tx.isRbfEnabled
        ? Math.max(baseConfirmations, 3)
        : baseConfirmations;

    await sessionManager.updateConfirmations(session.id, tx.confirmations);

    if (tx.confirmations >= effectiveRequired) {
      // Confirmed!
      try {
        const confirmedSession = await sessionManager.confirmDeposit(session.id, tx.confirmations);
        await legacySyncService.syncToLegacy(confirmedSession);

        sendPaymentWebhook(session.id, 'payment.confirmed').catch(() => {});

        await txStore.markProcessed({
          txHash: tx.txHash,
          sessionId: session.id,
          chain: session.chain,
          action: 'confirm_deposit',
          confirmations: tx.confirmations,
          processedAt: new Date(),
        });

        this.emitEvent({
          type: 'deposit_confirmed',
          chain: session.chain,
          sessionId: session.id,
          txHash: tx.txHash,
          details: {
            confirmations: tx.confirmations,
            required: effectiveRequired,
          },
          timestamp: new Date(),
        });

        console.log(
          `[DepositWatcher] Deposit confirmed for session ${session.id.slice(0, 8)}...: ` +
            `${tx.confirmations} confirmations`
        );

        // Trigger sweeper for HD wallet sessions (non-blocking)
        if (session.derivationIndex !== undefined && session.hdChain) {
          const sweeper = getSweeperService();
          if (sweeper?.isEnabled()) {
            sweeper.sweep({
              sessionId: session.id,
              chain: session.hdChain,
              network: session.network,
              fromAddress: session.depositAddress,
              derivationIndex: session.derivationIndex,
              amount: (
                this.activeWatches.get(session.id)?.session.receivedAmount ??
                session.receivedAmount ??
                tx.amountDecimal
              ).toString(),
              cryptoCurrency: session.cryptoCurrency,
              tokenContract: tx.tokenAddress,
              fundingWalletIndex: session.fundingWalletIndex,
              toAddress: session.toAddress,
            }).then(result => {
              if (result.success) {
                console.log(`[DepositWatcher] Sweep initiated for session ${session.id.slice(0, 8)}...: ${result.txHash}`);
              } else {
                console.warn(`[DepositWatcher] Sweep failed for session ${session.id.slice(0, 8)}...: ${result.error}`);
              }
            }).catch(err => {
              console.error(`[DepositWatcher] Sweep error for session ${session.id.slice(0, 8)}...:`, err.message);
            });
          }
        }

        // Auto-trigger settlement for transfer and request types.
        // Gifts defer settlement until the recipient claims via POST /payments/gifts/:ref/claim/confirm.
        if (session.type === 'transfer' || session.type === 'request') {
          settlementService.settleSession(session.id).catch(err =>
            console.error(`[DepositWatcher] Settlement error for session ${session.id.slice(0, 8)}...:`, err.message)
          );
        }

        // Stop watching this session
        this.unwatchSession(session.id);
      } catch (error) {
        console.error(`[DepositWatcher] Error confirming deposit:`, error);
      }
    }
  }

  /**
   * If the originally detected tx can no longer be fetched, look for the payment
   * that replaced it. Only Bitcoin RBF can legitimately swap a session's funding
   * tx; on other chains a missing tx is explorer/index lag, and falling back to
   * "another recent tx" would credit this session with someone else's payment.
   */
  private async findReplacementDeposit(
    session: WatchedSession,
    adapter: ChainAdapter
  ): Promise<ChainTransaction | null> {
    if (session.chain !== 'bitcoin') return null;

    const txStore = getProcessedTxStore();
    const tokenAddress = this.getTokenAddress(session.network, session.cryptoCurrency);
    const transactions = await adapter.getTransactions(session.depositAddress, {
      tokenAddress,
      limit: 10,
    });

    const candidates = rankDepositCandidates(
      await this.getEligibleDeposits(session, transactions, session.txHash),
      session.expectedAmount,
      this.config.amountTolerance
    );

    for (const candidate of candidates) {
      if (!(await txStore.claimDeposit(candidate.txHash, session.id, session.chain))) {
        continue;
      }

      const amountMatch = this.checkAmountMatch(candidate.amountDecimal, session.expectedAmount);

      this.emitEvent({
        type: session.chain === 'bitcoin' ? 'rbf_replacement' : 'deposit_detected',
        chain: session.chain,
        sessionId: session.id,
        txHash: candidate.txHash,
        details: {
          replacedTxHash: session.txHash,
          received: candidate.amountDecimal,
          confirmations: candidate.confirmations,
          amountMatch,
        },
        timestamp: new Date(),
      });

      return candidate;
    }

    return null;
  }

  /**
   * Handle invalid transaction (log security events).
   */
  private async handleInvalidTransaction(
    tx: ChainTransaction,
    session: WatchedSession,
    validation: TransactionValidationResult
  ): Promise<void> {
    const txStore = getProcessedTxStore();

    if (validation.reason === 'unverified_token_contract') {
      const event: WatcherEvent = {
        type: 'fake_token_attempt',
        chain: session.chain,
        sessionId: session.id,
        txHash: tx.txHash,
        details: {
          expectedToken: this.getTokenAddress(session.network, session.cryptoCurrency),
          receivedToken: tx.tokenAddress,
        },
        timestamp: new Date(),
      };
      this.emitEvent(event);
      await txStore.logFraudEvent(event);
    } else if (validation.reason === 'dust_amount') {
      this.emitEvent({
        type: 'dust_deposit_ignored',
        chain: session.chain,
        sessionId: session.id,
        txHash: tx.txHash,
        details: { amount: tx.amountDecimal },
        timestamp: new Date(),
      });
    }
  }

  /**
   * Clean up expired watches.
   */
  private cleanupExpiredWatches(): void {
    const now = new Date();

    // Clean up expired sessions
    for (const [sessionId, watch] of this.activeWatches) {
      if (watch.session.status === 'pending' && now > watch.session.expiresAt) {
        this.emitEvent({
          type: 'session_expired',
          chain: watch.session.chain,
          sessionId,
          timestamp: now,
        });
        this.unwatchSession(sessionId);
      }
    }

    // Clean up expired wallets
    for (const [walletId, watch] of this.activeWalletWatches) {
      if (watch.wallet.expiresAt && now > watch.wallet.expiresAt) {
        this.unwatchWallet(walletId);
      }
    }

    // Also expire wallets in database
    walletService.expireOldWallets().catch((err) => {
      console.error('[DepositWatcher] Error expiring old wallets:', err.message);
    });

    // Flip stale payment sessions (past expiresAt, never got a deposit) to 'expired' in the DB
    sessionManager.expireStale().catch((err) => {
      console.error('[DepositWatcher] Error expiring stale payment sessions:', err.message);
    });
  }

  /**
   * Validate a transaction before processing.
   */
  private validateTransaction(
    tx: ChainTransaction,
    session: WatchedSession
  ): TransactionValidationResult {
    // 1. Non-BTC deposits must have at least 1 confirmation. BTC can be
    // detected at zero-conf, but confirmation/settlement is still gated below.
    if (session.chain !== 'bitcoin' && tx.confirmations < 1) {
      return { valid: false, reason: 'zero_confirmation' };
    }

    if (tx.status === 'failed') {
      return { valid: false, reason: 'failed_transaction' };
    }

    // 2. Check dust threshold
    const dustThreshold = DUST_THRESHOLDS[session.chain];
    if (tx.amountDecimal < dustThreshold) {
      return { valid: false, reason: 'dust_amount' };
    }

    // 3. Verify token contract address (for token transfers)
    if (tx.tokenAddress) {
      const expectedToken = this.getTokenAddress(session.network, session.cryptoCurrency);
      if (!expectedToken || tx.tokenAddress.toLowerCase() !== expectedToken.toLowerCase()) {
        return { valid: false, reason: 'unverified_token_contract' };
      }
    }

    return { valid: true };
  }

  /**
   * Check if received amount matches expected amount within tolerance.
   */
  private checkAmountMatch(received: number, expected: number): AmountMatchResult {
    return checkAmountMatch(received, expected, this.config.amountTolerance);
  }

  /**
   * Get token contract address for token transfers.
   */
  private getTokenAddress(network: Network, crypto: CryptoCurrency): string | undefined {
    // USDC is a token only on Solana here: EVM USDC sessions are rejected by
    // the session manager, so they never reach the watcher.
    if (crypto !== 'USDT' && !(crypto === 'USDC' && network === 'solana')) return undefined;
    const chain = NETWORK_TO_WATCHABLE_CHAIN[network];
    return VERIFIED_TOKENS[chain]?.[crypto];
  }

  /**
   * Emit a watcher event.
   */
  private emitEvent(event: WatcherEvent): void {
    this.emit('watcher_event', event);
  }

  /**
   * Check if watcher is running.
   */
  isActive(): boolean {
    return this.isRunning;
  }

  /**
   * Get enabled chains.
   */
  getEnabledChains(): WatchableChain[] {
    return Array.from(this.adapters.keys());
  }

  /**
   * Get number of active watches.
   */
  getActiveWatchCount(): number {
    return this.activeWatches.size;
  }

  /**
   * Get active session IDs being watched.
   */
  getActiveSessionIds(): string[] {
    return Array.from(this.activeWatches.keys());
  }

  /**
   * Get number of active wallet watches.
   */
  getActiveWalletWatchCount(): number {
    return this.activeWalletWatches.size;
  }

  /**
   * Get active wallet IDs being watched.
   */
  getActiveWalletIds(): string[] {
    return Array.from(this.activeWalletWatches.keys());
  }

  /**
   * Check if a wallet is being watched.
   */
  isWatchingWallet(walletId: string): boolean {
    return this.activeWalletWatches.has(walletId);
  }
}

// =============================================================================
// SINGLETON
// =============================================================================

let watcherInstance: DepositWatcher | null = null;

/**
 * Create or get the deposit watcher instance.
 */
export function createDepositWatcher(config: WatcherConfig): DepositWatcher {
  if (watcherInstance) {
    return watcherInstance;
  }
  watcherInstance = new DepositWatcher(config);
  return watcherInstance;
}

/**
 * Get the existing watcher instance.
 */
export function getDepositWatcher(): DepositWatcher | null {
  return watcherInstance;
}

/**
 * Stop and clear the watcher instance.
 */
export async function stopDepositWatcher(): Promise<void> {
  if (watcherInstance) {
    await watcherInstance.stop();
    watcherInstance = null;
  }
}
