import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import JSZip = require('jszip');
import PDFDocument = require('pdfkit');
import { KovaResult } from './tools/kova-tool.types';

export type KovaExportFormat = 'csv' | 'xlsx' | 'pdf';
export type KovaOkResult = Extract<KovaResult, { status: 'ok' }>;
export const KOVA_EXPORT_FORMATS: KovaExportFormat[] = ['csv', 'xlsx', 'pdf'];

const TTL_MS = 10 * 60 * 1000;
const MAX_PER_USER = 10;
const MAX_TOTAL = 60;

const text = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
};
/** Characters XML 1.0 cannot carry are dropped. */
const xmlSafe = (s: string): string => s.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD]/g, '');
const esc = (s: string): string => xmlSafe(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 0 -> A, 25 -> Z, 26 -> AA */
export const colName = (i: number): string => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

/** CSV that Excel opens in UTF-8. A value that starts with = + - @ is prefixed so a spreadsheet never runs it as a formula. */
export function toCsv(r: KovaOkResult): string {
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const safe = (v: unknown) => { const s = text(v); return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; };
  const lines = [r.columns.map((c) => q(c.label)).join(',')];
  for (const row of r.rows) lines.push(r.columns.map((c) => q(safe(row[c.key]))).join(','));
  return '\uFEFF' + lines.join('\r\n');
}

/** A real .xlsx written directly (no spreadsheet library that parses files). Text is stored as text, so nothing is a formula. */
export async function toXlsx(r: KovaOkResult): Promise<Buffer> {
  const sheetName = (r.title || 'Kova AI').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Kova AI';
  const cell = (ref: string, v: unknown, style = 0): string => {
    if (v === null || v === undefined || v === '') return '';
    const st = style ? ` s="${style}"` : '';
    if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${st}><v>${v}</v></c>`;
    return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(text(v))}</t></is></c>`;
  };
  const rows: string[] = [];
  rows.push(`<row r="1">${r.columns.map((c, i) => cell(`${colName(i)}1`, c.label, 1)).join('')}</row>`);
  r.rows.forEach((row, ri) => {
    const n = ri + 2;
    rows.push(`<row r="${n}">${r.columns.map((c, i) => cell(`${colName(i)}${n}`, row[c.key])).join('')}</row>`);
  });
  const widths = r.columns.map((c, i) => {
    const longest = Math.max(c.label.length, ...r.rows.slice(0, 200).map((row) => text(row[c.key]).length));
    return `<col min="${i + 1}" max="${i + 1}" width="${Math.min(Math.max(longest + 2, 10), 50)}" customWidth="1"/>`;
  }).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${colName(Math.max(r.columns.length, 1) - 1)}${r.rows.length + 1}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths}</cols><sheetData>${rows.join('')}</sheetData></worksheet>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', sheet);
  zip.file('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** A landscape A4 table. Long values are cut so a row never overflows its cell. */
export function toPdf(r: KovaOkResult): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, info: { Title: r.title || 'Kova AI' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const bottom = doc.page.height - doc.page.margins.bottom;
    const colW = width / Math.max(r.columns.length, 1);
    const fontSize = r.columns.length > 10 ? 6.5 : r.columns.length > 6 ? 8 : 9.5;
    const fit = (s: string): string => {
      const max = Math.max(Math.floor((colW - 6) / (fontSize * 0.52)), 3);
      return s.length > max ? s.slice(0, max - 1) + '…' : s;
    };
    doc.font('Helvetica-Bold').fontSize(13).text(r.title || 'Kova AI', left, doc.y);
    doc.font('Helvetica').fontSize(8).fillColor('#667085').text(`${r.totalRows} row(s)${r.truncated ? ' (cut at the row limit)' : ''} · ${new Date().toLocaleString('en-IN')}`);
    doc.moveDown(0.6).fillColor('#000000');
    let y = doc.y;
    const lineH = fontSize + 6;
    const header = () => {
      doc.font('Helvetica-Bold').fontSize(fontSize);
      r.columns.forEach((c, i) => doc.text(fit(c.label), left + i * colW + 2, y, { width: colW - 4, lineBreak: false }));
      y += lineH;
      doc.moveTo(left, y - 2).lineTo(left + width, y - 2).strokeColor('#999999').lineWidth(0.5).stroke();
      doc.font('Helvetica').fontSize(fontSize);
    };
    header();
    for (const row of r.rows) {
      if (y + lineH > bottom) { doc.addPage(); y = doc.page.margins.top; header(); }
      r.columns.forEach((c, i) => doc.text(fit(text(row[c.key])), left + i * colW + 2, y, { width: colW - 4, lineBreak: false }));
      y += lineH;
    }
    if (!r.rows.length) doc.text('Nothing found.', left, y);
    doc.end();
  });
}

export const CONTENT_TYPES: Record<KovaExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

interface Held { userId: number; result: KovaOkResult; expires: number }

/**
 * Exports of a Kova AI answer (ES-1182). The rows of an answer are held in memory for 10 minutes under a random,
 * unguessable id and only for the person who asked; the download link works only for that person while it lasts.
 * Nothing is written to disk.
 */
@Injectable()
export class KovaExportService {
  private readonly held = new Map<string, Held>();

  hold(userId: number, result: KovaOkResult, now = Date.now()): string {
    this.sweep(now);
    const mine = [...this.held.entries()].filter(([, h]) => h.userId === userId);
    while (mine.length >= MAX_PER_USER) this.held.delete(mine.shift()![0]);
    while (this.held.size >= MAX_TOTAL) this.held.delete(this.held.keys().next().value as string);
    const id = randomBytes(18).toString('base64url');
    this.held.set(id, { userId, result, expires: now + TTL_MS });
    return id;
  }

  /** The held answer, only for its owner and only while it has not expired. */
  take(userId: number, id: string, now = Date.now()): KovaOkResult | null {
    const h = this.held.get(id);
    if (!h || h.expires < now) { if (h) this.held.delete(id); return null; }
    return h.userId === userId ? h.result : null;
  }

  private sweep(now: number): void { for (const [id, h] of this.held) if (h.expires < now) this.held.delete(id); }

  async build(result: KovaOkResult, format: KovaExportFormat): Promise<{ body: Buffer; contentType: string; filename: string }> {
    const base = `${result.tool}-${new Date().toISOString().slice(0, 10)}`;
    const body = format === 'csv' ? Buffer.from(toCsv(result), 'utf8') : format === 'xlsx' ? await toXlsx(result) : await toPdf(result);
    return { body, contentType: CONTENT_TYPES[format], filename: `${base}.${format}` };
  }
}
