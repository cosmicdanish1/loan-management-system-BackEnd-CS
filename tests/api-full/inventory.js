// Prints every route with its query params and body fields (source for test data).
const { req } = require('./lib');
(async () => {
  const s = (await req('get', '/../docs-json')).data;
  const ref = (x) => (x?.$ref ? s.components.schemas[x.$ref.split('/').pop()] : x);
  const out = [];
  for (const [p, o] of Object.entries(s.paths)) for (const [m, op] of Object.entries(o)) {
    const b = ref(op.requestBody?.content?.['application/json']?.schema);
    const fields = b?.properties ? Object.entries(b.properties).map(([k, v]) => k + ((b.required || []).includes(k) ? '*' : '')).join(',') : '';
    const q = (op.parameters || []).filter((x) => x.in === 'query').map((x) => x.name + (x.required ? '*' : ''));
    out.push(`${m.toUpperCase()} ${p.replace('/api/v1', '')}${q.length ? ' ?' + q.join('&') : ''}${fields ? ' {' + fields + '}' : ''}`);
  }
  require('fs').writeFileSync(__dirname + '/results/inventory.txt', out.join('\n'));
  const names = {};
  for (const l of out) for (const m of l.split(' ')[1].matchAll(/\{(\w+)\}/g)) (names[m[1]] ||= []).push(l.split(' ')[1]);
  console.log(Object.entries(names).map(([k, v]) => `${k}(${v.length}): ${[...new Set(v.map((x) => x.split('/{' + k)[0]))].join(' ')}`).join('\n'));
  console.log('GETs with required query:', out.filter((l) => l.startsWith('GET') && /\?.*\*/.test(l)).length);
})();
