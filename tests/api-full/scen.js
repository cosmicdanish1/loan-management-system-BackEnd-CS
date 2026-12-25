// Scenario helper: every call is recorded so write-route coverage can be measured.
const fs = require('fs');
const path = require('path');
const { req, login, msg, RESULTS } = require('./lib');
const { Client } = require('../../node_modules/pg');
const env = require('../../node_modules/dotenv').parse(fs.readFileSync(path.join(__dirname, '../../.env')));
const DB_NAME = 'EMP_APITest_1225'; // the copy, never the real database

const stamp = Date.now().toString().slice(-6);
const steps = [];
const d = (r) => r?.data?.data !== undefined ? r.data.data : r?.data;
// call(method, url, body, { user, want: 2xx|4xx|number, note, form })
async function call(method, url, body, o = {}) {
  const token = o.user === 'none' ? undefined : await login(o.user || 'tester');
  const r = await req(method, url, { token, body: o.form ? undefined : body, raw: o.form ? body : undefined, timeout: o.timeout || 120000 });
  const want = o.want || '2xx';
  const inner = d(r);
  const softFail = r.status < 300 && (inner?.success === false);
  const ok = want === '2xx' ? r.status >= 200 && r.status < 300 && !softFail : want === '4xx' ? r.status >= 400 && r.status < 500 : r.status === want;
  steps.push({ method: method.toUpperCase(), url, want, status: r.status, ok, softFail, note: o.note || '', body: JSON.stringify(body)?.slice(0, 300), msg: msg(r).slice(0, 300), reply: ok ? undefined : JSON.stringify(inner)?.slice(0, 300) });
  if (!ok) console.log(`  ?? ${r.status}${softFail ? ' (success:false)' : ''} ${method.toUpperCase()} ${url} want ${want} ${o.note || ''} | ${softFail ? JSON.stringify(inner).slice(0, 140) : msg(r).slice(0, 160)}`);
  return { ...r, ok, d: inner };
}
let pg;
async function db(sql, params) {
  if (!pg) { pg = new Client({ host: 'localhost', port: 5432, user: env.DB_USERNAME, password: env.DB_PASSWORD, database: DB_NAME }); await pg.connect(); }
  return (await pg.query(sql, params)).rows;
}
function check(note, ok, detail = '') {
  steps.push({ method: 'CHECK', url: '', want: 'true', status: ok ? 1 : 0, ok: !!ok, note, msg: String(detail).slice(0, 300) });
  if (!ok) console.log(`  ?? CHECK FAILED: ${note} ${String(detail).slice(0, 200)}`);
}
async function run(name, fn) {
  try { await fn({ call, db, check, stamp, d }); }
  catch (e) { console.log('  !! scenario crashed:', e.message); steps.push({ method: 'CRASH', url: name, ok: false, msg: e.stack.slice(0, 400) }); }
  fs.writeFileSync(path.join(RESULTS, `scen-${name}.json`), JSON.stringify(steps, null, 1));
  const bad = steps.filter((s) => !s.ok).length;
  console.log(`${name}: ${steps.length} steps, ${steps.length - bad} as expected, ${bad} to review`);
  if (pg) await pg.end();
}
module.exports = { run };
