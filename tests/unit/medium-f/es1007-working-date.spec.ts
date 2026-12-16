import { GroupInsuranceService } from '../../../src/modules/group-insurance/group-insurance.service';

describe('ES-1007 Group Insurance context uses the Day-End working date', () => {
  const build = (workingDate: string | null) => {
    const query = jest.fn(async (sql: string) => {
      if (/getworkingdate/.test(sql)) return workingDate ? [{ d: workingDate }] : [];
      if (/FROM yearend/.test(sql)) return [
        { yearcode: 2, fy_start: '2026-04-01', fy_end: '2027-03-31', closed_at: null },
        { yearcode: 1, fy_start: '2025-04-01', fy_end: '2026-03-31', closed_at: null },
      ];
      return [];
    });
    const svc: any = Object.create(GroupInsuranceService.prototype);
    svc.dataSource = { query };
    svc.runs = jest.fn().mockResolvedValue([]);
    return svc;
  };
  it('picks the year of the working date, not of the PC clock', async () => {
    const r = await build('2025-08-26').context();
    expect(r.today).toBe('2025-08-26');
    expect(r.currentYearcode).toBe(1);
  });
  it('falls back to the PC date when Day-End is not set up', async () => {
    const r = await build(null).context();
    expect(r.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
