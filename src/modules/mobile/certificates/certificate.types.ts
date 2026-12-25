import { BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { wrapText } from '../data/statement-pdf.service';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PDFDocument = require('pdfkit');

/** mobile_request.type of a certificate (questions have their own kind). */
export const KIND_CERTIFICATE = 'CERTIFICATE';

export const CERTIFICATE_KINDS = ['share', 'balance', 'noDues'] as const;
export type CertificateKind = (typeof CERTIFICATE_KINDS)[number];
/** A share certificate is given by the office; a member can ask for the other two. */
export const ASKED_KINDS = ['balance', 'noDues'] as const;
export type AskedKind = (typeof ASKED_KINDS)[number];

export const PURPOSES = ['school', 'bank', 'visa', 'other'] as const;
export type Purpose = (typeof PURPOSES)[number];

export type CertificateStatus = 'IN_REVIEW' | 'READY' | 'REFUSED';
export const toStatus = (stored: string): CertificateStatus => (stored === 'DONE' ? 'READY' : stored === 'REJECTED' ? 'REFUSED' : 'IN_REVIEW');
export const toStored: Record<CertificateStatus, string> = { IN_REVIEW: 'NEW', READY: 'DONE', REFUSED: 'REJECTED' };

export const WORDS_MAX = 60;
export const REASON_MAX = 300;
export const SCAN_MAX_BYTES = 5 * 1024 * 1024;

/** The desktop window whose right a staff user needs, besides the Mobile Control Center. One of the list is enough. */
export const WINDOW_RIGHTS: Record<CertificateKind, string[]> = {
  share: ['NEW_SHARE_CERTIFICATE', 'SHARE_CERTIFICATE'],
  noDues: ['LOAN_NIL_CERTIFICATE'],
  balance: ['MEMBER_BALANCE'], // there is no window for this certificate; its figures are those of Member Balance
};

export const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

const badScan = (message: string) => new BadRequestException({ statusCode: 400, code: 'SCAN_NOT_READABLE', message });

/** The upload as a PDF. What the file IS decides, never its name or the type the browser says. A photo or picture becomes one A4 page. */
export async function scanToPdf(file: Buffer | undefined): Promise<Buffer> {
  if (!file?.length) throw badScan('Choose the scan of the signed certificate: a PDF, JPG or PNG file.');
  if (file.subarray(0, 5).toString('latin1') === '%PDF-') {
    if (!file.subarray(-2048).toString('latin1').includes('%%EOF')) throw badScan('This PDF is not complete. Please scan the paper again.');
    if (file.includes('/Encrypt')) throw badScan('This PDF is locked with a password. Please scan the paper again without one.');
    return file;
  }
  const isJpeg = file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff;
  const isPng = file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isJpeg && !isPng) throw badScan('Only a PDF, JPG or PNG file can be used.');
  try {
    const doc = new PDFDocument({ autoFirstPage: false, info: { Title: 'Certificate' } });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });
    const image = doc.openImage(file);
    doc.addPage({ size: 'A4', layout: image.width > image.height ? 'landscape' : 'portrait', margin: 0 });
    doc.image(image, 0, 0, { fit: [doc.page.width, doc.page.height], align: 'center', valign: 'center' });
    doc.end();
    return await done;
  } catch {
    throw badScan('This picture cannot be read. Please scan the paper again.');
  }
}

// ───────────── the balance certificate (no desktop window makes one) ─────────────

export interface BalancePaper {
  society: { name: string; address: string; regNo: string; phone: string };
  certificateNo: string;
  date: string; // YYYY-MM-DD
  memberNo: string;
  memberName: string;
  purpose: Purpose | null;
  shares: number;
  deposit: number;
  savings: number;
  loans: number;
}

const WIDTH = 64;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDay = (d: string) => `${d.slice(8, 10)}-${MONTHS[Number(d.slice(5, 7)) - 1]}-${d.slice(0, 4)}`;
const FOR: Partial<Record<Purpose, string>> = { school: ', for a school', bank: ', for a bank', visa: ', for a visa' };

/**
 * The text staff print, sign and stamp: same letterhead look as the desktop Share Certificate. Always English, like every print.
 * The member's own words are never printed: a member must not be able to put a sentence on a paper of the society.
 */
export function balanceCertificateText(p: BalancePaper): string {
  const line = '─'.repeat(WIDTH);
  const double = '═'.repeat(WIDTH);
  const center = (s: string) => ' '.repeat(Math.max(0, Math.floor((WIDTH - s.length) / 2))) + s;
  const words = (s: string) => wrapText(s, WIDTH - 4).map((l) => `  ${l}`);
  const row = (k: string, v: number) => `  ${k.padEnd(32)}: Rs. ${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).padStart(16)}`;
  const day = longDay(p.date);
  return [
    double,
    ...wrapText(p.society.name.toUpperCase(), WIDTH).map(center),
    ...wrapText(p.society.address, WIDTH).map(center),
    center(`Reg No: ${p.society.regNo}     Tel: ${p.society.phone}`),
    double,
    center('BALANCE  CERTIFICATE'),
    double,
    '',
    `  Certificate No: ${p.certificateNo}`,
    `  Date          : ${day}`,
    '',
    line,
    '',
    ...words(`This is to certify that ${p.memberName}, Member No. ${p.memberNo}, is a member of this society. The balances in our books as on ${day} are:`),
    '',
    row('Shares', p.shares),
    row('Compulsory deposit (RD)', p.deposit),
    row('Savings account', p.savings),
    row('Loans outstanding (principal)', p.loans),
    '',
    ...words(`Given at the request of the member${(p.purpose && FOR[p.purpose]) || ''}.`),
    '',
    line,
    '',
    '',
    '',
    '',
    `  ${'─'.repeat(28)}  ${'─'.repeat(28)}`,
    `  ${'Authorised Signatory'.padEnd(28)}  Manager / Secretary`,
    '',
    double,
  ].join('\n');
}
