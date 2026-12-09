import { describe, it, expect } from 'vitest';
import { assertPaymentAvailable, unavailableLabel } from '../../src/services/payment-engine/availability';
import { NetworkUnavailableError } from '../../src/services/payment-engine/errors';

const unpaidNoWhatsapp = { etherscanPaid: false, whatsappSettlementEnabled: false };
const unpaidWhatsapp = { etherscanPaid: false, whatsappSettlementEnabled: true };
const allOn = { etherscanPaid: true, whatsappSettlementEnabled: true };

function refusal(fn: () => void): NetworkUnavailableError {
  try {
    fn();
  } catch (err) {
    if (err instanceof NetworkUnavailableError) return err;
    throw err;
  }
  throw new Error('expected NetworkUnavailableError');
}

describe('payment availability', () => {
  it('blocks every Ethereum and BSC asset while Etherscan is unpaid', () => {
    for (const [crypto, network, label] of [
      ['ETH', 'ethereum', 'Ethereum'],
      ['USDT', 'erc20', 'Ethereum'],
      ['BNB', 'bsc', 'BNB Smart Chain'],
      ['USDT', 'bep20', 'BNB Smart Chain'],
    ] as const) {
      expect(unavailableLabel(crypto, network, 'hd', unpaidNoWhatsapp)).toBe(label);
      expect(unavailableLabel(crypto, network, 'hd', allOn)).toBeNull();
    }
  });

  it('suggests only Tron when WhatsApp is not set up and BTC is merchant-collected', () => {
    const err = refusal(() => assertPaymentAvailable('BNB', 'bsc', { BTC: 'merchant' }, unpaidNoWhatsapp));
    expect(err.code).toBe('NETWORK_UNAVAILABLE');
    expect(err.statusCode).toBe(503);
    expect(err.message).toBe('BNB Smart Chain payments are temporarily unavailable. Please pay with TRX or USDT on Tron.');
    expect(err.alternatives).toEqual([
      { crypto: 'TRX', network: 'tron' },
      { crypto: 'USDT', network: 'trc20' },
    ]);
  });

  it('suggests Tron or BTC once WhatsApp is set up', () => {
    const err = refusal(() => assertPaymentAvailable('ETH', 'ethereum', { BTC: 'merchant' }, unpaidWhatsapp));
    expect(err.message).toBe('Ethereum payments are temporarily unavailable. Please pay with TRX or USDT on Tron, or BTC.');
    expect(err.alternatives.map(a => a.crypto)).toEqual(['TRX', 'USDT', 'BTC']);
  });

  it('blocks merchant-mode BTC without WhatsApp, but not HD BTC', () => {
    const err = refusal(() => assertPaymentAvailable('BTC', 'bitcoin', { BTC: 'merchant' }, unpaidNoWhatsapp));
    expect(err.message).toBe('Bitcoin payments are temporarily unavailable. Please pay with TRX or USDT on Tron.');
    expect(() => assertPaymentAvailable('BTC', 'bitcoin', null, unpaidNoWhatsapp)).not.toThrow();
    expect(() => assertPaymentAvailable('BTC', 'bitcoin', { BTC: 'merchant' }, unpaidWhatsapp)).not.toThrow();
  });

  it('suggests HD BTC even without WhatsApp', () => {
    const err = refusal(() => assertPaymentAvailable('USDT', 'bep20', null, unpaidNoWhatsapp));
    expect(err.message).toContain('TRX or USDT on Tron, or BTC');
  });

  it('never blocks Tron or Solana', () => {
    for (const [crypto, network] of [['TRX', 'tron'], ['USDT', 'trc20'], ['SOL', 'solana'], ['USDC', 'solana']] as const) {
      expect(() => assertPaymentAvailable(crypto, network, null, unpaidNoWhatsapp)).not.toThrow();
    }
  });
});
