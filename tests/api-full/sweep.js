// Automated sweep of every route on the isolated test server.
// Phases: noauth, badtoken, clerk, read (GET with real ids), input (missing + garbage input).
// Usage: node sweep.js            all phases
//        node sweep.js read       one phase
const fs = require('fs');
const path = require('path');
const { req, login, msg, RESULTS } = require('./lib');

const NOPE = '999999999';
// Sample records that exist in the database copy (see README).
const S = {
  member: '610029800', masterCase: '889376', pendingCase: '889299', voucher: 'VCH1096',
  yearcode: '1', date: '2026-12-24', from: '2026-04-01', to: '2026-12-25',
};
// Routes that must never be really executed (they act outside the database).
const NEVER = [
  [/^POST \/ai-chat\/kova\/setup\/(pull|import|engine)$/, 'downloads or starts a local AI model on this PC'],
  [/^POST \/system-update\/apply$/, 'creates a Windows scheduled task that installs an update'],
];
// Run these after everything else: heavy or wide-reaching.
const HEAVY = /(day-end|financial-year|month-end|\/interest\/|data-correction|compute|recalc|rebuild|generate|bulk|process|\/backup|dividend|ledger-posting|fix-|reset|close|cleanup|execute|reverse|sync)/i;
// Changing these with junk could lock the harness out; covered by hand-written scenarios instead.
const NO_INPUT_FUZZ = /^(PUT|POST) \/auth\/(2fa\/(settings|guards|approvers)|logout)/;

async function loadSpec() {
  const s = (await req('get', '/../docs-json')).data;
  const ref = (x) => (x?.$ref ? s.components.schemas[x.$ref.split('/').pop()] : x);
  const out = [];
  for (const [p, o] of Object.entries(s.paths)) {
    for (const [m, op] of Object.entries(o)) {
      const route = p.replace('/api/v1', '') || '/';
      out.push({
        method: m.toUpperCase(), route, key: `${m.toUpperCase()} ${route}`,
        query: (op.parameters || []).filter((x) => x.in === 'query'),
        schema: ref(op.requestBody?.content?.['application/json']?.schema),
      });
    }
  }
  return out.sort((a, b) => Number(HEAVY.test(a.key)) - Number(HEAVY.test(b.key)) || (a.method === 'DELETE') - (b.method === 'DELETE'));
}

const fill = (route, fn) => route.replace(/\{(\w+)\}/g, (_, n) => encodeURIComponent(fn(n)));

const listCache = {};
async function firstRow(token, parent) {
  if (!(parent in listCache)) {
    const r = await req('get', parent, { token });
    const find = (d, depth = 0) => {
      if (Array.isArray(d)) return d[0];
      if (d && typeof d === 'object' && depth < 3) for (const v of Object.values(d)) { const x = find(v, depth + 1); if (x && typeof x === 'object') return x; }
      return undefined;
    };
    listCache[parent] = r.status === 200 ? find(r.data?.data ?? r.data) : undefined;
  }
  return listCache[parent];
}

async function pathValue(token, route, name) {
  if (name === 'memberNo' || name === 'mbno' || name === 'memberId') return S.member;
  if (name === 'caseNo') return /pending|sanction|surety|sanction-preview/.test(route) ? S.pendingCase : S.masterCase;
  if (name === 'voucherNo') {
    const parent = route.split('/{')[0];
    if (/print-voucher\/journal/.test(parent)) { const x = await firstRow(token, '/print-voucher/journal/list/all'); return x?.voucherNo || x?.voucherNumber || x?.receiptVoucherNo || S.voucher; }
    if (/print-voucher/.test(parent)) { const x = await firstRow(token, '/print-voucher/list/all'); return x?.voucherNo || x?.voucherNumber || x?.receiptVoucherNo || S.voucher; }
    return S.voucher;
  }
  const fixed = { yearcode: S.yearcode, yearCode: S.yearcode, fyStartYear: '2026', date: S.date, accountType: 'SB', loanType: 'RLN', levelId: '1', type: 'profile', userid: '210', userId: '210', platform: 'android' };
  if (fixed[name]) return fixed[name];
  const parent = route.split(`/{${name}}`)[0];
  const candidates = [parent, `${parent}/list`, `${parent}/history`, `${parent}/admin/all`];
  if (parent === '/utilities/head-balance') candidates.unshift('/utilities/head-master');
  if (parent === '/utilities/saving/account') candidates.unshift('/utilities/sb-accounts/holders');
  for (const c of candidates) {
    const x = await firstRow(token, c);
    const v = x && (x[name] ?? x.id ?? x.code ?? x.key ?? x.accountNumber ?? x.accountNo ?? x.accNo ?? x.filename ?? x.fileName ?? x.group);
    if (v !== undefined && v !== null) return v;
  }
  return NOPE;
}

function queryValue(name) {
  const n = name.toLowerCase();
  if (/^(memberno|mbno|memberid|member)$/.test(n)) return S.member;
  if (/caseno|loancase/.test(n)) return S.masterCase;
  if (/from|start/.test(n)) return S.from;
  if (/^to|todate|end|upto|till/.test(n)) return S.to;
  if (/yearcode|finyear|financialyear/.test(n)) return S.yearcode;
  if (/date|ason/.test(n)) return S.date;
  if (n === 'year') return '2026';
  if (n === 'month') return '11';
  if (n === 'page') return '1';
  if (/limit|pagesize|take/.test(n)) return '10';
  if (/^(q|search|query|term|keyword|name)$/.test(n)) return 'ram';
  if (/headcode|^code$/.test(n)) return 'A1001';
  if (/accounttype/.test(n)) return 'SB';
  if (/loantype/.test(n)) return 'RLN';
  if (/office/.test(n)) return '1';
  if (/wing/.test(n)) return '1';
  if (/voucher/.test(n)) return S.voucher;
  if (/amount/.test(n)) return '10000';
  return '';
}
const qs = (o) => { const e = Object.entries(o).filter(([, v]) => v !== ''); return e.length ? '?' + new URLSearchParams(e).toString() : ''; };

function garbage(schema) {
  const props = schema?.properties;
  if (props && Object.keys(props).length) {
    return Object.fromEntries(Object.entries(props).map(([k, v]) => [k,
      v.type === 'number' || v.type === 'integer' ? 'abc' : v.type === 'boolean' ? 'maybe' : v.type === 'array' ? 'not-an-array' : v.type === 'object' ? 7 : 12345]));
  }
  return { id: 'abc', mbno: "1' OR '1'='1", memberNo: 'abc', amount: -999999999, date: 'not-a-date', caseNo: 'abc', rows: 'abc', entries: 'abc', ids: 'abc', type: 'zzz', month: 99, year: 'x' };
}

(async () => {
  const phases = process.argv[2] ? [process.argv[2]] : ['noauth', 'badtoken', 'clerk', 'read', 'input'];
  const spec = await loadSpec();
  const admin = await login('tester');
  const clerk = await login('clerk');
  const out = [];
  const rec = (phase, ep, url, r, extra = {}) => out.push({ phase, key: ep.key, method: ep.method, route: ep.route, url, status: r.status, ms: r.ms, msg: msg(r).slice(0, 250), ...extra });

  for (const phase of phases) {
    let n = 0;
    for (const ep of spec) {
      const mutating = ep.method !== 'GET';
      const skip = NEVER.find(([re]) => re.test(ep.key));
      const nopeUrl = fill(ep.route, () => NOPE);
      if (phase === 'noauth' || phase === 'badtoken') {
        const r = await req(ep.method, nopeUrl, { token: phase === 'badtoken' ? 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.bad' : undefined, body: mutating ? {} : undefined, timeout: 30000 });
        rec(phase, ep, nopeUrl, r);
      } else if (phase === 'clerk') {
        if (skip && mutating) continue;
        if (ep.key === 'POST /auth/logout') continue;
        let url = nopeUrl;
        if (!mutating) url = fill(ep.route, (nm) => ({ memberNo: S.member, mbno: S.member, caseNo: S.masterCase }[nm] || '1')) + qs(Object.fromEntries(ep.query.map((q) => [q.name, queryValue(q.name)])));
        const r = await req(ep.method, url, { token: clerk, body: mutating ? {} : undefined, timeout: 60000 });
        rec(phase, ep, url, r);
      } else if (phase === 'read' && !mutating) {
        const values = {};
        for (const [, nm] of ep.route.matchAll(/\{(\w+)\}/g)) values[nm] = await pathValue(admin, ep.route, nm);
        const url = fill(ep.route, (nm) => values[nm]) + qs(Object.fromEntries(ep.query.map((q) => [q.name, queryValue(q.name)])));
        const r = await req('get', url, { token: admin, timeout: 120000 });
        rec(phase, ep, url, r, { values, size: r.size, type: r.type });
      } else if (phase === 'input') {
        if (skip || NO_INPUT_FUZZ.test(ep.key)) continue;
        const token = admin;
        if (mutating) {
          for (const [variant, body] of [['empty', {}], ['garbage', garbage(ep.schema)]]) {
            const r = await req(ep.method, nopeUrl, { token, body, timeout: 90000 });
            rec(phase, ep, nopeUrl, r, { variant });
          }
        } else {
          const hasParam = /\{/.test(ep.route);
          if (hasParam) {
            const url = fill(ep.route, () => NOPE) + qs(Object.fromEntries(ep.query.map((q) => [q.name, queryValue(q.name)])));
            rec(phase, ep, url, await req('get', url, { token, timeout: 60000 }), { variant: 'missing-record' });
          }
          if (ep.query.length) {
            const url = fill(ep.route, (nm) => ({ memberNo: S.member, mbno: S.member, caseNo: S.masterCase }[nm] || '1')) + qs(Object.fromEntries(ep.query.map((q) => [q.name, "zz'%<>"])));
            rec(phase, ep, url, await req('get', url, { token, timeout: 60000 }), { variant: 'garbage-query' });
          }
        }
      }
      if (++n % 100 === 0) process.stdout.write(`  ${phase}: ${n}\n`);
    }
    fs.writeFileSync(path.join(RESULTS, `sweep-${phase}.json`), JSON.stringify(out.filter((x) => x.phase === phase), null, 1));
    const rows = out.filter((x) => x.phase === phase);
    const by = rows.reduce((a, x) => ((a[x.status] = (a[x.status] || 0) + 1), a), {});
    console.log(`== ${phase}: ${rows.length} calls ${JSON.stringify(by)}`);
  }
  fs.writeFileSync(path.join(RESULTS, 'sweep-never.json'), JSON.stringify(spec.filter((e) => NEVER.some(([re]) => re.test(e.key))).map((e) => ({ key: e.key, why: NEVER.find(([re]) => re.test(e.key))[1] })), null, 1));
})();
