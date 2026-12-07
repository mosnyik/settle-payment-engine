/**
 * Solana Derivation
 *
 * Solana keys are ed25519, derived with SLIP-0010 (not BIP32): every path
 * segment is hardened, so there is no xpub and no public-only derivation.
 *
 * Path: m/44'/501'/{index}'/0' - the layout Phantom/Solflare/Backpack use, so a
 * derived address can be recovered in any of those wallets from the seed.
 *
 * privateKey in KeyMaterial is the 32-byte ed25519 seed (hex). Use
 * Keypair.fromSeed() to sign.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { PublicKey } from '@solana/web3.js';
import { ChainDerivation, KeyMaterial, DERIVATION_PATHS } from '../types';
import { isValidSolanaAddress } from '../../../../utils/address-validation';

const HARDENED_OFFSET = 0x80000000;
const ED25519_CURVE_KEY = new TextEncoder().encode('ed25519 seed');

/**
 * SLIP-0010 ed25519 derivation. Only hardened segments are allowed.
 *
 * @param seed - BIP39 seed bytes
 * @param path - e.g. "m/44'/501'/0'/0'"
 * @returns 32-byte private key (ed25519 seed)
 */
export function deriveEd25519PrivateKey(seed: Uint8Array, path: string): Uint8Array {
  const segments = path.split('/');
  if (segments[0] !== 'm') {
    throw new Error(`Invalid derivation path: ${path}`);
  }

  let I = hmac(sha512, ED25519_CURVE_KEY, seed);
  let key = I.slice(0, 32);
  let chainCode = I.slice(32);

  for (const segment of segments.slice(1)) {
    if (!segment.endsWith("'")) {
      throw new Error(`ed25519 derivation only supports hardened segments: ${path}`);
    }
    const index = Number(segment.slice(0, -1));
    if (!Number.isInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
      throw new Error(`Invalid derivation segment "${segment}" in ${path}`);
    }

    const data = new Uint8Array(37);
    data[0] = 0x00;
    data.set(key, 1);
    new DataView(data.buffer).setUint32(33, index + HARDENED_OFFSET, false);

    I = hmac(sha512, chainCode, data);
    key = I.slice(0, 32);
    chainCode = I.slice(32);
  }

  return key;
}

/**
 * Solana derivation for base58 ed25519 public-key addresses.
 */
export class SolanaDerivation implements ChainDerivation {
  derive(seed: Uint8Array, index: number): KeyMaterial {
    const privateKey = deriveEd25519PrivateKey(seed, this.getDerivationPath(index));
    const publicKey = ed25519.getPublicKey(privateKey);

    return {
      privateKey: Buffer.from(privateKey).toString('hex'),
      publicKey: Buffer.from(publicKey).toString('hex'),
      address: new PublicKey(publicKey).toBase58(),
    };
  }

  /** e.g. "m/44'/501'/0'/0'" */
  getDerivationPath(index: number): string {
    return `${DERIVATION_PATHS.solana}/${index}'/0'`;
  }

  isValidAddress(address: string): boolean {
    return isValidSolanaAddress(address);
  }
}

export const solanaDerivation = new SolanaDerivation();
