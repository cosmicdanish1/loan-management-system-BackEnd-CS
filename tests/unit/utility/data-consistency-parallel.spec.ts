import { DataConsistencyService } from '../../../src/modules/utility/services/data-consistency.service';

// The nine checks run a few at a time (not one after another, not all at once) and the report keeps its order.
describe('DataConsistencyService report runs checks in parallel (max 4)', () => {
  it('never runs more than 4 checks at once, still runs all 9, and keeps the order', async () => {
    const service = new DataConsistencyService({} as any) as any;
    let running = 0, peak = 0;
    const names = ['orphans', 'balance', 'rdcd', 'dups', 'integrity', 'rules', 'refs', 'dates', 'numbers'];
    const methods = ['checkOrphanedRecords', 'checkBalanceConsistency', 'checkRdCdBalanceDrift', 'checkDuplicateRecords',
      'checkDataIntegrity', 'checkBusinessRuleViolations', 'checkReferentialIntegrity', 'checkDateConsistency', 'checkNumericalConsistency'];
    methods.forEach((m, i) => {
      service[m] = async () => {
        running++; peak = Math.max(peak, running);
        await new Promise(r => setTimeout(r, 10 + (i % 3) * 5));
        running--;
        return { checkName: names[i], status: 'PASS', message: '', affectedRecords: 0, fixAvailable: false };
      };
    });
    const report = await service.runConsistencyChecks();
    expect(report.checks.map((c: any) => c.checkName)).toEqual(names);
    expect(report.totalChecks).toBe(9);
    expect(report.overallStatus).toBe('HEALTHY');
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
