import { JottingReportService } from '../../../src/modules/jotting-report/jotting-report.service';

const build = (result: any[] | Error = []) => {
  const dataSource: any = {
    query: result instanceof Error
      ? jest.fn().mockRejectedValue(result)
      : jest.fn().mockResolvedValue(result),
  };
  return { service: new JottingReportService(dataSource), dataSource };
};

describe('JottingReportService lists', () => {
  it('returns head masters as selected', async () => {
    const rows = [{ code: 'A1001', headName: 'Cash in Hand', headtype: 'A', parentCode: null }];
    const { service } = build(rows);
    await expect(service.getHeadMasters()).resolves.toEqual(rows);
  });

  it('reduces the wing list to wing names', async () => {
    const { service } = build([{ wingNo: 1, wingName: 'Main' }, { wingNo: 2, wingName: 'North' }]);
    await expect(service.getWingList()).resolves.toEqual(['Main', 'North']);
  });

  it('returns office numbers as strings', async () => {
    const { service } = build([{ officeNo: 1 }, { officeNo: 12 }]);
    await expect(service.getOfficeList()).resolves.toEqual(['1', '12']);
  });

  it.each([
    ['getHeadMasters', /Failed to fetch head masters/],
    ['getWingList', /Failed to fetch wings/],
    ['getOfficeList', /Failed to fetch offices/],
  ])('wraps a database failure from %s', async (method, message) => {
    const { service } = build(new Error('db down'));
    await expect((service as any)[method]()).rejects.toThrow(message as RegExp);
  });
});

// The report asks the head master for the head type first, then runs one balance query.
const routed = (headType: string, pflag = '', rows: any[] = []) => {
  const dataSource: any = {
    query: jest.fn(async (sql: string) => (/FROM headmaster WHERE code = \$1/.test(sql) ? (headType === '__none__' ? [] : [{ headType, pflag }]) : rows)),
  };
  return { service: new JottingReportService(dataSource), dataSource };
};
const mainSql = (ds: any): string => String(ds.query.mock.calls[1][0]);
const mainParams = (ds: any): any[] => ds.query.mock.calls[1][1];

describe('JottingReportService report (legacy Pr_JottingReport)', () => {
  it('binds the head and the as-on date first and defaults to member-number order', async () => {
    const { service, dataSource } = routed('OTH', '', [{ memberNo: 1001, memberName: 'Asha Patil', balance: '250.00' }]);
    const rows = await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14' });
    expect(rows).toHaveLength(1);
    expect(dataSource.query.mock.calls[0][1]).toEqual(['A1019']);
    expect(mainParams(dataSource)).toEqual(['A1019', '2026-11-14']);
    expect(mainSql(dataSource)).toContain('l.code = $1');
    expect(mainSql(dataSource)).toContain('l.trans_date::date <= $2::date');
    expect(mainSql(dataSource)).toContain('ORDER BY "memberNo"');
  });

  it('leaves members whose balance is zero out, as the legacy does', async () => {
    const { service, dataSource } = routed('OTH');
    await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14' });
    expect(mainSql(dataSource)).toContain('WHERE t."balance" <> 0');
  });

  it('wing and office filters are bound parameters after the head and the date', async () => {
    const { service, dataSource } = routed('OTH');
    await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14', wingNo: '1', officeNo: '1' });
    expect(mainSql(dataSource)).toContain('mm.wingno::text = $3::text');
    expect(mainSql(dataSource)).toContain('mm.officeno::text = $4::text');
    expect(mainParams(dataSource)).toEqual(['A1019', '2026-11-14', '1', '1']);
  });

  it('the older name-based filters still work', async () => {
    const { service, dataSource } = routed('OTH');
    await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14', wingName: 'Main', officeName: '12' });
    expect(mainSql(dataSource)).toContain('wm.wname = $3');
    expect(mainSql(dataSource)).toContain('mm.officeno::text = $4::text');
    expect(mainParams(dataSource)).toEqual(['A1019', '2026-11-14', 'Main', '12']);
  });

  it('sorts by member name only when asked', async () => {
    const { service, dataSource } = routed('OTH');
    await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14', sortBy: 'Name' });
    expect(mainSql(dataSource)).toContain('ORDER BY "memberName"');
  });

  it('counts legacy receipt / payment rows as credit / debit, like the Day Book', async () => {
    const { service, dataSource } = routed('OTH');
    await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14' });
    expect(mainSql(dataSource)).toContain("l.trans_type IN ('CR', 'R')");
    expect(mainSql(dataSource)).toContain("l.trans_type IN ('DR', 'P')");
  });

  it('I and L heads are credit-normal (credit - debit); A and E heads are debit-normal (debit - credit)', async () => {
    for (const [code, expected] of [['L1004', 'mv.cr - mv.dr'], ['I1002', 'mv.cr - mv.dr'], ['A1047', 'mv.dr - mv.cr'], ['E1026', 'mv.dr - mv.cr']] as const) {
      const { service, dataSource } = routed('OTH');
      await service.getJottingReport({ headCode: code, asOnDate: '2026-11-14' });
      expect(mainSql(dataSource)).toContain(`op.ob + ${expected}`);
    }
  });

  it('a head with another first letter takes its direction from the head pflag', async () => {
    const a = routed('OTH', 'A'); await a.service.getJottingReport({ headCode: 'X9999', asOnDate: '2026-11-14' });
    expect(mainSql(a.dataSource)).toContain('mv.dr - mv.cr');
    const b = routed('OTH', 'L'); await b.service.getJottingReport({ headCode: 'X9999', asOnDate: '2026-11-14' });
    expect(mainSql(b.dataSource)).toContain('mv.cr - mv.dr');
  });

  it('loan heads start from the loan master opening balance of their own loan type', async () => {
    for (const t of ['RLN', 'ALN', 'MLN', 'ELN', 'EDL', 'SLN', 'FLN']) {
      const { service, dataSource } = routed(t);
      await service.getJottingReport({ headCode: 'A1002', asOnDate: '2026-11-14' });
      expect(mainSql(dataSource)).toContain(`FROM loan_master WHERE loantype = '${t}' GROUP BY mbno`);
      expect(mainSql(dataSource)).not.toContain('flg_retire'); // the legacy lists retired members' loans too
    }
  });

  it('share, FRS 1, FRS 2 and compulsory deposit start from the funds master opening column', async () => {
    const cols: Record<string, string> = { SHR: 'shareopbal', MD: 'mdopbal', MD1: 'md1_opbal', MD2: 'md2_opbal', CD: 'cdopbal' };
    for (const [t, col] of Object.entries(cols)) {
      const { service, dataSource } = routed(t);
      await service.getJottingReport({ headCode: 'L1001', asOnDate: '2026-11-14' });
      expect(mainSql(dataSource)).toContain(`MAX(COALESCE(${col}, 0)) AS ob FROM fundsmaster GROUP BY mbno`);
    }
  });

  it('retired members are left out of FRS and deposit heads but not the share head', async () => {
    const md = routed('MD'); await md.service.getJottingReport({ headCode: 'L1002', asOnDate: '2026-11-14' });
    expect(mainSql(md.dataSource)).toContain("COALESCE(UPPER(TRIM(mm.flg_retire)), 'N') = 'N'");
    const shr = routed('SHR'); await shr.service.getJottingReport({ headCode: 'L1001', asOnDate: '2026-11-14' });
    expect(mainSql(shr.dataSource)).not.toContain('flg_retire');
  });

  it('every other head (OTH, BANK, unknown, no head row) has no opening balance and lists all members', async () => {
    for (const t of ['OTH', 'BANK', '', '__none__']) {
      const { service, dataSource } = routed(t);
      await service.getJottingReport({ headCode: 'A1019', asOnDate: '2026-11-14' });
      expect(mainSql(dataSource)).toContain('SELECT mbno, 0 AS ob FROM member_master');
    }
  });

  it('wraps a report query failure', async () => {
    const dataSource: any = { query: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(new JottingReportService(dataSource).getJottingReport({ headCode: 'L1001', asOnDate: '2026-11-14' }))
      .rejects.toThrow(/Failed to generate jotting report/);
  });
});
