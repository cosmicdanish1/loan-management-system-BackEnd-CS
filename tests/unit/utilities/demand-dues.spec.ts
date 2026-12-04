// ES-27: the Demand Receipt window loads the member's demand for the month as receipt rows (read-only).
import { BadRequestException } from '@nestjs/common';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';

const build = (rows: any[]) => {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const ds: any = { query: jest.fn(async (sql: string, params?: any[]) => { calls.push({ sql, params }); return rows; }) };
  return { svc: new UtilitiesService(ds, {} as any, {} as any), calls };
};
const row = (o: any = {}) => ({ posted: 'N', cd: 0, md: 0, md1: 0, shr: 0, rln_p: 0, rln_i: 0, aln_p: 0, aln_i: 0, total: 0, ...o });

describe('UtilitiesService getDemandDues (ES-27)', () => {
  it('maps deposits and loan principal / interest to their heads and skips zero amounts', async () => {
    const { svc } = build([row({ cd: 1000, md: 100, rln_p: 2000, rln_i: 240, total: 3340 })]);
    const r = await svc.getDemandDues('610031566', 'NOV', 2026);
    expect(r).toMatchObject({ found: true, posted: false, total: 3340, unmappedAmount: 0 });
    expect(r.lines.map(l => [l.code, l.accType, l.amount])).toEqual([['L1004', 'CD', 1000], ['L1002', 'MD', 100], ['A1002', 'RLN', 2000], ['I1013', 'OTH', 240]]);
  });

  it('reports the demand that is on other heads so it is added by hand knowingly', async () => {
    const { svc } = build([row({ cd: 1000, total: 1100 })]);
    expect((await svc.getDemandDues('1', 'JAN', 2026)).unmappedAmount).toBe(100);
  });

  it('says so when no demand exists, and when it is already posted', async () => {
    expect(await build([]).svc.getDemandDues('1', 'JAN', 2026)).toMatchObject({ found: false, lines: [] });
    expect(await build([row({ posted: 'Y', cd: 5, total: 5 })]).svc.getDemandDues('1', 'JAN', 2026)).toMatchObject({ found: true, posted: true });
  });

  it('only reads the generated demand (hand-entered H rows are excluded) for the chosen month and year', async () => {
    const { svc, calls } = build([row()]);
    await svc.getDemandDues('610031566', 'MAR', 2026);
    expect(calls[0].sql).toContain("<> 'H'");
    expect(calls[0].params).toEqual(['610031566', 2026, 3]);
  });

  it('refuses a missing member, a bad month and a bad year', async () => {
    const { svc } = build([]);
    await expect(svc.getDemandDues('', 'JAN', 2026)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.getDemandDues('1', 'XYZ', 2026)).rejects.toThrow(/demand month/);
    await expect(svc.getDemandDues('1', 'JAN', 1900)).rejects.toThrow(/demand year/);
  });
});
