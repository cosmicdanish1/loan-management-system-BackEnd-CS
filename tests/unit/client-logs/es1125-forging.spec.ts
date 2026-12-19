import { limitData, oneLine } from '../../../src/modules/client-logs/client-logs.service';

describe('ES-1125 client-logs cannot forge lines or flood service_log', () => {
  it('writes line breaks and control characters as text so no fake entry can start', () => {
    const out = oneLine('line1\n[2026-12-18T00:00:00.000Z] [error] [/forged] FORGED\r\u2028x\u0000y');
    expect(out).not.toMatch(/[\n\r\u2028\u0000]/);
    expect(out).toContain('\\n[2026-12-18');
  });
  it('keeps small data as it is', () => {
    expect(limitData({ a: 1 })).toEqual({ a: 1 });
  });
  it('cuts oversized data to a short preview and keeps the request id', () => {
    const big = { requestId: 'web-123', blob: 'x'.repeat(3_000_000) };
    const out: any = limitData(big);
    expect(out._truncated).toBe(true);
    expect(out.requestId).toBe('web-123');
    expect(JSON.stringify(out).length).toBeLessThan(1000);
  });
});
