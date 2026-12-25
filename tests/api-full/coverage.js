// Which routes really succeeded, which were only proven to reject, and which were not exercised.
const fs = require('fs');
const path = require('path');
const { req, RESULTS } = require('./lib');
(async () => {
  const s = (await req('get', '/../docs-json')).data;
  const routes = [];
  for (const [p, o] of Object.entries(s.paths)) for (const m of Object.keys(o)) {
    const route = p.replace('/api/v1', '') || '/';
    routes.push({ key: `${m.toUpperCase()} ${route}`, m: m.toUpperCase(), route, re: new RegExp('^' + route.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\w+\}/g, '[^/]+') + '$'), literal: route.split('/').filter((x) => x && !x.startsWith('{')).length, ok: false, rejected: false, five: [] });
  }
  const match = (m, url) => routes.filter((r) => r.m === m && r.re.test(url.split('?')[0])).sort((a, b) => b.literal - a.literal)[0];
  for (const f of fs.readdirSync(RESULTS).filter((f) => /^(scen|sweep)-.*\.json$/.test(f) && f !== 'sweep-never.json')) {
    for (const x of JSON.parse(fs.readFileSync(path.join(RESULTS, f)))) {
      if (!x.method || !x.url || x.method === 'CHECK' || x.method === 'CRASH') continue;
      const r = x.key ? routes.find((q) => q.key === x.key) : match(x.method, x.url);
      if (!r) continue;
      if (x.status >= 200 && x.status < 300 && !x.softFail) r.ok = true;
      if (x.status >= 400 && x.status < 500 && x.status !== 401) r.rejected = true;
      if (x.status >= 500) r.five.push(x.status);
    }
  }
  const sum = (list) => ({ total: list.length, succeeded: list.filter((r) => r.ok).length, onlyRefused: list.filter((r) => !r.ok && r.rejected).length, neither: list.filter((r) => !r.ok && !r.rejected).length });
  const reads = routes.filter((r) => r.m === 'GET'), writes = routes.filter((r) => r.m !== 'GET');
  console.log('reads', JSON.stringify(sum(reads)), ' writes', JSON.stringify(sum(writes)));
  fs.writeFileSync(path.join(RESULTS, 'coverage.json'), JSON.stringify(routes.map(({ key, ok, rejected, five }) => ({ key, ok, rejected, five })), null, 1));
  console.log('--- writes without any success yet');
  console.log(writes.filter((r) => !r.ok).map((r) => r.key).join('\n'));
})();
