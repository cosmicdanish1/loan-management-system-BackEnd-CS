// usage: node probe.js '<json array of [method,url,body?,user?]>'
const { req, login } = require('./lib');
(async () => {
  for (const [m, u, b, who] of JSON.parse(require('fs').readFileSync(0, 'utf8'))) {
    const r = await req(m, u, { token: await login(who || 'tester'), body: b });
    console.log(r.status, m.toUpperCase(), u, b ? JSON.stringify(b).slice(0, 90) : '', '\n    ', JSON.stringify(r.data?.data !== undefined ? r.data.data : r.data?.message ?? r.data)?.slice(0, 260));
  }
})();
