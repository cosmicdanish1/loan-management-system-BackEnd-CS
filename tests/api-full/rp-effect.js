// Posts one receipt voucher of a unique amount and checks which reports move by it.
const { req, login } = require('./lib');
const d = (r) => r.data?.data ?? r.data;
const M = '990042520', D = '2026-08-26', AMT = 7777;
const sum = (o, keys, out = []) => { if (Array.isArray(o)) o.forEach((x) => sum(x, keys, out)); else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { if (typeof v === 'object') sum(v, keys, out); else if (keys.test(k)) out.push([k, Number(v) || 0]); } return out; };
const totals = (o) => sum(o, /credit|cr$|^cr|receipt|debit|payment|total|balance|amount/i).reduce((a, [k, v]) => ((a[k] = Math.round(((a[k] || 0) + v) * 100) / 100), a), {});
const reports = {
  'general-ledger': `/general-ledger/report?headCode=L1004&fromDate=${D}&toDate=${D}`,
  'member-ledger': `/member-ledger/report?memberNumber=${M}&headCode=L1004&fromDate=${D}&toDate=${D}`,
  'daybook': `/daybook/report?date=${D}&fromDate=${D}&toDate=${D}`,
  'cashbook': `/cashbook/report?date=${D}&fromDate=${D}&toDate=${D}`,
  'trial-balance': `/reports/financial-summary?fromDate=2026-04-01&toDate=${D}&asOnDate=${D}&type=TRIAL_BALANCE&reportType=TRIAL_BALANCE`,
  'consolidation': `/consolidation/report?date=${D}&fromDate=${D}&toDate=${D}`,
};
(async () => {
  const t = await login('tester'), c = await login('checker');
  const get = async () => { const o = {}; for (const [k, u] of Object.entries(reports)) { const r = await req('get', u, { token: t }); o[k] = { status: r.status, t: totals(d(r)), err: r.status >= 300 ? JSON.stringify(r.data?.message).slice(0, 150) : '' }; } return o; };
  const before = await get();
  const v = await req('post', '/transactions/voucher', { token: t, body: { voucherType: process.argv[2] || 'RECEIPT', voucherDate: D, description: 'APITEST report effect', memberId: M, paymentMethod: 'CASH', transactions: [{ amount: AMT, code: 'L1004', description: 'line' }] } });
  const p = await req('post', `/transactions/pass/${d(v).voucherNo}`, { token: c, body: {} });
  console.log('voucher', d(v).voucherNo, v.status, p.status);
  const after = await get();
  for (const k of Object.keys(reports)) {
    if (before[k].status >= 300) { console.log(k, before[k].status, before[k].err); continue; }
    const delta = {}; for (const key of new Set([...Object.keys(before[k].t), ...Object.keys(after[k].t)])) { const x = Math.round(((after[k].t[key] || 0) - (before[k].t[key] || 0)) * 100) / 100; if (x) delta[key] = x; }
    console.log(k.padEnd(16), JSON.stringify(delta).slice(0, 260));
  }
})();
