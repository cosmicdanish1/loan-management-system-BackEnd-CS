require('dotenv').config({ path: __dirname + '/../../.env' });
const { http, login } = require('../qa/lib');
const { Client } = require('pg');
const mem = tag => ({ prefix: 'MR', f_name: 'QATEST', m_name: '', l_name: tag + Date.now().toString().slice(-6), sex: 'M', desig: 'CLERK', present_address: 'QA', permanent_address: 'QA', wingno: '1', officeno: 1, age: '30', dob: '1995-05-05', dor: '2035-05-05', gross_salary: 30000, basic_pay: 20000, nominee_name: 'QA', nominee_address: 'X', nominee_relation: 'X', declare_date: '2026-10-16', memb_date: '2026-10-16', flg_incometax: 'N', flg_insured: 'N', insureamt: 0, remarks: 'QA', dept_name: 'QA', isactive: 'Y', flg_retire: 'N', phoneno: '9000000007', fathers_name: 'QA', compulsory_deposit: 0, share_amount: 0, cast_category: '' });
(async () => {
  const { token } = await login(); const call = (m, u, b) => http(m, u, { token, body: b, timeout: 60000 });
  const pg = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE }); await pg.connect();
  const A = (await call('POST', '/members/save-member', mem('TA'))).json.data.mbno, B = (await call('POST', '/members/save-member', mem('TB'))).json.data.mbno;
  const show = (t, r) => console.log(t, r.status, (r.text || '').replace(/\s+/g, ' ').slice(0, 260));
  // LF-11
  const app = { memberNo: A, loanType: 'RLN', loanAmount: 50000, noOfInstallments: 24, reason: 'QA test', applDate: '2099-01-01' };
  show('LF-11 date 2099', await call('POST', '/loans/loan-application', app).catch(e => ({ status: 'x', text: e.message })));
  show('LF-11 date garbage', await call('POST', '/loans/loan-application', { ...app, applDate: 'xx' }));
  // UT-47
  const c0 = (await pg.query('select count(*) c from ledger')).rows[0].c;
  const bt = (o = {}) => call('POST', '/utilities/balance-transfer', { fromAccount: A, toAccount: B, amount: 100, transferDate: '2026-10-17', description: 'QA transfer', ...o });
  show('UT-47 date xx', await bt({ transferDate: 'xx' }));
  console.log('ledger rows added', (await pg.query('select count(*) c from ledger')).rows[0].c - c0);
  const r = await bt(); show('UT-49 valid', r);
  console.log((await pg.query("select trans_type,trans_amt,mbno,code,narration from ledger where mbno in ($1,$2) order by ledgerid desc limit 8", [A, B])).rows);
  await pg.end();
})().catch(e => console.error(e));
