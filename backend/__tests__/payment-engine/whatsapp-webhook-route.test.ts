import crypto from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.WHATSAPP_APP_SECRET = 'test-app-secret';
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'test-verify-token';
});

const forwarder = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock('../../src/services/payment-engine/settlement/merchant-replies', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  merchantReplyForwarder: forwarder,
}));
vi.mock('../../src/lib/mysql', () => ({ pool: { execute: vi.fn() }, default: { execute: vi.fn() } }));

import express from 'express';
import webhookRoutes from '../../src/routes/webhook.routes';
import { captureRawBody } from '../../src/middleware/rawBody';

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json({ verify: captureRawBody }));
  app.use('/v1/webhooks', webhookRoutes);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/webhooks/whatsapp`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  forwarder.handle.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
const sign = (raw: string, secret = 'test-app-secret') =>
  `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
const post = (signature?: string) =>
  fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) },
    body,
  });

describe('GET /v1/webhooks/whatsapp (Meta verification)', () => {
  it('echoes the challenge for the right verify token', async () => {
    const res = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=1158201444`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('1158201444');
  });

  it('rejects a wrong token', async () => {
    const res = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
    expect(res.status).toBe(403);
  });
});

describe('POST /v1/webhooks/whatsapp', () => {
  it('forwards a correctly signed delivery', async () => {
    const res = await post(sign(body));
    expect(res.status).toBe(200);
    expect(forwarder.handle).toHaveBeenCalledWith(JSON.parse(body));
  });

  it.each([['missing', undefined], ['wrong secret', sign(body, 'other')]])('rejects a %s signature', async (_l, sig) => {
    const res = await post(sig);
    expect(res.status).toBe(401);
    expect(forwarder.handle).not.toHaveBeenCalled();
  });

  it('answers 500 when forwarding fails so Meta redelivers', async () => {
    forwarder.handle.mockRejectedValue(new Error('Telegram down'));
    expect((await post(sign(body))).status).toBe(500);
  });
});
