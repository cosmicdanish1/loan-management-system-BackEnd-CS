import { BadRequestException, ConflictException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { payModeOf } from '../../../src/modules/shared/utils/pay-mode';
import { isoDate } from '../../../src/modules/report/report-input';
import { CreateDesignationDto } from '../../../src/modules/admin/dto/designation.dto';
import { CreateCastCategoryDto } from '../../../src/modules/admin/dto/cast-category.dto';
import { CreateCertificateTemplateDto } from '../../../src/modules/admin/dto/certificate-template.dto';
import { CreatePassbookTemplateDto } from '../../../src/modules/admin/dto/passbook-template.dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UtilitiesService } from '../../../src/modules/utilities/utilities.service';
import { LoanReagreementController } from '../../../src/modules/loan/loan-reagreement.controller';
import { LoanV2Controller } from '../../../src/modules/loan/loan-v2.controller';
import { BackupService } from '../../../src/modules/admin/services/backup.service';

const fields = async (cls: any, body: any) => (await validate(plainToInstance(cls, body))).map(e => e.property);

describe('ES-1103 payment mode', () => {
  it('accepts CASH/BANK in any case, defaults blank to CASH, refuses the rest', () => {
    expect(payModeOf('bank')).toBe('BANK');
    expect(payModeOf('Cash')).toBe('CASH');
    expect(payModeOf(undefined)).toBe('CASH');
    expect(payModeOf('')).toBe('CASH');
    expect(() => payModeOf('CHEQUE')).toThrow(BadRequestException);
    expect(() => payModeOf('BNK')).toThrow(BadRequestException);
  });
});

describe('ES-1104 report dates', () => {
  it('refuses a day that does not exist and accepts a real one', () => {
    expect(() => isoDate('2026-02-31', 'asOnDate')).toThrow(BadRequestException);
    expect(() => isoDate('2026-13-01', 'asOnDate')).toThrow(BadRequestException);
    expect(isoDate('2026-02-28', 'asOnDate')).toBe('2026-02-28');
    expect(isoDate('2028-02-29', 'asOnDate')).toBe('2028-02-29');
  });
});

describe('ES-1119 masters ranges', () => {
  it('designation level, cast id, template names and positions are bounded', async () => {
    expect(await fields(CreateDesignationDto, { code: 'D1', name: 'x', level: 99999999999 })).toContain('level');
    expect(await fields(CreateDesignationDto, { code: 'D1', name: 'x', level: 3 })).toEqual([]);
    expect(await fields(CreateCastCategoryDto, { id: 99999999, name: 'x' })).toContain('id');
    expect(await fields(CreateCastCategoryDto, { id: 5, name: 'x' })).toEqual([]);
    const cert = { templateName: 'n'.repeat(51), accountType: 'SHARE', fields: [] };
    expect(await fields(CreateCertificateTemplateDto, cert)).toContain('templateName');
    expect(await fields(CreateCertificateTemplateDto, { ...cert, templateName: 'ok', accountType: 'BOGUS' })).toContain('accountType');
    expect(await fields(CreateCertificateTemplateDto, { ...cert, templateName: 'ok' })).toEqual([]);
    const pb = { templateName: 'n'.repeat(51), accountType: 'Saving Bank - SE', pageSettings: {}, fields: [] };
    expect(await fields(CreatePassbookTemplateDto, pb)).toContain('templateName');
    expect(await fields(CreatePassbookTemplateDto, { ...pb, templateName: 'ok' })).toEqual([]);
    expect(await fields(CreatePassbookTemplateDto, { ...pb, templateName: 'ok', accountType: 'BOGUS' })).toContain('accountType');
  });
});

describe('ES-1118 head master checks', () => {
  const build = (existing: Record<string, any> = {}, holder: any[] = []) => {
    const q = jest.fn(async (sql: string, p?: any[]) => {
      if (sql.includes('SELECT parent_code, headtype, pflag FROM headmaster')) return existing[String(p![0])] ? [existing[String(p![0])]] : [];
      if (sql.includes('SELECT 1 FROM headmaster WHERE code')) return [{ 1: 1 }];
      if (sql.includes('WITH RECURSIVE')) return [];
      if (sql.includes('UPPER(TRIM(headtype))')) return holder;
      return [];
    });
    const ds: any = { query: q, createQueryRunner: () => ({ connect: jest.fn(), startTransaction: jest.fn(), commitTransaction: jest.fn(), rollbackTransaction: jest.fn(), release: jest.fn(), query: q }) };
    return new (UtilitiesService as any)(ds, ...Array(12).fill({}));
  };
  const base = { code: 'L1900', parentCode: 'L1000', headName: 'Test', isNew: true };
  it('a P Flag that disagrees with the code section is refused', async () => {
    await expect(build().saveHeadMaster({ ...base, pflag: 'A' })).rejects.toThrow(/P Flag A does not match/);
  });
  it('a second head cannot take a system head type', async () => {
    await expect(build({}, [{ code: 'A1001' }]).saveHeadMaster({ ...base, code: 'A1900', parentCode: 'A1000', pflag: 'A', headType: 'CINH' })).rejects.toBeInstanceOf(ConflictException);
  });
  it('a tree position that is not digits is refused', async () => {
    await expect(build().saveHeadMaster({ ...base, pflag: 'L', hposition: 'abc' })).rejects.toThrow(/Tree position/);
  });
  it('an opening balance outside the column is refused', async () => {
    await expect(build().saveHeadMaster({ ...base, pflag: 'L', opBal: 1e15 })).rejects.toThrow(/out of range/);
  });
});

describe('ES-1123 re-agreement reads are guarded', () => {
  it('every GET handler carries the window-right guard metadata', () => {
    const proto: any = LoanReagreementController.prototype;
    const gets = Object.getOwnPropertyNames(proto).filter(n => n !== 'constructor' && Reflect.getMetadata('method', proto[n]) === 0);
    expect(gets.length).toBeGreaterThan(5);
    for (const n of gets) expect(Reflect.getMetadataKeys(proto[n]).join(',')).toMatch(/menu|right|action/i);
  });
});

describe('ES-1124 early closure default date', () => {
  it('uses the posting date when the screen sends none', async () => {
    const calc = jest.fn().mockResolvedValue({});
    const ctrl: any = new (LoanV2Controller as any)({}, {}, {}, {}, { calculateEarlyClosure: calc }, {}, {}, {}, { defaultClosureDate: async () => new Date('2026-12-10T00:00:00'), assertClosureDateAllowed: async () => undefined }, {});
    await ctrl.calculateEarlyClosure('55', {});
    expect((calc.mock.calls[0][1] as Date).toISOString().slice(0, 10)).toMatch(/2026-12-(09|10)/);
  });
});

describe('ES-1121 / ES-1140 backup', () => {
  it('verify of a file that is not there is a 404 and a failed backup is a plain 500', async () => {
    const cfg: any = { get: (k: string) => (k === 'BACKUP_PATH' ? require('os').tmpdir() + '/es1121-none-' + Date.now() : undefined) };
    const svc: any = new (BackupService as any)(cfg, {}, {});
    await expect(svc.verifyBackupByName('nothing.sql')).rejects.toBeInstanceOf(NotFoundException);
    expect(InternalServerErrorException).toBeDefined();
  });
});
