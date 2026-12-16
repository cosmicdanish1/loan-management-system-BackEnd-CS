import { BadRequestException } from '@nestjs/common';
import { ensureRdVoucherEffects, recordRdEffect, resetRdVoucherEffectsCache, undoRdVoucherEffects } from '../../../src/modules/rd/rd-voucher-effects';

// ES-844: reversing an RD/CD counter payment or withdrawal voucher restores rd_installment_ledger / rd_balance_events.
interface World { effects?: any[]; inst?: Record<number, { paid: number; withdrawn: number }>; byReceipt?: any[]; lastEventId?: number | null }
function mk(w: World = {}) {
  const calls: Array<[string, any[] | undefined]> = [];
  const runner = {
    query: jest.fn(async (sql: string, p?: any[]) => {
      calls.push([sql, p]);
      if (/FROM rd_voucher_effects WHERE voucher_no/.test(sql)) return w.effects ?? [];
      if (/FROM rd_installment_ledger WHERE receipt_no/.test(sql)) return w.byReceipt ?? [];
      if (/SELECT paid_amount, withdrawn_amount FROM rd_installment_ledger/.test(sql)) { const r = w.inst?.[p![0]]; return r ? [{ paid_amount: r.paid, withdrawn_amount: r.withdrawn }] : []; }
      if (/SELECT withdrawn_amount FROM rd_installment_ledger/.test(sql)) { const r = w.inst?.[p![0]]; return r ? [{ withdrawn_amount: r.withdrawn }] : []; }
      if (/FROM rd_balance_events WHERE \(mbno, yearcode\)/.test(sql)) return w.lastEventId == null ? [] : [{ id: w.lastEventId }];
      return [];
    }),
  };
  return { runner, calls };
}
const upd = (calls: any[], re: RegExp) => calls.filter((c) => re.test(c[0]));
beforeEach(() => resetRdVoucherEffectsCache());

describe('ES-844 RD/CD voucher effects', () => {
  it('creates its table once', async () => {
    const t = mk(); await ensureRdVoucherEffects(t.runner); await ensureRdVoucherEffects(t.runner);
    expect(upd(t.calls, /CREATE TABLE IF NOT EXISTS rd_voucher_effects/)).toHaveLength(1);
  });
  it('records nothing without a voucher number or an amount', async () => {
    const t = mk(); await recordRdEffect(t.runner, undefined, 'PAID', 10); await recordRdEffect(t.runner, 'V1', 'PAID', 0);
    expect(upd(t.calls, /INSERT INTO rd_voucher_effects/)).toHaveLength(0);
  });
  it('a counter payment: the paid amount of that month goes down by what the voucher paid and the receipt is cleared', async () => {
    const t = mk({ effects: [{ kind: 'PAID', installment_id: 7, event_id: null, amount: '500' }], inst: { 7: { paid: 500, withdrawn: 0 } } });
    expect(await undoRdVoucherEffects(t.runner, 'VCH646', 'RD_CD_COUNTER', 500)).toEqual({ restored: 1 });
    const u = upd(t.calls, /UPDATE rd_installment_ledger SET paid_amount/)[0];
    expect(u[1][0]).toBe(0); expect(u[1][1]).toBe('VCH646'); expect(u[1][3]).toBe(7);
  });
  it('a second payment into the same month only takes back its own part', async () => {
    const t = mk({ effects: [{ kind: 'PAID', installment_id: 7, event_id: null, amount: '200' }], inst: { 7: { paid: 700, withdrawn: 0 } } });
    await undoRdVoucherEffects(t.runner, 'VCH2', 'RD_CD_COUNTER', 200);
    expect(upd(t.calls, /UPDATE rd_installment_ledger SET paid_amount/)[0][1][0]).toBe(500);
  });
  it('is refused when money of that month has already been withdrawn', async () => {
    const t = mk({ effects: [{ kind: 'PAID', installment_id: 7, event_id: null, amount: '500' }], inst: { 7: { paid: 500, withdrawn: 300 } } });
    await expect(undoRdVoucherEffects(t.runner, 'VCH646', 'RD_CD_COUNTER', 500)).rejects.toThrow(/Reverse the withdrawal voucher first/);
    expect(upd(t.calls, /UPDATE rd_installment_ledger/)).toHaveLength(0);
  });
  it('an old counter voucher (no record) is found by its receipt number and the voucher amount', async () => {
    const t = mk({ byReceipt: [{ id: 9 }], inst: { 9: { paid: 500, withdrawn: 0 } } });
    expect(await undoRdVoucherEffects(t.runner, 'VCH1', 'RD_CD_COUNTER', 500)).toEqual({ restored: 1 });
  });
  it('an old counter voucher whose month cannot be identified is refused', async () => {
    await expect(undoRdVoucherEffects(mk({ byReceipt: [] }).runner, 'VCH1', 'RD_CD_COUNTER', 500)).rejects.toBeInstanceOf(BadRequestException);
  });
  it('a withdrawal: withdrawn_amount goes back down on every month it took from', async () => {
    const t = mk({ effects: [{ kind: 'WITHDRAWN_INST', installment_id: 3, event_id: null, amount: '400' }, { kind: 'WITHDRAWN_INST', installment_id: 4, event_id: null, amount: '600' }],
      inst: { 3: { paid: 500, withdrawn: 400 }, 4: { paid: 600, withdrawn: 600 } } });
    expect(await undoRdVoucherEffects(t.runner, 'VCH651', 'RD_CD_WITHDRAWAL', 1000)).toEqual({ restored: 2 });
    expect(upd(t.calls, /SET withdrawn_amount = GREATEST/).map((c) => [c[1][0], c[1][2]])).toEqual([[400, 3], [600, 4]]);
  });
  it('a withdrawal from the opening pot deletes its event when it is the latest one', async () => {
    const t = mk({ effects: [{ kind: 'WITHDRAWN_POT', installment_id: null, event_id: 55, amount: '250' }], lastEventId: 55 });
    expect(await undoRdVoucherEffects(t.runner, 'VCH5', 'RD_CD_WITHDRAWAL', 250)).toEqual({ restored: 1 });
    expect(upd(t.calls, /DELETE FROM rd_balance_events WHERE id = \$1/)[0][1]).toEqual([55]);
  });
  it('a pot withdrawal with a later event after it is refused (history is not cut in the middle)', async () => {
    const t = mk({ effects: [{ kind: 'WITHDRAWN_POT', installment_id: null, event_id: 55, amount: '250' }], lastEventId: 60 });
    await expect(undoRdVoucherEffects(t.runner, 'VCH5', 'RD_CD_WITHDRAWAL', 250)).rejects.toThrow(/later RD balance event/);
    expect(upd(t.calls, /DELETE FROM rd_balance_events/)).toHaveLength(0);
  });
  it('an old withdrawal voucher (nothing recorded) is refused with a clear reason', async () => {
    await expect(undoRdVoucherEffects(mk().runner, 'VCH9', 'RD_CD_WITHDRAWAL', 100)).rejects.toThrow(/passed before reversals were tracked/);
  });
  it('other vouchers are left alone', async () => {
    const t = mk(); expect(await undoRdVoucherEffects(t.runner, 'V1', 'SOMETHING_ELSE', 1)).toEqual({ restored: 0 });
    expect(t.calls).toHaveLength(0);
  });
});
