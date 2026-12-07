import { describe, expect, it } from 'vitest';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  deriveEd25519PrivateKey,
  solanaDerivation,
} from '../../src/services/payment-engine/hd-wallet/derivation/solana.derivation';
import { getDerivation } from '../../src/services/payment-engine/hd-wallet/derivation';
import { NETWORK_TO_HD_CHAIN } from '../../src/services/payment-engine/hd-wallet/types';
import { SOLANA_FEE_PAYER_PATH } from '../../src/services/payment-engine/hd-wallet/hd-wallet.service';
import { keypairFromHex } from '../../src/services/payment-engine/sweeper/chains/solana.sweeper';
import {
  isValidAddressForChain,
  isValidSolanaAddress,
  walletChainForNetwork,
} from '../../src/utils/address-validation';
import { parseSolanaDeposit } from '../../src/services/payment-engine/watcher/adapters/solana.adapter';
import { getAssociatedTokenAccount } from '../../src/services/payment-engine/solana';
import {
  resolveCollectionTarget,
  validateMerchantCollectionConfig,
} from '../../src/services/payment-engine/collection';
import { MerchantWalletNotConfiguredError } from '../../src/services/payment-engine/errors';
import { explorerTxUrl } from '../../src/services/payment-engine/settlement/merchant-settlement';
import { createPaymentSchema, fulfillRequestSchema } from '../../src/validation/payment.schemas';

// Reference addresses computed independently with ed25519-hd-key + tweetnacl
// (index 0 is the well-known Phantom address for this test mnemonic).
const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const SEED = mnemonicToSeedSync(MNEMONIC);
const EXPECTED = {
  0: 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk',
  1: 'Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb',
  7: '9h1cLBiraaUqM1CdJTaVaew1oQtgQUW24FZ8YdnLLgJY',
  feePayer: 'GKreMsHvt8A79VApjboYDq3J4ZCXSJRYYQk9BscMbi1H',
};

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJrFVKQ5ExXKspsSxGJUfV2B9ykTqDDqWdn';
const DEPOSIT = EXPECTED[0];
const SENDER = EXPECTED[1];

describe('Solana derivation (SLIP-10 ed25519)', () => {
  it('matches Phantom/Solflare addresses for m/44\'/501\'/i\'/0\'', () => {
    for (const index of [0, 1, 7] as const) {
      const km = solanaDerivation.derive(SEED, index);
      expect(km.address).toBe(EXPECTED[index]);
      expect(solanaDerivation.getDerivationPath(index)).toBe(`m/44'/501'/${index}'/0'`);
    }
  });

  it('is registered for the solana network', () => {
    expect(NETWORK_TO_HD_CHAIN.solana).toBe('solana');
    expect(getDerivation('solana').derive(SEED, 0).address).toBe(EXPECTED[0]);
  });

  it('private key round-trips to the same address via Keypair.fromSeed (what the sweeper signs with)', () => {
    const km = solanaDerivation.derive(SEED, 7);
    expect(keypairFromHex(km.privateKey).publicKey.toBase58()).toBe(EXPECTED[7]);
  });

  it('fee payer path is outside the deposit address space', () => {
    expect(SOLANA_FEE_PAYER_PATH).toBe("m/44'/501'/0'/1'");
    const key = deriveEd25519PrivateKey(SEED, SOLANA_FEE_PAYER_PATH);
    const address = keypairFromHex(Buffer.from(key).toString('hex')).publicKey.toBase58();
    expect(address).toBe(EXPECTED.feePayer);
    expect(Object.values(EXPECTED).filter((a) => a === address)).toHaveLength(1);
  });

  it('rejects non-hardened segments', () => {
    expect(() => deriveEd25519PrivateKey(SEED, "m/44'/501'/0/0")).toThrow(/hardened/);
  });
});

describe('Solana address validation', () => {
  it('accepts wallet addresses', () => {
    expect(isValidSolanaAddress(EXPECTED[0])).toBe(true);
    expect(isValidSolanaAddress(EXPECTED.feePayer)).toBe(true);
    expect(isValidAddressForChain('solana', EXPECTED[1])).toBe(true);
  });

  it('rejects token accounts / PDAs (off-curve - no wallet can sign for them)', () => {
    const ata = getAssociatedTokenAccount(EXPECTED[0], USDC);
    expect(isValidSolanaAddress(ata)).toBe(false);
  });

  it('rejects malformed input', () => {
    for (const bad of [
      '',
      ` ${EXPECTED[0]}`,
      EXPECTED[0].slice(0, 30),
      EXPECTED[0].replace('H', '0'), // 0 is not base58
      `1${EXPECTED[0]}`, // non-canonical / wrong length
      '0x742d35cc6634c0532925a3b844bc9e7595f3ea42',
      'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    ]) {
      expect(isValidSolanaAddress(bad), bad).toBe(false);
    }
  });

  it('maps the solana network to the solana wallet family', () => {
    expect(walletChainForNetwork('solana')).toBe('solana');
  });
});

/** Minimal jsonParsed transaction for parseSolanaDeposit. */
function parsedTx(opts: {
  keys: string[];
  pre?: number[];
  post?: number[];
  preToken?: any[];
  postToken?: any[];
  err?: unknown;
  slot?: number;
}): any {
  return {
    slot: opts.slot ?? 1000,
    blockTime: 1_800_000_000,
    meta: {
      err: opts.err ?? null,
      fee: 5000,
      preBalances: opts.pre ?? opts.keys.map(() => 0),
      postBalances: opts.post ?? opts.keys.map(() => 0),
      preTokenBalances: opts.preToken ?? [],
      postTokenBalances: opts.postToken ?? [],
    },
    transaction: {
      signatures: ['sig'],
      message: { accountKeys: opts.keys.map((k) => ({ pubkey: k, signer: false, writable: true })) },
    },
  };
}

const tokenBal = (accountIndex: number, mint: string, owner: string, amount: string) => ({
  accountIndex,
  mint,
  owner,
  uiTokenAmount: { amount, decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: '' },
});

describe('parseSolanaDeposit', () => {
  it('reads an incoming SOL transfer as the lamport increase', () => {
    const tx = parsedTx({
      keys: [SENDER, DEPOSIT, '11111111111111111111111111111111'],
      pre: [3_000_000_000, 0, 1],
      post: [1_499_995_000, 1_500_000_000, 1],
      slot: 990,
    });
    const deposit = parseSolanaDeposit(tx, 'sig1', DEPOSIT, 1000)!;
    expect(deposit.amount).toBe('1500000000');
    expect(deposit.amountDecimal).toBe(1.5);
    expect(deposit.from).toBe(SENDER);
    expect(deposit.to).toBe(DEPOSIT);
    expect(deposit.confirmations).toBe(11);
    expect(deposit.status).toBe('confirmed');
    expect(deposit.tokenAddress).toBeUndefined();
  });

  it('ignores outgoing SOL (our own sweep) and txs that do not touch the address', () => {
    const sweep = parsedTx({ keys: [DEPOSIT, SENDER], pre: [1_500_000_000, 0], post: [0, 1_499_995_000] });
    expect(parseSolanaDeposit(sweep, 's', DEPOSIT, 1000)).toBeNull();
    const unrelated = parsedTx({ keys: [SENDER, EXPECTED[7]], pre: [10, 0], post: [5, 5] });
    expect(parseSolanaDeposit(unrelated, 's', DEPOSIT, 1000)).toBeNull();
  });

  it('reads an SPL deposit as the owner\'s token balance increase for the mint', () => {
    const tx = parsedTx({
      keys: [SENDER, 'srcAta', 'dstAta'],
      preToken: [tokenBal(1, USDC, SENDER, '50000000'), tokenBal(2, USDC, DEPOSIT, '0')],
      postToken: [tokenBal(1, USDC, SENDER, '25000000'), tokenBal(2, USDC, DEPOSIT, '25000000')],
    });
    const deposit = parseSolanaDeposit(tx, 'sig2', DEPOSIT, 1000, USDC)!;
    expect(deposit.amount).toBe('25000000');
    expect(deposit.amountDecimal).toBe(25);
    expect(deposit.tokenAddress).toBe(USDC);
    expect(deposit.from).toBe(SENDER);
  });

  it('counts a token account created in the same tx (no pre balance)', () => {
    const tx = parsedTx({
      keys: [SENDER, 'srcAta', 'dstAta'],
      preToken: [tokenBal(1, USDT, SENDER, '10000000')],
      postToken: [tokenBal(1, USDT, SENDER, '0'), tokenBal(2, USDT, DEPOSIT, '10000000')],
    });
    expect(parseSolanaDeposit(tx, 's', DEPOSIT, 1000, USDT)!.amountDecimal).toBe(10);
  });

  it('never counts a different mint (fake token protection)', () => {
    const fakeMint = EXPECTED[7];
    const tx = parsedTx({
      keys: [SENDER, 'srcAta', 'dstAta'],
      postToken: [tokenBal(2, fakeMint, DEPOSIT, '999000000')],
    });
    expect(parseSolanaDeposit(tx, 's', DEPOSIT, 1000, USDC)).toBeNull();
  });

  it('marks failed transactions so the watcher rejects them', () => {
    const tx = parsedTx({
      keys: [SENDER, DEPOSIT],
      pre: [2_000_000_000, 0],
      post: [1_000_000_000, 1_000_000_000],
      err: { InstructionError: [0, 'Custom'] },
    });
    expect(parseSolanaDeposit(tx, 's', DEPOSIT, 1000)!.status).toBe('failed');
  });
});

describe('Solana merchant collection', () => {
  const apiKey = (overrides: Record<string, unknown> = {}) =>
    ({
      collectionModes: { SOL: 'merchant', USDC: 'merchant', USDT: 'merchant' },
      parentWalletBitcoin: null,
      parentWalletEthereum: null,
      parentWalletTron: null,
      parentWalletSolana: EXPECTED[1],
      ...overrides,
    }) as any;

  it('collects SOL, USDC and USDT on Solana into the merchant Solana wallet', () => {
    for (const crypto of ['SOL', 'USDC', 'USDT'] as const) {
      expect(resolveCollectionTarget(apiKey(), crypto, 'solana')).toEqual({
        mode: 'merchant',
        address: EXPECTED[1],
        chain: 'solana',
      });
    }
  });

  it('does not fall back to HD when the Solana wallet is missing', () => {
    expect(() => resolveCollectionTarget(apiKey({ parentWalletSolana: null }), 'SOL', 'solana')).toThrow(
      MerchantWalletNotConfiguredError
    );
  });

  it('rejects an off-curve Solana wallet', () => {
    const problems = validateMerchantCollectionConfig({
      collectionModes: { SOL: 'merchant' },
      wallets: { bitcoin: null, ethereum: null, tron: null, solana: getAssociatedTokenAccount(EXPECTED[0], USDC) },
      whatsappPhone: '+2348012345678',
    });
    expect(problems.join('\n')).toMatch(/parentWalletSolana/);
  });
});

describe('Solana explorer link', () => {
  it('links to Solscan', () => {
    expect(explorerTxUrl('solana', 'abc')).toBe('https://solscan.io/tx/abc');
  });
});

describe('Solana payment validation', () => {
  const transfer = (crypto: string, network: string) => ({
    type: 'transfer',
    fiatAmount: 10000,
    fiatCurrency: 'NGN',
    crypto,
    network,
    chargeFrom: 'crypto',
    payer: { chatId: '123' },
    receiver: { bankCode: '044', accountNumber: '0123456789' },
  });

  it('accepts SOL, USDC and USDT on solana', () => {
    for (const crypto of ['SOL', 'USDC', 'USDT']) {
      const result = createPaymentSchema.safeParse(transfer(crypto, 'solana'));
      expect(result.success, `${crypto}: ${JSON.stringify(!result.success && result.error.issues)}`).toBe(true);
    }
    expect(fulfillRequestSchema.safeParse({ payer: { chatId: '1' }, crypto: 'SOL', network: 'solana' }).success).toBe(true);
  });

  it('rejects SOL off solana and BTC on solana', () => {
    expect(createPaymentSchema.safeParse(transfer('SOL', 'ethereum')).success).toBe(false);
    expect(createPaymentSchema.safeParse(transfer('BTC', 'solana')).success).toBe(false);
  });
});
