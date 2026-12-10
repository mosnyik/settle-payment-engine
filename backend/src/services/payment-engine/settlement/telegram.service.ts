/**
 * Telegram Notification Service
 *
 * Sends alerts to admin group when settlement fails or reverses.
 */

import config from '../../../config';
import { TelegramAlertConfig } from './types';
import { TelegramAlertMessageStore, telegramAlertMessageStore } from './telegram-alert-message.store';

const SETTLE_CALLBACK_PREFIX = 'settle:';

/** Edit errors that mean the buttons are already gone (or the copy is). */
const ALREADY_CLEARED_ERRORS = [
  'message is not modified',
  'message to edit not found',
  'message can\'t be edited',
  'chat not found',
];

/** Minimal session data needed for telegram alerts */
export interface SessionAlertData {
  reference: string;
  fiatAmount: number;
  fiatCurrency: string;
}

interface ReceiverAlertData {
  accountNumber: string;
  bankCode: string;
  accountName: string;
  bankName?: string;
}

type TelegramInlineKeyboardButton =
  | { text: string; callback_data: string }
  // Copies `copy_text.text` to the clipboard on tap (Bot API 7.11+)
  | { text: string; copy_text: { text: string } };

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export class TelegramService {
  private readonly config: TelegramAlertConfig;
  private readonly chatIds: string[];
  private readonly baseUrl = 'https://api.telegram.org/bot';

  constructor(
    telegramConfig: TelegramAlertConfig = config.settlement.telegram,
    private readonly alertMessages: TelegramAlertMessageStore = telegramAlertMessageStore
  ) {
    this.config = telegramConfig;
    this.chatIds = [...new Set(telegramConfig.chatId.split(',').map((id) => id.trim()).filter(Boolean))];
  }

  isAllowedChat(chatId: string | number): boolean {
    return this.chatIds.includes(String(chatId));
  }

  /**
   * Check if Telegram alerts are enabled and configured
   */
  isEnabled(): boolean {
    return (
      this.config.enabled &&
      Boolean(this.config.botToken) &&
      this.chatIds.length > 0
    );
  }

  /**
   * Send to every configured chat. Returns true only if all deliveries succeed.
   */
  async sendMessage(message: string, replyMarkup?: TelegramInlineKeyboardMarkup): Promise<boolean> {
    if (!this.isEnabled()) {
      console.warn('[Telegram] Alerts disabled or not configured');
      return false;
    }

    const results = await Promise.all(this.chatIds.map((chatId) => this.sendToChat(chatId, message, replyMarkup)));
    return results.every(Boolean);
  }

  private async sendToChat(chatId: string, message: string, replyMarkup?: TelegramInlineKeyboardMarkup): Promise<boolean> {
    try {
      const url = `${this.baseUrl}${this.config.botToken}/sendMessage`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: 'HTML',
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error(`[Telegram] Failed to send message to ${chatId}:`, error);
        return false;
      }

      await this.rememberSettleButtons(chatId, response, replyMarkup);
      return true;
    } catch (error) {
      console.error(`[Telegram] Error sending message to ${chatId}:`, error);
      return false;
    }
  }

  /**
   * If the message carries a "Settlement completed" button, store its id so
   * every copy can be cleared once the session is settled. Never fails the send.
   */
  private async rememberSettleButtons(
    chatId: string,
    response: Response,
    replyMarkup?: TelegramInlineKeyboardMarkup
  ): Promise<void> {
    const reference = settleReferenceOf(replyMarkup);
    if (!reference) return;

    try {
      const body = (await response.json()) as { result?: { message_id?: number } };
      const messageId = body?.result?.message_id;
      if (typeof messageId !== 'number') return;
      await this.alertMessages.record(reference, chatId, messageId);
    } catch (error) {
      console.error(`[Telegram] Could not record alert message for ${reference} in ${chatId}:`, error);
    }
  }

  /**
   * Remove the buttons from every stored copy of the session's alerts, in
   * every chat. Copies that are already cleared or deleted count as done.
   * Never throws.
   */
  async clearSettlementButtons(reference: string): Promise<void> {
    if (!this.isEnabled()) return;

    try {
      const open = await this.alertMessages.listOpen(reference);
      if (open.length === 0) return;

      const results = await Promise.all(
        open.map(async (m) => {
          const result = await this.editReplyMarkup(m.chatId, m.messageId);
          const done =
            result.ok ||
            ALREADY_CLEARED_ERRORS.some((e) => result.description.toLowerCase().includes(e));
          if (!done) {
            console.error(
              `[Telegram] Could not clear buttons for ${reference} in ${m.chatId} (message ${m.messageId}):`,
              result.description
            );
          }
          return done ? m.id : null;
        })
      );

      await this.alertMessages.markCleared(results.filter((id): id is number => id !== null));
    } catch (error) {
      console.error(`[Telegram] Error clearing settlement buttons for ${reference}:`, error);
    }
  }

  /**
   * Send a photo or document (with an HTML caption) to every configured chat.
   * Returns true only if all deliveries succeed.
   */
  async sendFile(
    kind: 'photo' | 'document',
    file: { data: Buffer; filename: string; mimeType: string },
    caption: string,
    replyMarkup?: TelegramInlineKeyboardMarkup
  ): Promise<boolean> {
    if (!this.isEnabled()) {
      console.warn('[Telegram] Alerts disabled or not configured');
      return false;
    }

    const method = kind === 'photo' ? 'sendPhoto' : 'sendDocument';
    const results = await Promise.all(
      this.chatIds.map(async (chatId) => {
        try {
          const form = new FormData();
          form.append('chat_id', chatId);
          form.append('caption', caption);
          form.append('parse_mode', 'HTML');
          if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
          form.append(kind, new Blob([new Uint8Array(file.data)], { type: file.mimeType }), file.filename);

          const response = await fetch(`${this.baseUrl}${this.config.botToken}/${method}`, {
            method: 'POST',
            body: form,
          });

          if (!response.ok) {
            const error = await response.text();
            console.error(`[Telegram] Failed to ${method} to ${chatId}:`, error);
            return false;
          }
          await this.rememberSettleButtons(chatId, response, replyMarkup);
          return true;
        } catch (error) {
          console.error(`[Telegram] Error on ${method} to ${chatId}:`, error);
          return false;
        }
      })
    );
    return results.every(Boolean);
  }

  /**
   * Acknowledge a Telegram button press.
   */
  async answerCallbackQuery(callbackQueryId: string, text: string, showAlert = false): Promise<boolean> {
    if (!this.isEnabled()) {
      console.warn('[Telegram] Alerts disabled or not configured');
      return false;
    }

    try {
      const url = `${this.baseUrl}${this.config.botToken}/answerCallbackQuery`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
          text,
          show_alert: showAlert,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error('[Telegram] Failed to answer callback query:', error);
        return false;
      }

      return true;
    } catch (error) {
      console.error('[Telegram] Error answering callback query:', error);
      return false;
    }
  }

  /**
   * Remove or replace buttons on an existing Telegram message.
   */
  async editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    replyMarkup?: TelegramInlineKeyboardMarkup
  ): Promise<boolean> {
    if (!this.isEnabled()) {
      console.warn('[Telegram] Alerts disabled or not configured');
      return false;
    }

    const result = await this.editReplyMarkup(chatId, messageId, replyMarkup);
    if (!result.ok) {
      console.error('[Telegram] Failed to edit message reply markup:', result.description);
    }
    return result.ok;
  }

  private async editReplyMarkup(
    chatId: string | number,
    messageId: number,
    replyMarkup?: TelegramInlineKeyboardMarkup
  ): Promise<{ ok: boolean; description: string }> {
    try {
      const url = `${this.baseUrl}${this.config.botToken}/editMessageReplyMarkup`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          reply_markup: replyMarkup || { inline_keyboard: [] },
        }),
      });

      if (!response.ok) {
        return { ok: false, description: await response.text() };
      }
      return { ok: true, description: '' };
    } catch (error) {
      return { ok: false, description: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Send alert for settlement API failure
   */
  async sendSettlementFailureAlert(
    session: SessionAlertData,
    receiver: ReceiverAlertData,
    error: string
  ): Promise<boolean> {
    const message = this.formatSettlementFailure(session, receiver, error);
    return this.sendMessage(message, this.manualSettlementKeyboard(session, receiver));
  }

  /**
   * Send alert for settlement reversal
   */
  async sendSettlementReversalAlert(
    session: SessionAlertData,
    reference: string,
    reason: string
  ): Promise<boolean> {
    const message = this.formatSettlementReversal(session, reference, reason);
    return this.sendMessage(message);
  }

  /**
   * Send alert for a payout whose outcome is not yet known (lost response,
   * or declined but not yet reversed). Deliberately has no manual-settle
   * button: paying by hand while the transfer may still land would pay twice.
   */
  async sendSettlementReviewAlert(
    session: SessionAlertData,
    reference: string,
    reason: string
  ): Promise<boolean> {
    return this.sendMessage(this.formatSettlementReview(session, reference, reason));
  }

  formatSettlementReview(
    session: SessionAlertData,
    reference: string,
    reason: string
  ): string {
    const amount = session.fiatAmount.toLocaleString();

    return `
<b>Settlement Needs Review</b>

<b>Session:</b> ${this.escapeHtml(session.reference)}
<b>Amount:</b> ${this.escapeHtml(session.fiatCurrency)} ${amount}
<b>Reference:</b> <code>${this.escapeHtml(reference)}</code>

<b>Status:</b> ${this.escapeHtml(reason)}

<b>Do NOT pay manually yet.</b> The transfer may still land. Look up the reference in the provider dashboard first.
    `.trim();
  }

  /**
   * Format settlement failure message
   */
  formatSettlementFailure(
    session: SessionAlertData,
    receiver: ReceiverAlertData,
    error: string
  ): string {
    const bankDisplay = this.escapeHtml(receiver.bankName || receiver.bankCode);
    // Raw number (no thousands separators) so it pastes cleanly into a bank app
    const amount = String(session.fiatAmount);
    const fiatCurrency = this.escapeHtml(session.fiatCurrency);
    const reference = this.escapeHtml(session.reference);
    const accountNumber = this.escapeHtml(receiver.accountNumber);
    const accountName = this.escapeHtml(receiver.accountName);

    // <code> values copy individually on tap; the Copy buttons below copy
    // the exact value on every client, regardless of how the text is selected
    return `
<b>Manual Settlement Required</b>

<b>Session:</b> ${reference}
<b>Amount (${fiatCurrency}):</b> <code>${amount}</code>
<b>Account:</b> <code>${accountNumber}</code>
<b>Bank:</b> <code>${bankDisplay}</code>
<b>Name:</b> ${accountName}

<b>Error:</b> ${this.escapeHtml(error)}

Use the Copy buttons below, then mark the settlement completed after manual payment.
    `.trim();
  }

  /**
   * Format settlement reversal message
   */
  formatSettlementReversal(
    session: SessionAlertData,
    reference: string,
    reason: string
  ): string {
    const amount = session.fiatAmount.toLocaleString();
    const sessionReference = this.escapeHtml(session.reference);
    const fiatCurrency = this.escapeHtml(session.fiatCurrency);
    const escapedReference = this.escapeHtml(reference);

    return `
<b>Settlement Reversed</b>

<b>Session:</b> ${sessionReference}
<b>Amount:</b> ${fiatCurrency} ${amount}
<b>Reference:</b> ${escapedReference}

<b>Reason:</b> ${this.escapeHtml(reason)}

<b>Action Required:</b> Investigate and resolve manually.
    `.trim();
  }

  /**
   * Escape HTML special characters
   */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  manualSettlementKeyboard(
    session: SessionAlertData,
    receiver: ReceiverAlertData
  ): TelegramInlineKeyboardMarkup {
    // copy_text payloads are plain text (not HTML) and capped at 256 chars
    const copyButton = (label: string, value: string) => ({
      text: label,
      copy_text: { text: value.slice(0, 256) },
    });

    return {
      inline_keyboard: [
        [
          copyButton('Copy amount', String(session.fiatAmount)),
          copyButton('Copy account', receiver.accountNumber),
        ],
        [
          copyButton('Copy bank', receiver.bankName || receiver.bankCode),
        ],
        [
          { text: 'Settlement completed', callback_data: `${SETTLE_CALLBACK_PREFIX}${session.reference}` },
        ],
      ],
    };
  }
}

/** The session reference behind a keyboard's "Settlement completed" button, if any. */
function settleReferenceOf(replyMarkup?: TelegramInlineKeyboardMarkup): string | null {
  for (const row of replyMarkup?.inline_keyboard ?? []) {
    for (const button of row) {
      if ('callback_data' in button && button.callback_data.startsWith(SETTLE_CALLBACK_PREFIX)) {
        return button.callback_data.slice(SETTLE_CALLBACK_PREFIX.length) || null;
      }
    }
  }
  return null;
}

export const telegramService = new TelegramService();
