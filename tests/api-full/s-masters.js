const { run } = require('./scen');
run('masters', async ({ call, stamp, check, d }) => {
  const n = Number(stamp) % 800 + 100;
  // master CRUD: create, read, update, delete
  await call('post', '/admin/cast-categories', { id: n, name: 'APITEST cast ' + stamp });
  await call('patch', `/admin/cast-categories/${n}`, { name: 'APITEST cast upd ' + stamp });
  await call('get', `/admin/cast-categories/${n}`);
  await call('delete', `/admin/cast-categories/${n}`);
  await call('get', `/admin/cast-categories/${n}`, undefined, { want: 404 });

  const code = String(9000 + (n % 900));
  await call('post', '/admin/designations', { code, name: 'APITEST desig ' + stamp, level: 1 });
  await call('post', '/admin/designations', { code, name: 'dup' }, { want: '4xx', note: 'duplicate designation' });
  await call('patch', `/admin/designations/${code}`, { name: 'APITEST desig upd ' + stamp });
  await call('delete', `/admin/designations/${code}`);

  await call('post', '/admin/wings', { wingId: String(n), wingName: 'APITEST wing ' + stamp, state: '1' });
  await call('patch', `/admin/wings/${n}`, { wingName: 'APITEST wing upd' });
  await call('post', '/admin/offices', { officeId: 9000 + (n % 900), officeName: 'APITEST office', wingId: String(n), division: 1, address: 'A', city: 'Bhilai' });
  await call('patch', `/admin/offices/${9000 + (n % 900)}`, { officeName: 'APITEST office upd' });
  await call('delete', `/admin/wings/${n}`, undefined, { want: '4xx', note: 'wing that still has an office' });
  await call('delete', `/admin/offices/${9000 + (n % 900)}`);
  await call('delete', `/admin/wings/${n}`);

  // system configuration
  let r = await call('post', '/admin/config/system', { key: 'APITEST_KEY_' + stamp, name: 'API test', value: '5', dataType: 'number', category: 'system_settings', isActive: true, isReadonly: false });
  if (r.d?.id) {
    await call('get', `/admin/config/system/key/APITEST_KEY_${stamp}`);
    await call('put', `/admin/config/system/${r.d.id}`, { value: '6' });
    await call('delete', `/admin/config/system/${r.d.id}`);
  }
  const slab = (x) => ({ name: 'APITEST ' + x, type: 'recurring_deposit', minAmount: 100, maxAmount: 200, minTenure: 30, maxTenure: 60, interestRate: 5, isActive: true, effectiveFrom: '2026-04-01' });
  for (const base of ['/admin/config/deposit-slabs', '/admin/deposit-loan-slabs']) {
    r = await call('post', base, slab(stamp));
    if (r.d?.id) {
      await call(base.includes('config') ? 'put' : 'patch', `${base}/${r.d.id}`, { interestRate: 6 });
      const g = await call('get', `${base}/${r.d.id}`);
      check('slab update persisted ' + base, Number(g.d?.interestRate) === 6, JSON.stringify(g.d));
      await call('delete', `${base}/${r.d.id}`);
    }
  }
  await call('post', '/admin/config/deposit-slabs', { ...slab('bad'), minAmount: 500, maxAmount: 100 }, { want: '4xx', note: 'min above max' });
  await call('post', '/admin/config/deposit-slabs/bulk', { type: 'recurring_deposit', rows: [slab('bulk')] });
  r = await call('post', '/admin/config/interest-rates', { name: 'APITEST rate ' + stamp, type: 'savings', rate: 4, effectiveFrom: '2026-04-01' });
  if (r.d?.id) {
    await call('put', `/admin/config/interest-rates/${r.d.id}`, { rate: 4.5 });
    await call('delete', `/admin/config/interest-rates/${r.d.id}`);
  }
  const br = await call('get', '/admin/config/business-rules');
  if (Array.isArray(br.d) && br.d.length) await call('post', '/admin/config/business-rules/bulk', { rules: br.d.slice(0, 1).map((x) => ({ key: x.key, value: x.value })) });
  else await call('post', '/admin/config/business-rules/bulk', { rules: [] }, { want: '4xx' });
  await call('post', '/admin/config/system/initialize', {});

  // templates
  const cert = { templateName: 'APITEST cert ' + stamp, accountType: 'SHARE', isDefault: false, fields: [{ label: 'Name', dataKey: 'memberName', rowPos: 1, colPos: 1 }] };
  r = await call('post', '/admin/certificate-templates', cert);
  if (r.d?.id) { await call('put', `/admin/certificate-templates/${r.d.id}`, { ...cert, templateName: cert.templateName + ' v2' }); await call('get', `/admin/certificate-templates/${r.d.id}`); await call('delete', `/admin/certificate-templates/${r.d.id}`); }
  const pass = { templateName: 'APITEST passbook ' + stamp, accountType: 'Recurring Deposit', isDefault: false, pageSettings: { totalPages: 1, linesPerPage: 20, lineStartNumber: 1, incrementLevel: 1 }, fields: [{ name: 'Date', rowPos: 1, colPos: 1, fieldType: 'date' }] };
  r = await call('post', '/admin/passbook-templates', pass);
  if (r.d?.id) { await call('put', `/admin/passbook-templates/${r.d.id}`, { ...pass, templateName: pass.templateName + ' v2' }); await call('delete', `/admin/passbook-templates/${r.d.id}`); }
});
