// Batch 5: performance. Every GET that returned 200 in batch 1: 5 timed runs (p50/max). Then top-12 slowest: 20 parallel x 3 rounds.
const fs = require('fs'), spec = require('../../docs/api/openapi.json');
const BASE = 'http://localhost:3001', cred = require('./.test-credentials.json');
const b1 = require('./batch1-results.json'), b1b = require('./batch1b-results.json');
const MB = '610000040';
(async () => {
  const j = await (await fetch(BASE + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: cred.user, password: cred.pass }) })).json(); const tok = j.data.accessToken;
  const sample = p => { const n = p.name; const m = { memberNo: MB, mbno: MB, memberId: MB, fromDate: '2026-04-01', toDate: '2026-12-01', month: 11, year: 2026, date: '2026-12-01', asOfDate: '2026-12-01' }; return m[n] ?? (p.schema?.type === 'integer' ? 1 : p.schema?.enum ? p.schema.enum[0] : '1'); };
  const targets = [...b1.filter(r => r.status === 200), ...b1b.filter(r => r.status === 200)].map(r => r.path);
  const urls = [...new Set(targets)].map(p => { const op = spec.paths[p].get; let u = p; const q = []; for (const x of op.parameters || []) { if (x.in === 'path') u = u.replace('{' + x.name + '}', sample(x)); else if (x.in === 'query' && x.required) q.push(x.name + '=' + sample(x)); } return { p, url: BASE + '/api/v1' + u + (q.length ? '?' + q.join('&') : '') }; });
  const hit = async u => { const t = Date.now(); try { const r = await fetch(u, { headers: { Authorization: 'Bearer ' + tok }, signal: AbortSignal.timeout(60000) }); await r.arrayBuffer(); return { s: r.status, ms: Date.now() - t }; } catch { return { s: 'ERR', ms: Date.now() - t }; } };
  const res = [];
  for (const t of urls) { const ms = []; let st; for (let i = 0; i < 5; i++) { const r = await hit(t.url); ms.push(r.ms); st = r.s; } ms.sort((a, b) => a - b); res.push({ path: t.p, status: st, p50: ms[2], max: ms[4], url: t.url }); }
  res.sort((a, b) => b.p50 - a.p50);
  const top = res.slice(0, 12), load = [];
  for (const t of top) { const all = []; for (let r = 0; r < 3; r++) all.push(...await Promise.all(Array.from({ length: 20 }, () => hit(t.url)))); const ms = all.map(x => x.ms).sort((a, b) => a - b); load.push({ path: t.path, p50_single: t.p50, load_p50: ms[30], load_p95: ms[57], load_max: ms[59], errors: all.filter(x => x.s !== 200).length }); }
  fs.writeFileSync(__dirname + '/batch5-results.json', JSON.stringify({ res, load }, null, 1));
  console.log('endpoints timed', res.length, '| >500ms:', res.filter(r => r.p50 > 500).length, '| >1s:', res.filter(r => r.p50 > 1000).length);
  console.log(res.slice(0, 15).map(r => `${String(r.p50).padStart(5)}ms p50  ${String(r.max).padStart(5)}ms max  ${r.path}`).join('\n'));
  console.log('\nLOAD (20 parallel x3):'); load.forEach(l => console.log(`${l.path}  single ${l.p50_single}ms -> p50 ${l.load_p50} p95 ${l.load_p95} max ${l.load_max} errors ${l.errors}`));
})();
