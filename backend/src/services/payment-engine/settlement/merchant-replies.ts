/**
 * Merchant replies to settlement instructions -> Telegram.
 *
 * The settlement instruction (merchant-settlement.ts) asks the merchant to
 * share evidence of payment. Our WhatsApp number is on the Cloud API, so their
 * replies only exist as webhooks: Meta POSTs them to /v1/webhooks/whatsapp and
 * this forwards each one (text, screenshot or PDF) to the ops Telegram group,
 * with a "Settlement completed" button while the session is still settling.
 *
 * Matching a reply to a session:
 *   1. Quoted reply - context.id is the instruction's WhatsApp message id,
 *      stored as payment_sessions.settlement_reference. Exact.
 *   2. Otherwise by sender: the merchant's open merchant_whatsapp sessions.
 *      One -> that session; several -> forwarded with the list; none ->
 *      forwarded as unmatched. Nothing is dropped.
 *
 * Meta retries non-2xx deliveries, so the route answers 500 when forwarding
 * fails; message ids already forwarded are skipped on redelivery.
 */

import crypto from 'crypto';
import axios from 'axios';
import { RowDataPacket } from 'mysql2';
import config from '../../../config';
import { pool } from '../../../lib/mysql';
import { TelegramService, telegramService, TelegramInlineKeyboardMarkup } from './telegram.service';

// -----------------------------------------------------------------------------
// Webhook payload (only the parts we use)
// -----------------------------------------------------------------------------

interface WhatsAppMedia {
  id: string;
  caption?: string;
  mime_type?: string;
  filename?: string;
}

export interface WhatsAppInboundMessage {
  from: string;
  id: string;
  type: string;
  context?: { id?: string };
  text?: { body?: string };
  image?: WhatsAppMedia;
  document?: WhatsAppMedia;
}

export interface WhatsAppWebhookPayload {
  object?: string;
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
        messages?: WhatsAppInboundMessage[];
      };
    }>;
  }>;
}

// -----------------------------------------------------------------------------
// Signature
// -----------------------------------------------------------------------------

/** X-Hub-Signature-256 is "sha256=" + HMAC-SHA256(app secret, exact raw body). */
export function verifyMetaSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecret: string
): boolean {
  if (!rawBody || !signatureHeader || !appSecret) return false;
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const received = Buffer.from(signatureHeader);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && crypto.timingSafeEqual(received, wanted);
}

// -----------------------------------------------------------------------------
// Session lookup
// -----------------------------------------------------------------------------

export interface ReplySession {
  reference: string;
  status: string;
  fiatCurrency: string;
  payoutAmount: number;
}

export type SessionMatch =
  | { kind: 'exact'; session: ReplySession }
  | { kind: 'sender'; sessions: ReplySession[] };

interface SessionLookupRow extends RowDataPacket {
  reference: string;
  status: string;
  fiat_currency: string;
  fiat_amount: string | number;
  settled_fiat_amount: string | number | null;
}

interface ApiKeyPhoneRow extends RowDataPacket {
  id: number;
  whatsapp_phone: string;
}

const SESSION_COLUMNS = 'reference, status, fiat_currency, fiat_amount, settled_fiat_amount';

function toReplySession(row: SessionLookupRow): ReplySession {
  return {
    reference: row.reference,
    status: row.status,
    fiatCurrency: row.fiat_currency,
    payoutAmount: Number(row.settled_fiat_amount ?? row.fiat_amount),
  };
}

const digitsOnly = (phone: string) => phone.replace(/\D/g, '');

export async function findSessionForReply(message: WhatsAppInboundMessage): Promise<SessionMatch> {
  const quotedId = message.context?.id;
  if (quotedId) {
    const [rows] = await pool.execute<SessionLookupRow[]>(
      `SELECT ${SESSION_COLUMNS} FROM payment_sessions
       WHERE settlement_reference = ? AND settlement_provider = 'merchant_whatsapp' LIMIT 1`,
      [quotedId]
    );
    if (rows[0]) return { kind: 'exact', session: toReplySession(rows[0]) };
  }

  // Stored numbers include the country code but may carry "+", spaces or dashes
  const sender = digitsOnly(message.from);
  const [keys] = await pool.execute<ApiKeyPhoneRow[]>(
    `SELECT id, whatsapp_phone FROM api_keys WHERE whatsapp_phone IS NOT NULL AND whatsapp_phone <> ''`
  );
  const keyIds = keys.filter((k) => digitsOnly(k.whatsapp_phone) === sender).map((k) => k.id);
  if (keyIds.length === 0) return { kind: 'sender', sessions: [] };

  const [rows] = await pool.execute<SessionLookupRow[]>(
    `SELECT ${SESSION_COLUMNS} FROM payment_sessions
     WHERE api_key_id IN (${keyIds.map(() => '?').join(', ')})
       AND settlement_provider = 'merchant_whatsapp' AND status = 'settling'
     ORDER BY settlement_started_at DESC LIMIT 10`,
    keyIds
  );
  return { kind: 'sender', sessions: rows.map(toReplySession) };
}

// -----------------------------------------------------------------------------
// Media
// -----------------------------------------------------------------------------

/** Two steps: the media id resolves to a short-lived URL, which needs the same token. */
export async function downloadWhatsAppMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
  const { baseUrl, graphVersion, accessToken } = config.auth.whatsapp;
  const headers = { Authorization: `Bearer ${accessToken}` };

  const { data: meta } = await axios.get<{ url?: string; mime_type?: string }>(
    `${baseUrl}/${graphVersion}/${mediaId}`,
    { headers, timeout: 10000 }
  );
  if (!meta?.url) throw new Error(`WhatsApp media ${mediaId}: no download URL`);

  const file = await axios.get<ArrayBuffer>(meta.url, {
    headers,
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: 50 * 1024 * 1024, // Telegram's sendDocument limit
  });
  return { data: Buffer.from(file.data), mimeType: meta.mime_type || 'application/octet-stream' };
}

const MIME_EXTENSION: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

/** Telegram compresses photos above 10 MB and rejects them; send those as documents. */
const TELEGRAM_PHOTO_LIMIT = 10 * 1024 * 1024;

// -----------------------------------------------------------------------------
// Telegram formatting
// -----------------------------------------------------------------------------

/** Telegram caps captions at 1024 chars and messages at 4096. */
const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatAmount(currency: string, amount: number): string {
  return `${currency} ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function singleSession(match: SessionMatch): ReplySession | null {
  if (match.kind === 'exact') return match.session;
  return match.sessions.length === 1 ? match.sessions[0] : null;
}

export function formatReplyHeader(
  match: SessionMatch,
  merchantPhone: string,
  merchantName: string | null
): string {
  const e = escapeHtml;
  const merchant = merchantName ? `${e(merchantName)} (+${e(merchantPhone)})` : `+${e(merchantPhone)}`;
  const lines = ['<b>Payment evidence from merchant</b>', '', `<b>Merchant:</b> ${merchant}`];

  const session = singleSession(match);
  if (session) {
    lines.push(`<b>Session:</b> ${e(session.reference)}`);
    lines.push(`<b>Customer payout:</b> ${e(formatAmount(session.fiatCurrency, session.payoutAmount))}`);
    if (session.status !== 'settling') lines.push(`<b>Status:</b> already ${e(session.status)}`);
  } else if (match.kind === 'sender' && match.sessions.length > 1) {
    lines.push(
      `<b>Session:</b> not matched - this merchant has ${match.sessions.length} open settlements: ` +
        match.sessions.map((s) => e(s.reference)).join(', ')
    );
  } else {
    lines.push('<b>Session:</b> not matched - no open settlement for this number');
  }
  return lines.join('\n');
}

export function settleKeyboard(match: SessionMatch): TelegramInlineKeyboardMarkup | undefined {
  const session = singleSession(match);
  if (!session || session.status !== 'settling') return undefined;
  return { inline_keyboard: [[{ text: 'Settlement completed', callback_data: `settle:${session.reference}` }]] };
}

function withBody(header: string, body: string | undefined, limit: number): string {
  if (!body?.trim()) return header.slice(0, limit);
  const full = `${header}\n\n${escapeHtml(body.trim())}`;
  return full.length <= limit ? full : `${full.slice(0, limit - 1)}…`;
}

// -----------------------------------------------------------------------------
// Forwarder
// -----------------------------------------------------------------------------

export class MerchantReplyForwarder {
  /** Message ids already forwarded (Meta redelivers on timeouts/errors). */
  private readonly handled = new Set<string>();
  private readonly maxRemembered = 2000;

  constructor(
    private readonly telegram: TelegramService = telegramService,
    private readonly findSession: typeof findSessionForReply = findSessionForReply,
    private readonly downloadMedia: typeof downloadWhatsAppMedia = downloadWhatsAppMedia,
    private readonly phoneNumberId: () => string = () => config.auth.whatsapp.phoneNumberId
  ) {}

  /** Forwards every message in the payload. Throws if any forward failed, so Meta retries. */
  async handle(payload: WhatsAppWebhookPayload): Promise<void> {
    if (payload.object !== 'whatsapp_business_account') return;

    if (!this.telegram.isEnabled()) {
      console.warn('[WhatsApp] Merchant reply received but Telegram alerts are disabled - not forwarded');
      return;
    }

    const failures: string[] = [];
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (change.field !== 'messages' || !change.value?.messages?.length) continue; // status updates etc.

        // Only our own number (a shared app could be subscribed to others)
        const ourNumber = this.phoneNumberId();
        const receivedOn = change.value.metadata?.phone_number_id;
        if (ourNumber && receivedOn && receivedOn !== ourNumber) continue;

        const names = new Map(
          (change.value.contacts ?? []).map((c) => [c.wa_id ?? '', c.profile?.name ?? null] as const)
        );

        for (const message of change.value.messages) {
          if (this.handled.has(message.id)) continue;
          try {
            await this.forward(message, names.get(message.from) ?? null);
            this.remember(message.id);
          } catch (err) {
            failures.push(`${message.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    if (failures.length > 0) {
      throw new Error(`Failed to forward ${failures.length} WhatsApp message(s): ${failures.join('; ')}`);
    }
  }

  private async forward(message: WhatsAppInboundMessage, merchantName: string | null): Promise<void> {
    const match = await this.findSession(message);
    const header = formatReplyHeader(match, message.from, merchantName);
    const keyboard = settleKeyboard(match);
    const reference = singleSession(match)?.reference ?? 'unmatched';

    let delivered: boolean;
    const media = message.type === 'image' ? message.image : message.type === 'document' ? message.document : undefined;

    if (message.type === 'text') {
      delivered = await this.telegram.sendMessage(withBody(header, message.text?.body, MESSAGE_LIMIT), keyboard);
    } else if (media?.id) {
      let file: { data: Buffer; mimeType: string };
      try {
        file = await this.downloadMedia(media.id);
      } catch (err) {
        // Don't lose the evidence silently: tell ops it arrived but couldn't be fetched
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`[WhatsApp] Could not download ${message.type} ${media.id}:`, reason);
        delivered = await this.telegram.sendMessage(
          withBody(
            `${header}\n\n<i>The merchant sent a ${message.type}, but it could not be downloaded from WhatsApp: ${escapeHtml(reason)}. Ask them to send it another way.</i>`,
            media.caption,
            MESSAGE_LIMIT
          ),
          keyboard
        );
        if (!delivered) throw new Error('Telegram delivery failed');
        return;
      }

      const mimeType = media.mime_type || file.mimeType;
      const extension = MIME_EXTENSION[mimeType.split(';')[0].trim()] ?? 'bin';
      const filename = media.filename || `${reference}-evidence.${extension}`;
      const asPhoto = message.type === 'image' && file.data.length <= TELEGRAM_PHOTO_LIMIT;

      delivered = await this.telegram.sendFile(
        asPhoto ? 'photo' : 'document',
        { data: file.data, filename, mimeType },
        withBody(header, media.caption, CAPTION_LIMIT),
        keyboard
      );
    } else {
      delivered = await this.telegram.sendMessage(
        `${header}\n\n<i>The merchant sent a ${escapeHtml(message.type)} message, which can't be forwarded. ` +
          'Contact them and ask for a screenshot, PDF or text instead.</i>',
        keyboard
      );
    }

    if (!delivered) throw new Error('Telegram delivery failed');
    console.log(`[WhatsApp] Forwarded merchant ${message.type} ${message.id} (${reference}) to Telegram`);
  }

  private remember(id: string): void {
    this.handled.add(id);
    if (this.handled.size > this.maxRemembered) {
      // Sets iterate in insertion order: drop the oldest
      const oldest = this.handled.values().next().value;
      if (oldest !== undefined) this.handled.delete(oldest);
    }
  }
}

export const merchantReplyForwarder = new MerchantReplyForwarder();
