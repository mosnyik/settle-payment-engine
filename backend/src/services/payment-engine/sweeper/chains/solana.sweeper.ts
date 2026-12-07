/**
 * Solana Sweeper
 *
 * Sweeps the full balance from a derived deposit address (like the Tron
 * sweeper, it reads the on-chain balance rather than trusting `amount`).
 *
 * - SOL: the deposit address pays its own fee and is drained to exactly 0
 *   (a system account may sit at 0, but not between 0 and rent-exempt).
 * - USDC/USDT (SPL): the deposit address holds no SOL, so a separate fee payer
 *   (HD-derived, see HDWalletService.getSolanaFeePayer) pays the fee and, the
 *   first time, the rent for the destination's token account. No gas
 *   pre-funding or energy rental is needed.
 *
 * The deposit's token account is left open (not closed): session owners reuse
 * their deposit address, and a closed account would make the next payer pay
 * ~0.002 SOL rent to recreate it.
 */

import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAccount,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { ChainSweeper, ChainSweepParams, SweepResult } from '../types';
import { getAssociatedTokenAccount, getSolanaConnection, SOLANA_TOKEN_DECIMALS } from '../../solana';

/** Base fee per signature, in lamports. */
const LAMPORTS_PER_SIGNATURE = 5000;
/** Small priority fee so sweeps land when the network is busy. */
const PRIORITY_MICROLAMPORTS_PER_CU = 10_000;
const COMPUTE_UNIT_LIMIT = 60_000;
/** Fee payer needs room for fees + one destination token account (~0.00204 SOL). */
export const SOLANA_FEE_PAYER_MIN_LAMPORTS = 3_000_000;

export function keypairFromHex(privateKeyHex: string): Keypair {
  return Keypair.fromSeed(Uint8Array.from(Buffer.from(privateKeyHex, 'hex')));
}

export class SolanaSweeper implements ChainSweeper {
  private readonly connection: Connection;

  /**
   * @param getFeePayer - returns the fee payer's private key (hex) for token sweeps
   */
  constructor(
    rpcUrl: string,
    private readonly getFeePayer: () => string
  ) {
    this.connection = getSolanaConnection(rpcUrl);
  }

  async sweep(params: ChainSweepParams): Promise<SweepResult> {
    try {
      const owner = keypairFromHex(params.privateKey);
      if (owner.publicKey.toBase58() !== params.fromAddress) {
        return { success: false, error: 'Derived key does not match sweep source address' };
      }
      return params.tokenContract
        ? await this.sweepToken(owner, params.toAddress, params.tokenContract)
        : await this.sweepNative(owner, params.toAddress);
    } catch (error) {
      return {
        success: false,
        error: `Solana sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async sweepNative(owner: Keypair, toAddress: string): Promise<SweepResult> {
    const balance = await this.connection.getBalance(owner.publicKey, 'confirmed');
    const fee = LAMPORTS_PER_SIGNATURE;
    if (balance <= fee) {
      return { success: false, error: `No SOL balance to sweep (balance ${balance} lamports)` };
    }

    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: owner.publicKey,
        toPubkey: new PublicKey(toAddress),
        lamports: balance - fee,
      })
    );
    tx.feePayer = owner.publicKey;

    const signature = await sendAndConfirmTransaction(this.connection, tx, [owner], {
      commitment: 'confirmed',
    });
    return { success: true, txHash: signature, gasUsed: String(fee) };
  }

  private async sweepToken(owner: Keypair, toAddress: string, mintAddress: string): Promise<SweepResult> {
    const feePayer = keypairFromHex(this.getFeePayer());
    const mint = new PublicKey(mintAddress);
    const sourceAta = new PublicKey(getAssociatedTokenAccount(owner.publicKey.toBase58(), mintAddress));
    const destination = new PublicKey(toAddress);
    const destinationAta = new PublicKey(getAssociatedTokenAccount(toAddress, mintAddress));

    let amount: bigint;
    try {
      amount = (await getAccount(this.connection, sourceAta, 'confirmed', TOKEN_PROGRAM_ID)).amount;
    } catch {
      return { success: false, error: 'Deposit token account not found' };
    }
    if (amount <= 0n) {
      return { success: false, error: 'No token balance to sweep' };
    }

    const feePayerBalance = await this.connection.getBalance(feePayer.publicKey, 'confirmed');
    if (feePayerBalance < SOLANA_FEE_PAYER_MIN_LAMPORTS) {
      return {
        success: false,
        error:
          `Solana fee payer ${feePayer.publicKey.toBase58()} has ${feePayerBalance / 1e9} SOL; ` +
          `top it up (needs >= ${SOLANA_FEE_PAYER_MIN_LAMPORTS / 1e9} SOL)`,
      };
    }

    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS_PER_CU }),
      // No-op if the destination already has a token account for this mint
      createAssociatedTokenAccountIdempotentInstruction(
        feePayer.publicKey,
        destinationAta,
        destination,
        mint,
        TOKEN_PROGRAM_ID
      ),
      createTransferCheckedInstruction(
        sourceAta,
        mint,
        destinationAta,
        owner.publicKey,
        amount,
        SOLANA_TOKEN_DECIMALS,
        [],
        TOKEN_PROGRAM_ID
      )
    );
    tx.feePayer = feePayer.publicKey;

    const signature = await sendAndConfirmTransaction(this.connection, tx, [feePayer, owner], {
      commitment: 'confirmed',
    });
    return { success: true, txHash: signature, gasUsed: String(LAMPORTS_PER_SIGNATURE * 2) };
  }

  async estimateFee(params: ChainSweepParams): Promise<string> {
    // Native: one signature, paid by the deposit. Token: paid by the fee payer.
    return params.tokenContract ? '0' : String(LAMPORTS_PER_SIGNATURE / 1e9);
  }

  isEconomical(amount: string, estimatedFee: string): boolean {
    return parseFloat(amount) > parseFloat(estimatedFee);
  }
}

export function createSolanaSweeper(rpcUrl: string, getFeePayer: () => string): SolanaSweeper {
  return new SolanaSweeper(rpcUrl, getFeePayer);
}
