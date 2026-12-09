/**
 * Session Manager Tests
 *
 * Tests for the session lifecycle and state transitions.
 * Mocks all dependencies (rate, charges, wallet, repository).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionManager } from '@/services/payment-engine/session/session-manager';
import {
  DepositAddressInUseError,
  MerchantWalletNotConfiguredError,
  InvalidInputError,
  InvalidSessionStateError,
  SessionNotFoundError,
  UnsupportedCryptoNetworkError,
} from '@/services/payment-engine/errors';
import type { PaymentSession, CreatePaymentInput } from '@/services/payment-engine/types';

// ===========================================================================
// MOCKS
// ===========================================================================

// Mock rate service
vi.mock('@/services/payment-engine/rate', () => ({
  lockRate: vi.fn().mockResolvedValue({
    rate: 1600,
    assetPrice: 1,
    lockedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
  }),
  isRateLockValid: vi.fn().mockReturnValue(true),
}));

// Mock charge calculator
vi.mock('@/services/payment-engine/charges', () => ({
  calculateCharges: vi.fn().mockImplementation((
    fiatAmount: number,
    _crypto: string,
    _rateLock: unknown,
    _tiers: unknown,
    chargeFrom: 'fiat' | 'crypto' = 'crypto'
  ) => ({
    fiatCharge: 500,
    cryptoCharge: 0.3125,
    chargeUsd: 0.3125,
    tierName: 'basic',
    netFiatAmount: chargeFrom === 'fiat' ? fiatAmount - 500 : fiatAmount,
    totalCryptoAmount: chargeFrom === 'fiat' ? fiatAmount / 1600 : fiatAmount / 1600 + 0.3125,
    chargeFrom,
  })),
  calculateChargesFromCrypto: vi.fn().mockImplementation((cryptoAmount: number) => ({
    fiatCharge: 500,
    cryptoCharge: 0.3125,
    chargeUsd: 0.3125,
    tierName: 'basic',
    netFiatAmount: cryptoAmount * 1600 - 500,
    totalCryptoAmount: cryptoAmount,
    chargeFrom: 'crypto',
    derivedFiatAmount: cryptoAmount * 1600 - 500,
  })),
}));

// Mock wallet pool
vi.mock('@/services/payment-engine/wallet', () => ({
  assignWallet: vi.fn().mockResolvedValue({
    address: '0x742d35Cc6634C0532925a3b844Bc9e7595f3eA42',
    walletId: 1,
    assignedAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
  }),
  releaseWallet: vi.fn().mockResolvedValue(undefined),
}));

const hdWalletMock = vi.hoisted(() => ({
  service: null as null | {
    isEnabled: ReturnType<typeof vi.fn>;
    deriveNextAddress: ReturnType<typeof vi.fn>;
    linkAddressToSession: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/services/payment-engine/hd-wallet', () => ({
  getHDWalletService: vi.fn(() => hdWalletMock.service),
}));

const sessionOwnerServiceMock = vi.hoisted(() => ({
  getSessionOwnerChainWallet: vi.fn(),
  saveSessionOwnerChainWallet: vi.fn(),
}));

vi.mock('@/services/payment-engine/session-owner', () => ({
  sessionOwnerService: sessionOwnerServiceMock,
}));

// Per-asset collection mode (merchant wallet vs HD) - default HD
const collectionMock = vi.hoisted(() => ({
  resolveCollectionTargetForKey: vi.fn(),
}));

vi.mock('@/services/payment-engine/collection', () => ({
  resolveCollectionTargetForKey: collectionMock.resolveCollectionTargetForKey,
}));

// Availability rules (Etherscan plan, WhatsApp) are covered in availability.test.ts
vi.mock('@/services/payment-engine/availability', () => ({
  assertPaymentAvailableForKey: vi.fn().mockResolvedValue(undefined),
}));

// Mock ID generator
vi.mock('@/services/payment-engine/utils', () => ({
  generatePaymentIds: vi.fn().mockReturnValue({
    id: 'pay_test123456789012345678901',
    reference: '2S-TEST12',
  }),
}));

// ===========================================================================
// MOCK REPOSITORY
// ===========================================================================

function createMockRepository() {
  const sessions = new Map<string, PaymentSession>();

  return {
    create: vi.fn().mockImplementation(async (data) => {
      const session: PaymentSession = {
        ...data,
        status: 'pending',
        createdAt: new Date(),
      };
      sessions.set(data.id, session);
      return session;
    }),

    findById: vi.fn().mockImplementation(async (id) => {
      return sessions.get(id) || null;
    }),

    findByReference: vi.fn().mockImplementation(async (ref) => {
      for (const session of sessions.values()) {
        if (session.reference === ref) return session;
      }
      return null;
    }),

    findByStatus: vi.fn().mockResolvedValue([]),

    findActiveByDepositAddress: vi.fn().mockResolvedValue(null),

    findExpiredPending: vi.fn().mockResolvedValue([]),

    update: vi.fn().mockImplementation(async (id, data) => {
      const session = sessions.get(id);
      if (!session) throw new SessionNotFoundError(id);

      const updated = { ...session, ...data };
      sessions.set(id, updated);
      return updated;
    }),

    referenceExists: vi.fn().mockResolvedValue(false),

    // Helper for tests
    _sessions: sessions,
    _addSession: (session: PaymentSession) => sessions.set(session.id, session),
  };
}

// ===========================================================================
// TEST DATA
// ===========================================================================

const validInput: CreatePaymentInput = {
  type: 'transfer',
  fiatAmount: 50000,
  fiatCurrency: 'NGN',
  crypto: 'USDT',
  network: 'bep20',
  payer: {
    chatId: 'user123',
    phone: '08012345678',
  },
  receiver: {
    bankCode: '058',
    accountNumber: '1234567890',
    accountName: 'John Doe',
  },
};

function createMockSession(overrides: Partial<PaymentSession> = {}): PaymentSession {
  return {
    id: 'pay_test123456789012345678901',
    reference: '2S-TEST12',
    type: 'transfer',
    status: 'pending',
    fiatAmount: 50000,
    fiatCurrency: 'NGN',
    cryptoAmount: 31.5625,
    crypto: 'USDT',
    network: 'bep20',
    rate: 1600,
    assetPrice: 1,
    rateLockedAt: new Date(),
    chargeAmount: 500,
    chargeFrom: 'crypto',
    chargeCrypto: 0.3125,
    depositAddress: '0x742d35Cc6634C0532925a3b844Bc9e7595f3eA42',
    walletId: 1,
    payerChatId: 'user123',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    ...overrides,
  };
}

function enableHDWallet() {
  hdWalletMock.service = {
    isEnabled: vi.fn().mockReturnValue(true),
    deriveNextAddress: vi.fn().mockResolvedValue({
      address: '0xDerivedReceiverWallet',
      derivationIndex: 12,
      chain: 'ethereum',
    }),
    linkAddressToSession: vi.fn().mockResolvedValue(undefined),
  };

  return hdWalletMock.service;
}

// ===========================================================================
// TESTS
// ===========================================================================

describe('SessionManager', () => {
  let manager: SessionManager;
  let mockRepo: ReturnType<typeof createMockRepository>;

  beforeEach(() => {
    vi.clearAllMocks();
    hdWalletMock.service = null;
    sessionOwnerServiceMock.getSessionOwnerChainWallet.mockResolvedValue(null);
    sessionOwnerServiceMock.saveSessionOwnerChainWallet.mockResolvedValue(undefined);
    collectionMock.resolveCollectionTargetForKey.mockResolvedValue({ mode: 'hd' });
    mockRepo = createMockRepository();
    manager = new SessionManager(mockRepo as any);
  });

  // ===========================================================================
  // createSession
  // ===========================================================================

  describe('createSession', () => {
    it('creates only a tracking reference, without a gift claim code', async () => {
      const session = await manager.createSession({ ...validInput, type: 'gift', receiver: undefined });
      expect(session.reference).toBe('GP-TEST12');
      expect(session.giftId).toBeUndefined();
      expect(session.status).toBe('pending');
    });
    it('should create a session with valid input', async () => {
      const session = await manager.createSession(validInput);

      expect(session.id).toBe('pay_test123456789012345678901');
      expect(session.reference).toBe('2S-TEST12');
      expect(session.status).toBe('pending');
      expect(session.fiatAmount).toBe(50000);
      expect(session.crypto).toBe('USDT');
      expect(session.network).toBe('bep20');
    });

    it('should lock the rate', async () => {
      const { lockRate } = await import('@/services/payment-engine/rate');

      await manager.createSession(validInput);

      expect(lockRate).toHaveBeenCalledWith('USDT', 'NGN', expect.any(Number));
    });

    it('should calculate charges', async () => {
      const { calculateCharges } = await import('@/services/payment-engine/charges');

      await manager.createSession(validInput);

      expect(calculateCharges).toHaveBeenCalledWith(
        50000,
        'USDT',
        expect.objectContaining({ rate: 1600 }),
        undefined,
        'crypto'
      );
    });

    it('should assign a wallet', async () => {
      const { assignWallet } = await import('@/services/payment-engine/wallet');

      await manager.createSession(validInput);

      expect(assignWallet).toHaveBeenCalledWith('bep20', expect.any(Number));
    });

    it('should save session to repository', async () => {
      await manager.createSession(validInput);

      expect(mockRepo.create).toHaveBeenCalled();
    });

    it('should reuse an existing session owner chain wallet when HD wallet is enabled', async () => {
      const hdWallet = enableHDWallet();
      sessionOwnerServiceMock.getSessionOwnerChainWallet.mockResolvedValue({
        address: '0xReusableReceiverWallet',
        derivationIndex: 8,
        hdChain: 'ethereum',
      });

      await manager.createSession({ ...validInput, receiverId: 42, sessionOwnerId: 7 });

      expect(sessionOwnerServiceMock.getSessionOwnerChainWallet).toHaveBeenCalledWith(7, 'bep20');
      expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(
        '0xReusableReceiverWallet',
        'USDT',
        undefined
      );
      expect(hdWallet.deriveNextAddress).not.toHaveBeenCalled();
      expect(sessionOwnerServiceMock.saveSessionOwnerChainWallet).not.toHaveBeenCalled();
      expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        depositAddress: '0xReusableReceiverWallet',
        derivationIndex: 8,
        hdChain: 'ethereum',
        sessionOwnerId: 7,
      }));
    });

    it('should derive and save a session owner chain wallet when none exists', async () => {
      const hdWallet = enableHDWallet();

      await manager.createSession({ ...validInput, receiverId: 42, sessionOwnerId: 7 });

      expect(hdWallet.deriveNextAddress).toHaveBeenCalledWith('bep20');
      expect(sessionOwnerServiceMock.saveSessionOwnerChainWallet).toHaveBeenCalledWith(
        7,
        'bep20',
        {
          address: '0xDerivedReceiverWallet',
          derivationIndex: 12,
          hdChain: 'ethereum',
        }
      );
      expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({
        depositAddress: '0xDerivedReceiverWallet',
        derivationIndex: 12,
        hdChain: 'ethereum',
        sessionOwnerId: 7,
      }));
    });

    it('should reject a reused session owner wallet assigned to another active session for the same asset', async () => {
      enableHDWallet();
      sessionOwnerServiceMock.getSessionOwnerChainWallet.mockResolvedValue({
        address: '0xReusableReceiverWallet',
        derivationIndex: 8,
        hdChain: 'ethereum',
      });
      mockRepo.findActiveByDepositAddress.mockResolvedValue(createMockSession({
        id: 'pay_active',
        depositAddress: '0xReusableReceiverWallet',
      }));

      await expect(manager.createSession({ ...validInput, receiverId: 42, sessionOwnerId: 7 }))
        .rejects.toThrow(DepositAddressInUseError);
      expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(
        '0xReusableReceiverWallet',
        'USDT',
        undefined
      );
      expect(mockRepo.create).not.toHaveBeenCalled();
    });

    describe('merchant collection', () => {
      const merchantBtcWallet = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
      const btcInput: CreatePaymentInput = { ...validInput, crypto: 'BTC', network: 'bitcoin', apiKeyId: 9 };

      it('uses the merchant wallet as the deposit address, with no derivation (so no sweep)', async () => {
        const hdWallet = enableHDWallet();
        collectionMock.resolveCollectionTargetForKey.mockResolvedValue({
          mode: 'merchant',
          address: merchantBtcWallet,
          chain: 'bitcoin',
        });
        const { assignWallet } = await import('@/services/payment-engine/wallet');

        const session = await manager.createSession(btcInput);

        expect(collectionMock.resolveCollectionTargetForKey).toHaveBeenCalledWith(9, 'BTC', 'bitcoin');
        expect(session.depositAddress).toBe(merchantBtcWallet);
        expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({
          depositAddress: merchantBtcWallet,
          collectionMode: 'merchant',
          derivationIndex: undefined,
          hdChain: undefined,
          walletId: undefined,
        }));
        expect(hdWallet.deriveNextAddress).not.toHaveBeenCalled();
        expect(hdWallet.linkAddressToSession).not.toHaveBeenCalled();
        expect(assignWallet).not.toHaveBeenCalled();
      });

      it('rejects a second open session on the same merchant wallet and asset', async () => {
        collectionMock.resolveCollectionTargetForKey.mockResolvedValue({
          mode: 'merchant',
          address: merchantBtcWallet,
          chain: 'bitcoin',
        });
        mockRepo.findActiveByDepositAddress.mockResolvedValue(createMockSession({
          id: 'pay_active',
          crypto: 'BTC',
          depositAddress: merchantBtcWallet,
        }));

        await expect(manager.createSession(btcInput)).rejects.toThrow(DepositAddressInUseError);
        expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(merchantBtcWallet, 'BTC', undefined);
        expect(mockRepo.create).not.toHaveBeenCalled();
      });

      it('fails instead of falling back to HD when the merchant wallet is missing', async () => {
        const hdWallet = enableHDWallet();
        collectionMock.resolveCollectionTargetForKey.mockRejectedValue(
          new MerchantWalletNotConfiguredError('BTC', 'bitcoin', 'no Bitcoin mainnet wallet set for this merchant')
        );

        await expect(manager.createSession(btcInput)).rejects.toThrow(MerchantWalletNotConfiguredError);
        expect(hdWallet.deriveNextAddress).not.toHaveBeenCalled();
        expect(mockRepo.create).not.toHaveBeenCalled();
      });

      it('keeps HD collection for assets not in merchant mode', async () => {
        const hdWallet = enableHDWallet();

        await manager.createSession({ ...validInput, apiKeyId: 9 });

        expect(collectionMock.resolveCollectionTargetForKey).toHaveBeenCalledWith(9, 'USDT', 'bep20');
        expect(hdWallet.deriveNextAddress).toHaveBeenCalledWith('bep20');
        expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({
          depositAddress: '0xDerivedReceiverWallet',
          collectionMode: 'hd',
        }));
      });

      it('uses the merchant wallet when a request is fulfilled with a merchant-collected asset', async () => {
        const hdWallet = enableHDWallet();
        mockRepo._addSession(createMockSession({
          id: 'pay_request',
          type: 'request',
          status: 'created',
          crypto: undefined,
          network: undefined,
          depositAddress: undefined,
          walletId: undefined,
          apiKeyId: 9,
        }));
        collectionMock.resolveCollectionTargetForKey.mockResolvedValue({
          mode: 'merchant',
          address: merchantBtcWallet,
          chain: 'bitcoin',
        });

        const updated = await manager.fulfillRequest('pay_request', 'BTC', 'bitcoin');

        expect(collectionMock.resolveCollectionTargetForKey).toHaveBeenCalledWith(9, 'BTC', 'bitcoin');
        expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(merchantBtcWallet, 'BTC', 'pay_request');
        expect(updated.depositAddress).toBe(merchantBtcWallet);
        expect(updated.collectionMode).toBe('merchant');
        expect(updated.derivationIndex).toBeUndefined();
        expect(hdWallet.deriveNextAddress).not.toHaveBeenCalled();
      });
    });

    describe('input validation', () => {
      it('should throw InvalidInputError for missing type', async () => {
        const input = { ...validInput, type: undefined as any };

        await expect(manager.createSession(input)).rejects.toThrow(InvalidInputError);
      });

      it('should throw InvalidInputError for negative amount', async () => {
        const input = { ...validInput, fiatAmount: -100 };

        await expect(manager.createSession(input)).rejects.toThrow(InvalidInputError);
      });

      it('should throw InvalidInputError for zero amount', async () => {
        const input = { ...validInput, fiatAmount: 0 };

        await expect(manager.createSession(input)).rejects.toThrow(InvalidInputError);
      });

      it('should throw InvalidInputError for missing payer', async () => {
        const input = { ...validInput, payer: undefined as any };

        await expect(manager.createSession(input)).rejects.toThrow(InvalidInputError);
      });

      it('should throw InvalidInputError for missing receiver on transfer', async () => {
        const input = { ...validInput, receiver: undefined };

        await expect(manager.createSession(input)).rejects.toThrow(InvalidInputError);
      });

      it('should throw UnsupportedCryptoNetworkError for invalid combination', async () => {
        const input = { ...validInput, crypto: 'BTC' as const, network: 'tron' as const };

        await expect(manager.createSession(input)).rejects.toThrow(UnsupportedCryptoNetworkError);
      });
    });
  });

  // ===========================================================================
  // getSession
  // ===========================================================================

  describe('getSession', () => {
    it('should return session by ID', async () => {
      const mockSession = createMockSession();
      mockRepo._addSession(mockSession);

      const session = await manager.getSession(mockSession.id);

      expect(session.id).toBe(mockSession.id);
    });

    it('should throw SessionNotFoundError for non-existent ID', async () => {
      await expect(manager.getSession('pay_nonexistent')).rejects.toThrow(SessionNotFoundError);
    });
  });

  // ===========================================================================
  // getSessionByReference
  // ===========================================================================

  describe('getSessionByReference', () => {
    it('should return session by reference', async () => {
      const mockSession = createMockSession();
      mockRepo._addSession(mockSession);

      const session = await manager.getSessionByReference(mockSession.reference);

      expect(session.reference).toBe(mockSession.reference);
    });

    it('should throw SessionNotFoundError for non-existent reference', async () => {
      await expect(manager.getSessionByReference('2S-NOTFOUND')).rejects.toThrow(SessionNotFoundError);
    });
  });

  // ===========================================================================
  // State Transitions
  // ===========================================================================

  describe('state transitions', () => {
    describe('markDeposit', () => {
      it('should transition from pending to confirming', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 31.5);

        expect(updated.status).toBe('confirming');
        expect(updated.txHash).toBe('0xabc...');
        expect(updated.receivedAmount).toBe(31.5);
      });

      it('should preserve quoted payout when expected amount is received', async () => {
        const mockSession = createMockSession({ status: 'pending', fiatAmount: 50000 });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 31.5625);

        expect(updated.fiatAmount).toBe(50000);
        expect(updated.settledFiatAmount).toBe(50000);
        expect(updated.chargeAmount).toBe(500);
        expect(updated.transactionUsd).toBeCloseTo(31.25);
      });

      it('should update payout from actual received amount when underpaid', async () => {
        const mockSession = createMockSession({ status: 'pending', fiatAmount: 50000 });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 28);

        expect(updated.fiatAmount).toBe(50000);
        expect(updated.settledFiatAmount).toBe(44300);
        expect(updated.chargeAmount).toBe(500);
        expect(updated.transactionUsd).toBeCloseTo(27.6875);
      });

      it('should update payout from actual received amount when overpaid', async () => {
        const mockSession = createMockSession({ status: 'pending', fiatAmount: 50000 });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 40);

        expect(updated.fiatAmount).toBe(50000);
        expect(updated.settledFiatAmount).toBe(63500);
        expect(updated.chargeAmount).toBe(500);
        expect(updated.transactionUsd).toBeCloseTo(39.6875);
      });

      it('should deduct the charge from recalculated fiat when chargeFrom is fiat and underpaid', async () => {
        const mockSession = createMockSession({
          status: 'pending',
          fiatAmount: 49500,
          cryptoAmount: 31.25,
          chargeFrom: 'fiat',
        });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 28);

        expect(updated.fiatAmount).toBe(49500);
        expect(updated.settledFiatAmount).toBe(44300);
        expect(updated.chargeAmount).toBe(500);
        expect(updated.transactionUsd).toBeCloseTo(27.6875);
      });

      it('should deduct the charge from recalculated fiat when chargeFrom is fiat and overpaid', async () => {
        const mockSession = createMockSession({
          status: 'pending',
          fiatAmount: 49500,
          cryptoAmount: 31.25,
          chargeFrom: 'fiat',
        });
        mockRepo._addSession(mockSession);

        const updated = await manager.markDeposit(mockSession.id, '0xabc...', 40);

        expect(updated.fiatAmount).toBe(49500);
        expect(updated.settledFiatAmount).toBe(63500);
        expect(updated.chargeAmount).toBe(500);
        expect(updated.transactionUsd).toBeCloseTo(39.6875);
      });

      it('should throw for non-pending session', async () => {
        const mockSession = createMockSession({ status: 'confirmed' });
        mockRepo._addSession(mockSession);

        await expect(manager.markDeposit(mockSession.id, '0xabc...', 31.5))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });

    describe('confirmDeposit', () => {
      it('should transition from confirming to confirmed', async () => {
        const mockSession = createMockSession({ status: 'confirming' });
        mockRepo._addSession(mockSession);

        const updated = await manager.confirmDeposit(mockSession.id, 15);

        expect(updated.status).toBe('confirmed');
        expect(updated.confirmations).toBe(15);
        expect(updated.confirmedAt).toBeDefined();
      });

      it('should release the wallet', async () => {
        const mockSession = createMockSession({ status: 'confirming' });
        mockRepo._addSession(mockSession);
        const { releaseWallet } = await import('@/services/payment-engine/wallet');

        await manager.confirmDeposit(mockSession.id, 15);

        expect(releaseWallet).toHaveBeenCalledWith(mockSession.walletId, mockSession.network);
      });

      it('should throw for non-confirming session', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);

        await expect(manager.confirmDeposit(mockSession.id, 15))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });

    describe('markSettling', () => {
      it('should transition from confirmed to settling', async () => {
        const mockSession = createMockSession({ status: 'confirmed' });
        mockRepo._addSession(mockSession);

        const updated = await manager.markSettling(mockSession.id);

        expect(updated.status).toBe('settling');
      });
    });

    describe('markSettled', () => {
      it('should transition from settling to settled', async () => {
        const mockSession = createMockSession({ status: 'settling' });
        mockRepo._addSession(mockSession);

        const updated = await manager.markSettled(mockSession.id);

        expect(updated.status).toBe('settled');
        expect(updated.settledAt).toBeDefined();
      });

      it('should throw for non-settling session', async () => {
        const mockSession = createMockSession({ status: 'confirmed' });
        mockRepo._addSession(mockSession);

        await expect(manager.markSettled(mockSession.id))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });

    describe('expireSession', () => {
      it('should transition from pending to expired', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);

        const updated = await manager.expireSession(mockSession.id);

        expect(updated.status).toBe('expired');
      });

      it('should release the wallet', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);
        const { releaseWallet } = await import('@/services/payment-engine/wallet');

        await manager.expireSession(mockSession.id);

        expect(releaseWallet).toHaveBeenCalledWith(mockSession.walletId, mockSession.network);
      });

      it('should throw for non-pending session', async () => {
        const mockSession = createMockSession({ status: 'confirmed' });
        mockRepo._addSession(mockSession);

        await expect(manager.expireSession(mockSession.id))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });

    describe('cancelSession', () => {
      it('should cancel a pending non-expired session', async () => {
        const mockSession = createMockSession({
          status: 'pending',
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        });
        mockRepo._addSession(mockSession);

        const updated = await manager.cancelSession(mockSession.id);

        expect(updated.status).toBe('expired');
      });

      it('should not release a reusable HD wallet when cancelling', async () => {
        const mockSession = createMockSession({
          status: 'pending',
          derivationIndex: 0,
          hdChain: 'ethereum',
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        });
        mockRepo._addSession(mockSession);
        const { releaseWallet } = await import('@/services/payment-engine/wallet');

        await manager.cancelSession(mockSession.id);

        expect(releaseWallet).not.toHaveBeenCalled();
      });

      it('should reject an already expired pending session', async () => {
        const mockSession = createMockSession({
          status: 'pending',
          expiresAt: new Date(Date.now() - 60 * 1000),
        });
        mockRepo._addSession(mockSession);

        await expect(manager.cancelSession(mockSession.id))
          .rejects.toThrow(InvalidSessionStateError);
      });

      it('should reject a confirming session', async () => {
        const mockSession = createMockSession({ status: 'confirming' });
        mockRepo._addSession(mockSession);

        await expect(manager.cancelSession(mockSession.id))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });

    describe('failSession', () => {
      it('should transition from pending to failed', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);

        const updated = await manager.failSession(mockSession.id);

        expect(updated.status).toBe('failed');
      });

      it('should transition from confirming to failed', async () => {
        const mockSession = createMockSession({ status: 'confirming' });
        mockRepo._addSession(mockSession);

        const updated = await manager.failSession(mockSession.id);

        expect(updated.status).toBe('failed');
      });

      it('should release wallet when failing pending session', async () => {
        const mockSession = createMockSession({ status: 'pending' });
        mockRepo._addSession(mockSession);
        const { releaseWallet } = await import('@/services/payment-engine/wallet');

        await manager.failSession(mockSession.id);

        expect(releaseWallet).toHaveBeenCalled();
      });

      it('should throw for terminal states', async () => {
        const mockSession = createMockSession({ status: 'settled' });
        mockRepo._addSession(mockSession);

        await expect(manager.failSession(mockSession.id))
          .rejects.toThrow(InvalidSessionStateError);
      });
    });
  });

  // ===========================================================================
  // fulfillRequest
  // ===========================================================================

  describe('fulfillRequest', () => {
    it('should reuse an existing session owner chain wallet when fulfilling a request', async () => {
      const hdWallet = enableHDWallet();
      const requestSession = createMockSession({
        id: 'pay_request',
        reference: '2S-REQ123',
        type: 'request',
        status: 'created',
        crypto: undefined,
        network: undefined,
        cryptoAmount: undefined,
        depositAddress: undefined,
        walletId: undefined,
        derivationIndex: undefined,
        hdChain: undefined,
        receiverId: 42,
      });
      mockRepo._addSession(requestSession);
      sessionOwnerServiceMock.getSessionOwnerChainWallet.mockResolvedValue({
        address: '0xReusableReceiverWallet',
        derivationIndex: 8,
        hdChain: 'ethereum',
      });

      const updated = await manager.fulfillRequest(requestSession.id, 'USDT', 'bep20', 7);

      expect(sessionOwnerServiceMock.getSessionOwnerChainWallet).toHaveBeenCalledWith(7, 'bep20');
      expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(
        '0xReusableReceiverWallet',
        'USDT',
        requestSession.id
      );
      expect(hdWallet.deriveNextAddress).not.toHaveBeenCalled();
      expect(updated.depositAddress).toBe('0xReusableReceiverWallet');
      expect(updated.derivationIndex).toBe(8);
      expect(updated.hdChain).toBe('ethereum');
      expect(updated.status).toBe('pending');
      expect(updated.sessionOwnerId).toBe(7);
    });

    it('should derive and save a session owner chain wallet when fulfilling without one', async () => {
      const hdWallet = enableHDWallet();
      const requestSession = createMockSession({
        id: 'pay_request',
        type: 'request',
        status: 'created',
        crypto: undefined,
        network: undefined,
        cryptoAmount: undefined,
        depositAddress: undefined,
        walletId: undefined,
        derivationIndex: undefined,
        hdChain: undefined,
        receiverId: 42,
      });
      mockRepo._addSession(requestSession);

      const updated = await manager.fulfillRequest(requestSession.id, 'USDT', 'bep20', 7);

      expect(hdWallet.deriveNextAddress).toHaveBeenCalledWith('bep20');
      expect(sessionOwnerServiceMock.saveSessionOwnerChainWallet).toHaveBeenCalledWith(
        7,
        'bep20',
        {
          address: '0xDerivedReceiverWallet',
          derivationIndex: 12,
          hdChain: 'ethereum',
        }
      );
      expect(updated.depositAddress).toBe('0xDerivedReceiverWallet');
      expect(updated.derivationIndex).toBe(12);
      expect(updated.sessionOwnerId).toBe(7);
    });

    it('should reject request fulfillment when the reused session owner wallet has an active session for the same asset', async () => {
      enableHDWallet();
      const requestSession = createMockSession({
        id: 'pay_request',
        type: 'request',
        status: 'created',
        crypto: undefined,
        network: undefined,
        cryptoAmount: undefined,
        depositAddress: undefined,
        walletId: undefined,
        derivationIndex: undefined,
        hdChain: undefined,
        receiverId: 42,
      });
      mockRepo._addSession(requestSession);
      sessionOwnerServiceMock.getSessionOwnerChainWallet.mockResolvedValue({
        address: '0xReusableReceiverWallet',
        derivationIndex: 8,
        hdChain: 'ethereum',
      });
      mockRepo.findActiveByDepositAddress.mockResolvedValue(createMockSession({
        id: 'pay_active',
        depositAddress: '0xReusableReceiverWallet',
      }));

      await expect(manager.fulfillRequest(requestSession.id, 'USDT', 'bep20', 7))
        .rejects.toThrow(DepositAddressInUseError);
      expect(mockRepo.findActiveByDepositAddress).toHaveBeenCalledWith(
        '0xReusableReceiverWallet',
        'USDT',
        requestSession.id
      );
      expect(mockRepo.update).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Crypto/Network Validation
  // ===========================================================================

  describe('crypto/network validation', () => {
    it('should accept BTC on bitcoin', async () => {
      const input = { ...validInput, crypto: 'BTC' as const, network: 'bitcoin' as const };

      await expect(manager.createSession(input)).resolves.toBeDefined();
    });

    it('should accept USDT on erc20', async () => {
      const input = { ...validInput, crypto: 'USDT' as const, network: 'erc20' as const };

      await expect(manager.createSession(input)).resolves.toBeDefined();
    });

    it('should accept USDT on bep20', async () => {
      const input = { ...validInput, crypto: 'USDT' as const, network: 'bep20' as const };

      await expect(manager.createSession(input)).resolves.toBeDefined();
    });

    it('should accept USDT on trc20', async () => {
      const input = { ...validInput, crypto: 'USDT' as const, network: 'trc20' as const };

      await expect(manager.createSession(input)).resolves.toBeDefined();
    });

    it('should reject BTC on bep20', async () => {
      const input = { ...validInput, crypto: 'BTC' as const, network: 'bep20' as const };

      await expect(manager.createSession(input)).rejects.toThrow(UnsupportedCryptoNetworkError);
    });

    it('should reject ETH on bitcoin', async () => {
      const input = { ...validInput, crypto: 'ETH' as const, network: 'bitcoin' as const };

      await expect(manager.createSession(input)).rejects.toThrow(UnsupportedCryptoNetworkError);
    });
  });

  // ===========================================================================
  // Helper methods
  // ===========================================================================

  describe('helper methods', () => {
    describe('setPayerId', () => {
      it('should update payer ID', async () => {
        const mockSession = createMockSession();
        mockRepo._addSession(mockSession);

        const updated = await manager.setPayerId(mockSession.id, 123);

        expect(updated.payerId).toBe(123);
      });
    });

    describe('setReceiverId', () => {
      it('should update receiver ID', async () => {
        const mockSession = createMockSession();
        mockRepo._addSession(mockSession);

        const updated = await manager.setReceiverId(mockSession.id, 456);

        expect(updated.receiverId).toBe(456);
      });
    });

    describe('setCashback', () => {
      it('should set cashback amount', async () => {
        const mockSession = createMockSession();
        mockRepo._addSession(mockSession);

        const updated = await manager.setCashback(mockSession.id, 250);

        expect(updated.cashbackAmount).toBe(250);
      });
    });

    describe('creditCashback', () => {
      it('should mark cashback as credited', async () => {
        const mockSession = createMockSession({ cashbackAmount: 250 });
        mockRepo._addSession(mockSession);

        const updated = await manager.creditCashback(mockSession.id);

        expect(updated.cashbackCredited).toBe(true);
      });
    });
  });
});
