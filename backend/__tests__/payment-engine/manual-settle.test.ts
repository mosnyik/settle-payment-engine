import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  settleAffectedRows: 1,
  executed: [] as Array<{ sql: string; params: unknown[] }>,
}));

vi.mock('../../src/lib/mysql', () => {
  const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
    db.executed.push({ sql, params });
    if (sql.includes('FROM payment_sessions WHERE reference = ?')) return [[db.session].filter(Boolean)];
    if (sql.includes("status = 'settling'") && sql.includes('UPDATE payment_sessions')) {
      return [{ affectedRows: db.settleAffectedRows }];
    }
    if (sql.includes('INSERT INTO settlement_attempts')) return [{ insertId: 1 }];
    return [{ affectedRows: 1 }];
  });
  const pool = { execute, query: execute };
  return { pool, default: pool };
});

vi.mock('../../src/services/payment-engine/payment-webhook.service', () => ({
  sendPaymentWebhook: vi.fn().mockResolvedValue(undefined),
}));

import { SettlementService } from '../../src/services/payment-engine/settlement/settlement.service';
import type { SettlementConfig } from '../../src/services/payment-engine/settlement/types';

describe('SettlementService.manualSettle', () => {
  let telegram: { clearSettlementButtons: ReturnType<typeof vi.fn> };
  let service: SettlementService;

  beforeEach(() => {
    db.executed = [];
    db.settleAffectedRows = 1;
    db.session = { id: 'pay_1', reference: '2S-ABC123', status: 'settling', fiat_amount: '150000', settled_fiat_amount: null };
    telegram = { clearSettlementButtons: vi.fn().mockResolvedValue(undefined) };
    service = new SettlementService({ enabled: true } as unknown as SettlementConfig, {} as any, telegram as any, {} as any, {} as any);
  });

  const sqlRan = (fragment: string) => db.executed.filter((e) => e.sql.includes(fragment));

  it('settles and clears the buttons on every alert copy', async () => {
    expect(await service.manualSettle('2S-ABC123')).toEqual({ success: true, message: 'Session marked as settled' });
    expect(telegram.clearSettlementButtons).toHaveBeenCalledWith('2S-ABC123');
    expect(sqlRan('INSERT INTO settlement_attempts')).toHaveLength(1);
  });

  it('does not settle twice when another tap won the race', async () => {
    db.settleAffectedRows = 0;
    expect(await service.manualSettle('2S-ABC123')).toEqual({ success: false, message: 'Already settled' });
    expect(telegram.clearSettlementButtons).not.toHaveBeenCalled();
    expect(sqlRan('INSERT INTO settlement_attempts')).toHaveLength(0);
  });

  it('reports an already-settled session as such', async () => {
    db.session = { ...db.session, status: 'settled' };
    expect(await service.manualSettle('2S-ABC123')).toEqual({ success: false, message: 'Already settled' });
    expect(sqlRan('UPDATE payment_sessions')).toHaveLength(0);
  });

  it('still settles if clearing the buttons fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    telegram.clearSettlementButtons.mockRejectedValue(new Error('Telegram down'));
    expect((await service.manualSettle('2S-ABC123')).success).toBe(true);
    expect(sqlRan('INSERT INTO settlement_attempts')).toHaveLength(1);
  });
});
