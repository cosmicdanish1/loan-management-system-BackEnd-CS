import { BadRequestException, ConflictException } from '@nestjs/common';
import { DemandGenerationService } from '../../../src/modules/transaction/services-v2/demand-generation.service';

const build = (opts: {
  existing?: string[]; // members that already have demand for the month (ES-759)
  members?: any[];
  loans?: any[];
  refused?: any[]; // loans left out because the instalment is not a sensible amount (ES-1070)
  failOn?: string;
} = {}) => {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const qr: any = {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      if (opts.failOn && sql.includes(opts.failOn)) throw new Error('db down');
      if (sql.includes('LOCK TABLE')) return [];
      if (sql.includes('DISTINCT CAST(mbno')) return (opts.existing ?? []).map((m) => ({ mbno: m }));
      if (sql.includes('FROM member_master')) return opts.members ?? [];
      if (sql.includes('FROM loan_master') && sql.includes('loancaseno')) return opts.refused ?? [];
      if (sql.includes('FROM loan_master')) return opts.loans ?? [];
      if (sql.includes('MAX(dmnd_srno)')) return [{ next_serial: '5' }];
      return [];
    }),
  };
  const dataSource: any = { createQueryRunner: jest.fn().mockReturnValue(qr) };
  const service = new DemandGenerationService({} as any, dataSource);
  return { service, qr, dataSource, calls };
};

const dto = (over: Partial<Record<string, any>> = {}) => ({ month: 'APR', year: '2026', divisionRO: '', ...over });

describe('DemandGenerationService validation', () => {
  it('rejects an unknown month', async () => {
    const { service, dataSource } = build();
    await expect(service.generateDemand(dto({ month: 'XYZ' }))).rejects.toBeInstanceOf(BadRequestException);
    expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('rejects a year that is not four digits or is far outside the allowed window', async () => {
    const { service } = build();
    await expect(service.generateDemand(dto({ year: '26' }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.generateDemand(dto({ year: '1899' }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.generateDemand(dto({ year: '2999' }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a lower-case month name', async () => {
    const { service } = build();
    await expect(service.generateDemand(dto({ month: ' apr ' }))).resolves.toMatchObject({ success: true });
  });
});

describe('DemandGenerationService generation', () => {
  it('ES-759: refuses with 409 when every selected member already has the month, and writes nothing', async () => {
    const { service, qr, calls } = build({ existing: ['1001'], members: [{ mbno: 1001, officeno: '1' }], loans: [{ mbno: '1001', total_emi: '450' }] });
    await expect(service.generateDemand(dto())).rejects.toBeInstanceOf(ConflictException);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(calls.filter((c) => c.sql.includes('INSERT INTO demand_master'))).toHaveLength(0);
  });

  it('ES-759: a month with one earlier (scoped) row still generates the other members', async () => {
    const { service, calls } = build({
      existing: ['1001'],
      members: [{ mbno: 1001, officeno: '1' }, { mbno: 1002, officeno: '1' }],
      loans: [{ mbno: '1001', total_emi: '450' }, { mbno: '1002', total_emi: '300' }],
    });
    const r: any = await service.generateDemand(dto());
    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO demand_master'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params![2]).toBe('1002');
    expect(r).toMatchObject({ success: true, generated: 1, alreadyExisted: 1 });
  });

  it('creates one demand per member with an active loan and skips members without one', async () => {
    const { service, calls } = build({
      members: [{ mbno: 1001, officeno: '1' }, { mbno: '1002', officeno: '2' }],
      loans: [{ mbno: '1001', total_emi: '450.50' }, { mbno: 1002, total_emi: '0' }],
    });

    const result = await service.generateDemand(dto());

    expect(result.message).toBe('Successfully generated demand for 1 members for APR 2026.');
    const inserts = calls.filter(({ sql }) => sql.includes('INSERT INTO demand_master'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params).toEqual([4, 2026, '1001', '1', 5, 450.5, 0, 0, 0, 450.5, 0, 0, 0, 0]);
  });

  it('scopes generation to the supplied member list', async () => {
    const { service, calls } = build({ members: [{ mbno: 1001, officeno: '1' }], loans: [{ mbno: 1001, total_emi: '10' }] });

    await service.generateDemand(dto({ memberNos: ['1001', '1002'], divisionRO: '1' }));

    const memberQuery = calls.find(({ sql }) => sql.includes('FROM member_master'));
    expect(memberQuery?.params).toEqual(['1', ['1001', '1002']]);
  });

  it('rolls back and wraps a write failure', async () => {
    const { service, qr } = build({
      members: [{ mbno: 1001, officeno: '1' }],
      loans: [{ mbno: 1001, total_emi: '10' }],
      failOn: 'INSERT INTO demand_master',
    });
    await expect(service.generateDemand(dto())).rejects.toThrow(/Failed to generate demand/);
    expect(qr.rollbackTransaction).toHaveBeenCalled();
    expect(qr.release).toHaveBeenCalled();
  });
});

describe('ES-1070: generation splits by loan type and leaves out nonsense instalments', () => {
  it('puts each loan type instalment in its own column and the total on the row', async () => {
    const { service, calls } = build({
      members: [{ mbno: 1001, officeno: '1' }],
      loans: [{ mbno: '1001', kind: 'rln', total_emi: '1000' }, { mbno: '1001', kind: 'eln', total_emi: '250.5' }, { mbno: '1001', kind: 'aln', total_emi: '100' }],
    });
    await service.generateDemand(dto());
    const ins = calls.find((c) => c.sql.includes('INSERT INTO demand_master'))!;
    // [month, year, mbno, office, serial, rln, eln, aln, mln, total, rlnIntt, elnIntt, alnIntt, mlnIntt]
    expect(ins.params!.slice(5)).toEqual([1000, 250.5, 100, 0, 1350.5, 0, 0, 0, 0]);
  });

  it('asks only for loans with an instalment up to the maximum and reports the refused ones', async () => {
    const { service, calls } = build({
      members: [{ mbno: 1001, officeno: '1' }],
      loans: [{ mbno: '1001', kind: 'rln', total_emi: '500' }],
      refused: [{ loancaseno: 889380, mbno: '1002', instal_amt: '99999999' }],
    });
    const r: any = await service.generateDemand(dto());
    const q = calls.find((c) => c.sql.includes('FROM loan_master') && !c.sql.includes('loancaseno'))!;
    expect(q.sql).toMatch(/instal_amt > 0 AND instal_amt <= 10000000/);
    expect(r.refusedLoans).toEqual([{ loancaseno: '889380', mbno: '1002', instalment: 99999999 }]);
    expect(r.message).toContain('889380');
  });
});
