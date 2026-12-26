import { Router, Request, Response, NextFunction } from 'express';
import axios from 'axios';
import { RowDataPacket } from 'mysql2/promise';
import { applyUserRateSpread, getAssetPrice } from '../services/payment-engine/rate/rate-service';
import { CryptoCurrency } from '../services/payment-engine/types';
import pool from '../lib/mysql';

const router = Router();

interface ExchangeRate extends RowDataPacket {
  current_rate: string | number;
}

async function getCurrentRate(): Promise<number> {
  const [results] = await pool.execute<ExchangeRate[]>('SELECT current_rate FROM rates LIMIT 1');
  if (!results || results.length === 0) {
    throw new Error('No rate found');
  }
  const raw = results[0].current_rate;
  const numRate = typeof raw === 'number' ? raw : parseFloat(raw.toString().replace(/,/g, ''));
  return applyUserRateSpread(numRate);
}

// Helper to get base symbol (e.g., USDT-BEP20 -> USDT)
function getBaseSymbol(ticker: string): string {
  if (!ticker) return ticker;

  // Handle cases like USDT-BEP20, USDT-ERC20, etc.
  const parts = ticker.split('-');
  if (parts.length > 1) {
    return parts[0].toUpperCase();
  }

  // Handle cases like USDT_BEP20
  const underscoreParts = ticker.split('_');
  if (underscoreParts.length > 1) {
    return underscoreParts[0].toUpperCase();
  }

  return ticker.toUpperCase();
}

// GET /crypto/price
router.get('/price', async (req: Request, res: Response, next: NextFunction) => {
  try {
    let { ticker } = req.query;

    if (!ticker || typeof ticker !== 'string') {
      return res.status(400).json({ error: 'Ticker is required and must be a string' });
    }

    ticker = getBaseSymbol(ticker);

    // USDT/USDC - return current exchange rate
    if (ticker === 'USDT' || ticker === 'USDC') {
      const rate = await getCurrentRate();
      return res.status(200).json({ price: rate });
    }

    // Quidax {ticker}usdt buy price, CoinMarketCap as fallback (cached 60s)
    const price = await getAssetPrice(ticker as CryptoCurrency);

    return res.status(200).json({ price });
  } catch (error: any) {
    console.error('Error fetching coin price:', error);
    if (axios.isAxiosError(error) && error.response) {
      return res.status(error.response.status).json({
        error: 'Failed to fetch price',
        details: error.response.data
      });
    }
    next(error);
  }
});

// POST /crypto/price (for backwards compatibility)
router.post('/price', async (req: Request, res: Response, next: NextFunction) => {
  try {
    let { ticker } = req.body;

    if (!ticker || typeof ticker !== 'string') {
      return res.status(400).json({ error: 'Ticker is required and must be a string' });
    }

    ticker = getBaseSymbol(ticker);

    // USDT/USDC - return current exchange rate
    if (ticker === 'USDT' || ticker === 'USDC') {
      const rate = await getCurrentRate();
      return res.status(200).json({ price: rate });
    }

    // Quidax {ticker}usdt buy price, CoinMarketCap as fallback (cached 60s)
    const price = await getAssetPrice(ticker as CryptoCurrency);

    return res.status(200).json({ price });
  } catch (error: any) {
    console.error('Error fetching coin price:', error);
    if (axios.isAxiosError(error) && error.response) {
      return res.status(error.response.status).json({
        error: 'Failed to fetch price',
        details: error.response.data
      });
    }
    next(error);
  }
});

export default router;
