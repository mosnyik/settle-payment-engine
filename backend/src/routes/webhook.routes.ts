/**
 * Webhook Routes
 *
 * Handles inbound callbacks from settlement providers (Hyparrow, plus legacy
 * Mongoro for transfers in flight at cutover), Telegram button presses, and
 * WhatsApp messages (merchant replies to settlement instructions).
 * These are public endpoints — no HMAC auth, but each provider has its own
 * signature verification.
 */

import { Router, Request, Response } from 'express';
import { settlementService } from '../services/payment-engine/settlement/settlement.service';
import { telegramService } from '../services/payment-engine/settlement/telegram.service';
import { verifyHyparrowSignature } from '../services/payment-engine/settlement/hyparrow.service';
import { HyparrowTransferWebhook, MongoroWebhookPayload } from '../services/payment-engine/settlement/types';
import { getClientIp, isIpAllowed } from '../security/middleware/ipWhitelist';
import { RequestWithRawBody } from '../middleware/rawBody';
import {
  merchantReplyForwarder,
  verifyMetaSignature,
  WhatsAppWebhookPayload,
} from '../services/payment-engine/settlement/merchant-replies';
import config from '../config';

const router = Router();

function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** "@username", else first + last name, of whoever pressed a button. */
function telegramUserLabel(
  from: { username?: string; first_name?: string; last_name?: string } | undefined
): string | null {
  if (!from) return null;
  if (from.username) return `@${from.username}`;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return name || null;
}

// =============================================================================
// POST /v1/webhooks/hyparrow
// =============================================================================
router.post('/hyparrow', async (req: Request, res: Response) => {
  const webhookSecret = config.settlement.hyparrow.webhookSecret;
  if (!webhookSecret) {
    console.warn('[Webhook] Hyparrow request rejected because HYPARROW_WEBHOOK_SECRET is not configured');
    return res.status(503).json({ success: false });
  }

  const rawBody = (req as RequestWithRawBody).rawBody;
  const valid = rawBody && verifyHyparrowSignature(
    rawBody,
    req.header('x-hyparrow-timestamp'),
    req.header('x-hyparrow-signature-256'),
    webhookSecret
  );
  if (!valid) {
    console.warn(`[Webhook] Hyparrow request rejected due to invalid signature from ${getClientIp(req)}`);
    return res.status(401).json({ success: false });
  }

  try {
    await settlementService.handleHyparrowWebhook(req.body as HyparrowTransferWebhook);
    return res.json({ success: true });
  } catch (error) {
    // Non-2xx makes Hyparrow retry (1m, 5m, 30m, 2h, 24h) — handling is idempotent
    console.error('[Webhook] Hyparrow error:', error);
    return res.status(500).json({ success: false });
  }
});

// =============================================================================
// POST /v1/webhooks/mongoro (legacy — Mongoro transfers in flight at cutover)
// =============================================================================
router.post('/mongoro', async (req: Request, res: Response) => {
  // IP allowlist — only accept calls from known Mongoro server IPs.
  // If MONGORO_WEBHOOK_IPS is not configured, skip the check (open during initial setup).
  const allowedIps = config.settlement.mongoro.webhookIps;
  if (allowedIps.length > 0) {
    const clientIp = getClientIp(req);
    if (!isIpAllowed(clientIp, allowedIps)) {
      console.warn(`[Webhook] Mongoro request rejected from unauthorised IP: ${clientIp}`);
      return res.status(401).json({ success: false });
    }
  }

  try {
    const payload = req.body as MongoroWebhookPayload;
    await settlementService.handleWebhook(payload);
    return res.json({ success: true });
  } catch (error) {
    console.error('[Webhook] Mongoro error:', error);
    return res.status(500).json({ success: false });
  }
});

// =============================================================================
// POST /v1/webhooks/telegram
// =============================================================================
router.post('/telegram', async (req: Request, res: Response) => {
  if (!config.settlement.telegram.enabled) {
    console.warn('[Webhook] Telegram request rejected because Telegram alerts are disabled');
    return res.status(503).json({ success: false });
  }

  const webhookSecret = config.settlement.telegram.webhookSecret;
  if (!webhookSecret) {
    console.warn('[Webhook] Telegram request rejected because TELEGRAM_WEBHOOK_SECRET is not configured');
    return res.status(503).json({ success: false });
  }

  const receivedSecret = req.headers['x-telegram-bot-api-secret-token'];
  if (receivedSecret !== webhookSecret) {
    console.warn('[Webhook] Telegram request rejected due to invalid secret token');
    return res.status(401).json({ success: false });
  }

  try {
    const callbackQuery = req.body?.callback_query;
    if (!callbackQuery) {
      return res.json({ success: true });
    }

    const callbackQueryId = callbackQuery.id as string | undefined;
    const callbackData = callbackQuery.data as string | undefined;
    const message = callbackQuery.message;
    const chatId = message?.chat?.id;
    const messageId = message?.message_id as number | undefined;

    if (!callbackQueryId || !callbackData) {
      return res.json({ success: true });
    }

    if (chatId === undefined || !telegramService.isAllowedChat(chatId)) {
      await telegramService.answerCallbackQuery(callbackQueryId, 'This settlement action is not allowed here.', true);
      return res.json({ success: true });
    }

    const settleMatch = callbackData.match(/^settle:(.+)$/);
    if (settleMatch) {
      const reference = settleMatch[1];
      const escapedReference = escapeTelegramHtml(reference);
      const result = await settlementService.manualSettle(reference);

      if (result.success) {
        await telegramService.answerCallbackQuery(callbackQueryId, 'Settlement marked as completed.');
        // manualSettle cleared the stored copies; this also covers alerts
        // sent before their message ids were stored
        if (messageId !== undefined) {
          await telegramService.editMessageReplyMarkup(chatId, messageId);
        }
        const settledBy = telegramUserLabel(callbackQuery.from);
        await telegramService.sendMessage(
          `<b>Manual settlement completed</b>\n\n<b>Session:</b> ${escapedReference}` +
            (settledBy ? `\n<b>By:</b> ${escapeTelegramHtml(settledBy)}` : '')
        );
      } else {
        await telegramService.answerCallbackQuery(callbackQueryId, result.message, true);
        // A copy whose buttons outlived the settlement (e.g. sent before the
        // message ids were stored): take them off now that it's been tapped
        if (result.message === 'Already settled' && messageId !== undefined) {
          await telegramService.editMessageReplyMarkup(chatId, messageId);
        }
      }

      return res.json({ success: true });
    }

    await telegramService.answerCallbackQuery(callbackQueryId, 'Unknown settlement action.', true);
    return res.json({ success: true });
  } catch (error) {
    console.error('[Webhook] Telegram error:', error);
    return res.status(500).json({ success: false });
  }
});

// =============================================================================
// GET /v1/webhooks/whatsapp  (Meta's one-time callback URL verification)
// =============================================================================
router.get('/whatsapp', (req: Request, res: Response) => {
  const verifyToken = config.auth.whatsapp.webhookVerifyToken;
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (verifyToken && mode === 'subscribe' && token === verifyToken && typeof challenge === 'string') {
    return res.status(200).type('text/plain').send(challenge);
  }
  console.warn('[Webhook] WhatsApp verification rejected (token mismatch or WHATSAPP_WEBHOOK_VERIFY_TOKEN not set)');
  return res.sendStatus(403);
});

// =============================================================================
// POST /v1/webhooks/whatsapp  (incoming messages -> ops Telegram)
// =============================================================================
router.post('/whatsapp', async (req: Request, res: Response) => {
  const appSecret = config.auth.whatsapp.appSecret;
  if (!appSecret) {
    console.warn('[Webhook] WhatsApp request rejected because WHATSAPP_APP_SECRET is not configured');
    return res.status(503).json({ success: false });
  }

  const valid = verifyMetaSignature(
    (req as RequestWithRawBody).rawBody,
    req.header('x-hub-signature-256'),
    appSecret
  );
  if (!valid) {
    console.warn(`[Webhook] WhatsApp request rejected due to invalid signature from ${getClientIp(req)}`);
    return res.status(401).json({ success: false });
  }

  try {
    await merchantReplyForwarder.handle(req.body as WhatsAppWebhookPayload);
    return res.json({ success: true });
  } catch (error) {
    // Non-2xx makes Meta redeliver; already-forwarded message ids are skipped
    console.error('[Webhook] WhatsApp error:', error);
    return res.status(500).json({ success: false });
  }
});

export default router;
