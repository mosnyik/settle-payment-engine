-- Telegram Alert Messages Migration
-- Run: mysql -u root -p 2settle < src/services/payment-engine/settlement/migrations/004_create_telegram_alert_messages.sql
--
-- Settlement alerts go to every chat in TELEGRAM_CHAT_ID, one copy each.
-- Telegram doesn't link those copies, so we remember each copy's message_id:
-- once a session is settled, the "Settlement completed" (and Copy) buttons
-- are removed from every copy, not just the one that was tapped.

CREATE TABLE IF NOT EXISTS telegram_alert_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  reference VARCHAR(64) NOT NULL,
  chat_id VARCHAR(32) NOT NULL,
  message_id BIGINT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  cleared_at TIMESTAMP NULL DEFAULT NULL,

  INDEX idx_telegram_alert_reference (reference, cleared_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
