import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import * as zlib from 'zlib';
import { balanceCertificateText, scanToPdf, toStatus, toStored } from '../../../src/modules/mobile/certificates/certificate.types';
import { AskCertificateDto } from '../../../src/modules/mobile/certificates/member-certificate.controller';
import { isPersonalDataRoute } from '../../../src/common/logging/redact';

const made = (v: object) => plainToInstance(AskCertificateDto, v);
const problems = (v: object) => validateSync(made(v)).map((e) => e.property);

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  let c = 0xffffffff;
  for (const b of body) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, body, crc]);
};
const png = (w: number, h: number) => {
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h, 200))), chunk('IEND', Buffer.alloc(0))]);
};

describe('certificates for the member app (DOC-03, DOC-04)', () => {
  it('a member can ask for two kinds; own words are needed only for "other"', () => {
    for (const kind of ['balance', 'noDues']) for (const purpose of ['school', 'bank', 'visa']) expect(problems({ kind, purpose })).toEqual([]);
    expect(problems({ kind: 'share', purpose: 'bank' })).toEqual(['kind']);
    expect(problems({ kind: 'balance', purpose: 'fun' })).toEqual(['purpose']);
    for (const words of [undefined, '', ' \n ', 5, 'x'.repeat(61)]) expect(problems({ kind: 'balance', purpose: 'other', words })).toEqual(['words']);
    expect(made({ kind: 'balance', purpose: 'other', words: ' my\r\n  new \u0000house ' }).words).toBe('my new house');
    expect(problems({ kind: 'balance', purpose: 'bank', words: '' })).toEqual([]);
  });

  it('turns the stored status into the one of the app and back', () => {
    for (const s of ['IN_REVIEW', 'READY', 'REFUSED'] as const) expect(toStatus(toStored[s])).toBe(s);
  });

  it('a picture becomes a PDF; a PDF stays as it is; anything else is refused by its content', async () => {
    for (const p of [png(20, 30), png(30, 20)]) {
      const pdf = await scanToPdf(p);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(await scanToPdf(pdf)).toBe(pdf);
    }
    const locked = Buffer.from('%PDF-1.4 /Encrypt 5 0 R %%EOF');
    for (const bad of [undefined, Buffer.alloc(0), Buffer.from('<html>'), Buffer.from('MZ program'), Buffer.from('%PDF-1.4 cut off'), locked, png(20, 30).subarray(0, 20), Buffer.from([0xff, 0xd8, 0xff, 0, 1])]) {
      const e: any = await scanToPdf(bad).catch((x) => x);
      expect([e.status, e.response?.code]).toEqual([400, 'SCAN_NOT_READABLE']);
    }
  });

  it('the balance certificate has the agreed text and fits the paper', () => {
    const text = balanceCertificateText({
      society: { name: 'Espat Karmchari Co-Operative Credit Society Limited.', address: 'Avenue A,Sahakari Sadan,Sector-6, AT Post:Bhilai Nagar,Dist:DURG-490006', regNo: 'A.R/DRG/1796', phone: '0788-2298736' },
      certificateNo: 'BC-990042505-41', date: '2026-08-26', memberNo: '990042505', memberName: 'MOBILE TEST MEMBER', purpose: 'bank', shares: 5000, deposit: 10500, savings: 0, loans: 125000,
    });
    expect(Math.max(...text.split('\n').map((l) => l.length))).toBeLessThanOrEqual(64);
    const flat = text.replace(/\s+/g, ' ');
    for (const part of ['BALANCE CERTIFICATE', 'Certificate No: BC-990042505-41', 'This is to certify that MOBILE TEST MEMBER, Member No. 990042505, is a member of this society.', 'as on 26-Aug-2026 are:',
      'Shares : Rs. 5,000.00', 'Compulsory deposit (RD) : Rs. 10,500.00', 'Savings account : Rs. 0.00', 'Loans outstanding (principal) : Rs. 1,25,000.00', 'Given at the request of the member, for a bank.', 'Authorised Signatory']) expect(flat).toContain(part);
  });

  it('the access log keeps only the shape of these bodies', () => {
    expect(isPersonalDataRoute('/api/v1/mobile/certificates')).toBe(true);
    expect(isPersonalDataRoute('/api/v1/admin/mobile/certificates/5/refuse')).toBe(true);
  });
});
