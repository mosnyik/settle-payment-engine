/**
 * Remembers which Telegram messages carry settlement buttons for a session,
 * one row per chat copy, so they can all be cleared once it is settled.
 * Table: telegram_alert_messages (settlement migration 004).
 */

import { RowDataPacket } from 'mysql2';
import { pool } from '../../../lib/mysql';

export interface TelegramAlertMessage {
  id: number;
  chatId: string;
  messageId: number;
}

export interface TelegramAlertMessageStore {
  record(reference: string, chatId: string, messageId: number): Promise<void>;
  listOpen(reference: string): Promise<TelegramAlertMessage[]>;
  markCleared(ids: number[]): Promise<void>;
}

export class MysqlTelegramAlertMessageStore implements TelegramAlertMessageStore {
  async record(reference: string, chatId: string, messageId: number): Promise<void> {
    await pool.execute(
      `INSERT INTO telegram_alert_messages (reference, chat_id, message_id) VALUES (?, ?, ?)`,
      [reference, chatId, messageId]
    );
  }

  async listOpen(reference: string): Promise<TelegramAlertMessage[]> {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT id, chat_id, message_id FROM telegram_alert_messages
       WHERE reference = ? AND cleared_at IS NULL`,
      [reference]
    );
    return rows.map((r) => ({ id: Number(r.id), chatId: String(r.chat_id), messageId: Number(r.message_id) }));
  }

  async markCleared(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await pool.execute(
      `UPDATE telegram_alert_messages SET cleared_at = NOW()
       WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
  }
}

export const telegramAlertMessageStore = new MysqlTelegramAlertMessageStore();
