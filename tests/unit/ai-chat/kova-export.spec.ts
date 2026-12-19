import * as XLSX from 'xlsx';
import JSZip = require('jszip');
import { KovaExportService, toCsv, toXlsx, toPdf, colName, KovaOkResult } from '../../../src/modules/ai-chat/kova-export.service';

const result = (rows: Array<Record<string, unknown>>): KovaOkResult => ({
  status: 'ok', tool: 'member_search', title: 'Members: A & B <x>', totalRows: rows.length, truncated: false, args: {},
  columns: [{ key: 'no', label: 'Member no' }, { key: 'name', label: 'Name' }, { key: 'bal', label: 'Balance' }], rows,
});
const rows = [
  { no: '610031521', name: 'Sharma, "Raj"', bal: 1234.5 },
  { no: '610031522', name: '=HYPERLINK("http://x")', bal: 0 },
  { no: '610031523', name: 'Gupta & <Sons> \u0001', bal: null },
];

describe('Kova AI export (ES-1182)', () => {
  it('names columns like a spreadsheet', () => {
    expect([0, 25, 26, 27, 51, 52].map(colName)).toEqual(['A', 'Z', 'AA', 'AB', 'AZ', 'BA']);
  });

  it('CSV quotes values and defuses formulas', () => {
    const csv = toCsv(result(rows));
    expect(csv.startsWith('\uFEFF"Member no","Name","Balance"')).toBe(true);
    expect(csv).toContain('"Sharma, ""Raj"""');
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
  });

  it('XLSX is a valid workbook another reader opens, with numbers as numbers and text as text', async () => {
    const buf = await toXlsx(result(rows));
    const wb = XLSX.read(buf, { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['Members: A & B <x>'.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)]);
    const data = XLSX.utils.sheet_to_json<any>(wb.Sheets[wb.SheetNames[0]!]!, { header: 1 });
    expect(data[0]).toEqual(['Member no', 'Name', 'Balance']);
    expect(data[1]).toEqual(['610031521', 'Sharma, "Raj"', 1234.5]);
    expect(data[2]![1]).toBe('=HYPERLINK("http://x")'); // stored as text, never a formula
    expect(data[3]![1]).toBe('Gupta & <Sons> '); // control character dropped, markup escaped
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files)).toEqual(expect.arrayContaining(['xl/workbook.xml', 'xl/worksheets/sheet1.xml']));
    expect(await zip.file('xl/worksheets/sheet1.xml')!.async('string')).not.toContain('<f>');
  });

  it('PDF is a PDF, also with no rows and with many rows', async () => {
    expect((await toPdf(result(rows))).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await toPdf(result([]))).subarray(0, 5).toString()).toBe('%PDF-');
    const many = Array.from({ length: 400 }, (_, i) => ({ no: String(i), name: 'x'.repeat(80), bal: i }));
    expect((await toPdf(result(many))).length).toBeGreaterThan(2000);
  });

  it('a held answer is for its owner only and expires after 10 minutes', () => {
    const svc = new KovaExportService();
    const t0 = 1_000_000;
    const id = svc.hold(7, result(rows), t0);
    expect(id.length).toBeGreaterThanOrEqual(20);
    expect(svc.take(8, id, t0 + 1000)).toBeNull();
    expect(svc.take(7, id, t0 + 1000)?.rows).toHaveLength(3);
    expect(svc.take(7, id, t0 + 11 * 60 * 1000)).toBeNull();
    expect(svc.take(7, 'nope', t0)).toBeNull();
  });

  it('keeps at most 10 held answers per person', () => {
    const svc = new KovaExportService();
    const ids = Array.from({ length: 12 }, () => svc.hold(7, result(rows)));
    expect(svc.take(7, ids[0]!)).toBeNull();
    expect(svc.take(7, ids[11]!)).not.toBeNull();
  });

  it('build gives the right type and file name', async () => {
    const svc = new KovaExportService();
    const f = await svc.build(result(rows), 'xlsx');
    expect(f.contentType).toContain('spreadsheetml');
    expect(f.filename).toMatch(/^member_search-\d{4}-\d{2}-\d{2}\.xlsx$/);
  });
});
