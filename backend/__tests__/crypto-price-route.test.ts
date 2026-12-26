/** /crypto/price shares the 60s asset price cache, so polling it doesn't hit Quidax every time. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import axios from 'axios';

vi.mock('axios', () => ({ default: { get: vi.fn(), isAxiosError: () => false } }));
vi.mock('@/lib/mysql', () => ({ default: { execute: vi.fn() } }));

import cryptoRoutes from '@/routes/crypto.routes';
import { clearRateCache } from '@/services/payment-engine/rate/rate-service';

const get = axios.get as unknown as ReturnType<typeof vi.fn>;
let server: Server;
let url: string;

beforeAll(async () => {
  const app = express().use(express.json()).use('/crypto', cryptoRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/crypto/price`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  clearRateCache();
  get.mockReset().mockImplementation(async (u: string) => ({
    data: { status: 'success', data: { [u.split('/').pop()!]: { ticker: { buy: 49000 } } } },
  }));
});

describe('/crypto/price', () => {
  it('calls Quidax once for repeated GET and POST lookups of a coin', async () => {
    const first = await fetch(`${url}?ticker=btc`);
    const second = await fetch(`${url}?ticker=BTC`);
    const third = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker: 'BTC' }),
    });

    for (const res of [first, second, third]) expect(await res.json()).toEqual({ price: 49000 });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('fetches each coin separately', async () => {
    await fetch(`${url}?ticker=BTC`);
    await fetch(`${url}?ticker=ETH`);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
