import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  byReference: null as Record<string, unknown> | null,
  apiKeys: [] as Array<{ id: number; whatsapp_phone: string }>,
  open: [] as Array<Record<string, unknown>>,
  executed: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock('../../src/lib/mysql', () => {
  const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
    db.executed.push({ sql, params });
    if (sql.includes('WHERE settlement_reference = ?')) return [db.byReference ? [db.byReference] : []];
    if (sql.includes('FROM api_keys')) return [db.apiKeys];
    if (sql.includes('api_key_id IN')) return [db.open];
    return [[]];
  });
  const pool = { execute, query: execute };
  return { pool, default: pool };
});

import {
  MerchantReplyForwarder,
  findSessionForReply,
  formatReplyHeader,
  settleKeyboard,
  verifyMetaSignature,
  WhatsAppInboundMessage,
  WhatsAppWebhookPayload,
} from '../../src/services/payment-engine/settlement/merchant-replies';
import { TelegramService } from '../../src/services/payment-engine/settlement/telegram.service';

const sessionRow = (reference: string, status = 'settling') => ({
  reference, status, fiat_currency: 'NGN', fiat_amount: '150000.00', settled_fiat_amount: null,
});

const payload = (message: Partial<WhatsAppInboundMessage>, phoneNumberId = 'PN1'): WhatsAppWebhookPayload => ({
  object: 'whatsapp_business_account',
  entry: [{
    changes: [{
      field: 'messages',
      value: {
        metadata: { phone_number_id: phoneNumberId },
        contacts: [{ wa_id: '2348031112222', profile: { name: 'Ade Stores' } }],
        messages: [{ from: '2348031112222', id: 'wamid.IN1', type: 'text', text: { body: 'Paid both' }, ...message }],
      },
    }],
  }],
});

beforeEach(() => {
  db.byReference = null;
  db.apiKeys = [];
  db.open = [];
  db.executed = [];
});

describe('verifyMetaSignature', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  const sign = (secret: string) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

  it('accepts the HMAC of the exact raw body', () => {
    expect(verifyMetaSignature(body, sign('app-secret'), 'app-secret')).toBe(true);
  });

  it.each([
    ['wrong secret', sign('other'), 'app-secret'],
    ['missing header', undefined, 'app-secret'],
    ['no configured secret', sign(''), ''],
    ['malformed header', 'sha256=abc', 'app-secret'],
  ])('rejects %s', (_label, header, secret) => {
    expect(verifyMetaSignature(body, header, secret)).toBe(false);
  });

  it('rejects a body that was changed after signing', () => {
    expect(verifyMetaSignature(Buffer.from('{"object":"x"}'), sign('app-secret'), 'app-secret')).toBe(false);
  });
});

describe('findSessionForReply', () => {
  it('matches a quoted reply by the instruction message id', async () => {
    db.byReference = sessionRow('2S-ABC123');
    const match = await findSessionForReply({ from: '2348031112222', id: 'x', type: 'text', context: { id: 'wamid.OUT1' } });
    expect(match).toEqual({
      kind: 'exact',
      session: { reference: '2S-ABC123', status: 'settling', fiatCurrency: 'NGN', payoutAmount: 150000 },
    });
    expect(db.executed[0].params).toEqual(['wamid.OUT1']);
  });

  it('falls back to the sender\'s open sessions, ignoring formatting in stored numbers', async () => {
    db.apiKeys = [{ id: 7, whatsapp_phone: '+234 803-111-2222' }, { id: 8, whatsapp_phone: '+2348099999999' }];
    db.open = [sessionRow('2S-NEW'), sessionRow('2S-OLD')];
    const match = await findSessionForReply({ from: '2348031112222', id: 'x', type: 'text' });
    expect(match.kind).toBe('sender');
    expect(match.kind === 'sender' && match.sessions.map((s) => s.reference)).toEqual(['2S-NEW', '2S-OLD']);
    expect(db.executed.at(-1)!.params).toEqual([7]);
  });

  it('returns no sessions for an unknown number without querying sessions', async () => {
    db.apiKeys = [{ id: 8, whatsapp_phone: '+2348099999999' }];
    expect(await findSessionForReply({ from: '2348031112222', id: 'x', type: 'text' })).toEqual({ kind: 'sender', sessions: [] });
    expect(db.executed.some((q) => q.sql.includes('api_key_id IN'))).toBe(false);
  });
});

describe('formatting', () => {
  const one = { reference: '2S-ABC123', status: 'settling', fiatCurrency: 'NGN', payoutAmount: 150000 };

  it('shows the session and offers the settle button for a single open match', () => {
    const header = formatReplyHeader({ kind: 'exact', session: one }, '2348031112222', 'Ade <Stores>');
    expect(header).toContain('Ade &lt;Stores&gt; (+2348031112222)');
    expect(header).toContain('2S-ABC123');
    expect(header).toContain('NGN 150,000.00');
    expect(settleKeyboard({ kind: 'exact', session: one })).toEqual({
      inline_keyboard: [[{ text: 'Settlement completed', callback_data: 'settle:2S-ABC123' }]],
    });
  });

  it('lists candidates and offers no button when several sessions are open', () => {
    const match = { kind: 'sender' as const, sessions: [one, { ...one, reference: '2S-XYZ' }] };
    expect(formatReplyHeader(match, '234', null)).toContain('2 open settlements: 2S-ABC123, 2S-XYZ');
    expect(settleKeyboard(match)).toBeUndefined();
  });

  it('notes an already-settled session and offers no button', () => {
    const match = { kind: 'exact' as const, session: { ...one, status: 'settled' } };
    expect(formatReplyHeader(match, '234', null)).toContain('already settled');
    expect(settleKeyboard(match)).toBeUndefined();
  });

  it('labels unmatched messages', () => {
    expect(formatReplyHeader({ kind: 'sender', sessions: [] }, '234', null)).toContain('not matched');
  });
});

describe('MerchantReplyForwarder', () => {
  const telegram = () => {
    const t = new TelegramService({ enabled: true, botToken: 't', chatId: '1', webhookSecret: '' });
    vi.spyOn(t, 'sendMessage').mockResolvedValue(true);
    vi.spyOn(t, 'sendFile').mockResolvedValue(true);
    return t;
  };
  const exact = vi.fn(async () => ({
    kind: 'exact' as const,
    session: { reference: '2S-ABC123', status: 'settling', fiatCurrency: 'NGN', payoutAmount: 150000 },
  }));

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('forwards text with the merchant name, session and settle button', async () => {
    const t = telegram();
    await new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1').handle(payload({}));
    const [text, keyboard] = vi.mocked(t.sendMessage).mock.calls[0];
    expect(text).toContain('Ade Stores');
    expect(text).toContain('2S-ABC123');
    expect(text).toContain('Paid both');
    expect(keyboard?.inline_keyboard[0][0]).toMatchObject({ callback_data: 'settle:2S-ABC123' });
  });

  it('downloads a screenshot and sends it as a Telegram photo with the caption', async () => {
    const t = telegram();
    const download = vi.fn().mockResolvedValue({ data: Buffer.from('jpg-bytes'), mimeType: 'image/jpeg' });
    await new MerchantReplyForwarder(t, exact, download, () => 'PN1').handle(
      payload({ type: 'image', text: undefined, image: { id: 'MEDIA1', mime_type: 'image/jpeg', caption: 'Receipt 1' } })
    );
    expect(download).toHaveBeenCalledWith('MEDIA1');
    const [kind, file, caption] = vi.mocked(t.sendFile).mock.calls[0];
    expect(kind).toBe('photo');
    expect(file).toMatchObject({ filename: '2S-ABC123-evidence.jpg', mimeType: 'image/jpeg' });
    expect(caption).toContain('Receipt 1');
  });

  it('sends a PDF receipt as a document, keeping its filename', async () => {
    const t = telegram();
    const download = vi.fn().mockResolvedValue({ data: Buffer.from('%PDF'), mimeType: 'application/pdf' });
    await new MerchantReplyForwarder(t, exact, download, () => 'PN1').handle(
      payload({ type: 'document', text: undefined, document: { id: 'MEDIA2', filename: 'gtb-receipt.pdf', mime_type: 'application/pdf' } })
    );
    const [kind, file] = vi.mocked(t.sendFile).mock.calls[0];
    expect(kind).toBe('document');
    expect(file.filename).toBe('gtb-receipt.pdf');
  });

  it('still tells ops when a media download fails', async () => {
    const t = telegram();
    const download = vi.fn().mockRejectedValue(new Error('404'));
    await new MerchantReplyForwarder(t, exact, download, () => 'PN1').handle(
      payload({ type: 'image', text: undefined, image: { id: 'MEDIA1' } })
    );
    expect(t.sendFile).not.toHaveBeenCalled();
    expect(vi.mocked(t.sendMessage).mock.calls[0][0]).toContain('could not be downloaded');
  });

  it('flags unsupported message types instead of dropping them', async () => {
    const t = telegram();
    await new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1').handle(payload({ type: 'audio', text: undefined }));
    expect(vi.mocked(t.sendMessage).mock.calls[0][0]).toContain('sent a audio message');
  });

  it('skips a message id it already forwarded (Meta redelivery)', async () => {
    const t = telegram();
    const forwarder = new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1');
    await forwarder.handle(payload({}));
    await forwarder.handle(payload({}));
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('throws when Telegram fails so Meta retries, then forwards on the retry', async () => {
    const t = telegram();
    vi.mocked(t.sendMessage).mockResolvedValueOnce(false);
    const forwarder = new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1');
    await expect(forwarder.handle(payload({}))).rejects.toThrow('Failed to forward 1');
    await forwarder.handle(payload({}));
    expect(t.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('ignores status updates, other objects and other phone numbers', async () => {
    const t = telegram();
    const forwarder = new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1');
    await forwarder.handle({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [] } as never }] }] });
    await forwarder.handle({ ...payload({}), object: 'page' });
    await forwarder.handle(payload({}, 'SOME_OTHER_NUMBER'));
    expect(t.sendMessage).not.toHaveBeenCalled();
    expect(exact).not.toHaveBeenCalled();
  });

  it('does nothing (and does not fail) when Telegram is not configured', async () => {
    const t = new TelegramService({ enabled: false, botToken: '', chatId: '', webhookSecret: '' });
    await expect(new MerchantReplyForwarder(t, exact, vi.fn(), () => 'PN1').handle(payload({}))).resolves.toBeUndefined();
  });
});

describe('TelegramService.sendFile', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('posts multipart to sendPhoto for every chat with caption and buttons', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const t = new TelegramService({ enabled: true, botToken: '123:tok', chatId: '-1,-2', webhookSecret: '' });
    const keyboard = { inline_keyboard: [[{ text: 'Settlement completed', callback_data: 'settle:2S-A' }]] };

    expect(await t.sendFile('photo', { data: Buffer.from('img'), filename: 'r.jpg', mimeType: 'image/jpeg' }, '<b>Hi</b>', keyboard)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/bot123:tok/sendPhoto');
    const form = init.body as FormData;
    expect(form.get('chat_id')).toBe('-1');
    expect(form.get('caption')).toBe('<b>Hi</b>');
    expect(JSON.parse(form.get('reply_markup') as string)).toEqual(keyboard);
    expect((form.get('photo') as File).name).toBe('r.jpg');
  });

  it('reports failure when any chat rejects the document', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, text: async () => 'too big' }));
    const t = new TelegramService({ enabled: true, botToken: 't', chatId: '-1,-2', webhookSecret: '' });
    expect(await t.sendFile('document', { data: Buffer.from('x'), filename: 'a.pdf', mimeType: 'application/pdf' }, 'c')).toBe(false);
  });
});
