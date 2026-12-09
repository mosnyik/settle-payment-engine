/**
 * Which assets can be paid with right now. Some are switched off by
 * operational state rather than by validation:
 *
 * - Ethereum and BSC (every asset on them) while Etherscan is on the free
 *   plan (ETHERSCAN_PAID unset): the deposit watcher reads both through
 *   Etherscan, and the free plan has dropped BSC, so deposits would go unseen.
 * - BTC in merchant collection mode while WhatsApp settlement is not set up
 *   (WHATSAPP_SETTLEMENT_ENABLED): the merchant could not be told to pay out.
 *
 * A refused payment gets NetworkUnavailableError listing what does work:
 * always Tron, plus BTC when it is open for this merchant.
 */

import { config } from '../../config';
import { CollectionMode, getCollectionMode } from './collection';
import { NetworkUnavailableError, PaymentAlternative } from './errors';
import { CryptoCurrency, Network } from './types';

const ETHERSCAN_NETWORKS: Partial<Record<Network, string>> = {
  ethereum: 'Ethereum',
  erc20: 'Ethereum',
  bsc: 'BNB Smart Chain',
  bep20: 'BNB Smart Chain',
};

/** Offered in this order, when open. */
const ALTERNATIVES: PaymentAlternative[] = [
  { crypto: 'TRX', network: 'tron' },
  { crypto: 'USDT', network: 'trc20' },
  { crypto: 'BTC', network: 'bitcoin' },
];

export interface AvailabilitySettings {
  etherscanPaid: boolean;
  whatsappSettlementEnabled: boolean;
}

function currentSettings(): AvailabilitySettings {
  return {
    etherscanPaid: config.watcher.etherscanPaid,
    whatsappSettlementEnabled: config.settlement.merchantCollection.whatsapp.enabled,
  };
}

/** Why (crypto, network) can't be paid with now, as the name shown to the payer; null if it can. */
export function unavailableLabel(
  crypto: string,
  network: string,
  collectionMode: CollectionMode,
  settings: AvailabilitySettings = currentSettings()
): string | null {
  const etherscanNetwork = ETHERSCAN_NETWORKS[network as Network];
  if (etherscanNetwork && !settings.etherscanPaid) return etherscanNetwork;
  if (crypto === 'BTC' && collectionMode === 'merchant' && !settings.whatsappSettlementEnabled) return 'Bitcoin';
  return null;
}

function describe(alternatives: PaymentAlternative[]): string {
  const tron = alternatives.some(a => a.network === 'tron' || a.network === 'trc20');
  const btc = alternatives.some(a => a.crypto === 'BTC');
  if (tron && btc) return 'TRX or USDT on Tron, or BTC';
  if (tron) return 'TRX or USDT on Tron';
  if (btc) return 'BTC';
  return '';
}

/**
 * Throw NetworkUnavailableError if (crypto, network) is switched off for this
 * merchant. collectionModes is the API key's per-asset setting (null: all HD).
 */
export function assertPaymentAvailable(
  crypto: CryptoCurrency,
  network: Network,
  collectionModes: Partial<Record<string, CollectionMode>> | null | undefined,
  settings: AvailabilitySettings = currentSettings()
): void {
  const label = unavailableLabel(crypto, network, getCollectionMode(collectionModes, crypto), settings);
  if (!label) return;

  const alternatives = ALTERNATIVES.filter(
    a => !unavailableLabel(a.crypto, a.network, getCollectionMode(collectionModes, a.crypto as CryptoCurrency), settings)
  );
  const instead = describe(alternatives);
  const message =
    `${label} payments are temporarily unavailable.` + (instead ? ` Please pay with ${instead}.` : '');

  throw new NetworkUnavailableError(message, crypto, network, alternatives);
}

/** Load the API key's collection modes and run assertPaymentAvailable. */
export async function assertPaymentAvailableForKey(
  apiKeyId: number | undefined,
  crypto: CryptoCurrency,
  network: Network
): Promise<void> {
  let modes: Partial<Record<string, CollectionMode>> | null = null;
  if (apiKeyId) {
    const { getApiKeyById } = await import('../../security/services/apiKey.service');
    modes = (await getApiKeyById(apiKeyId))?.collectionModes ?? null;
  }
  assertPaymentAvailable(crypto, network, modes);
}
