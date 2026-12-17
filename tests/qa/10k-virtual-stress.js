const fs = require('fs');
const path = require('path');
const { http, login } = require('./lib');

const stages = [100, 500, 1000];
const timeout = 30000;
const routes = [
  { name: 'health', call: () => http('GET', '/health', { timeout }) },
  { name: 'dashboard-notices', call: t => http('GET', '/dashboard-notices', { token: t, timeout }) },
  { name: 'members-lookup', call: t => http('GET', '/members/lookup', { token: t, timeout }) },
  { name: 'loan-cases', call: t => http('GET', '/loans/cases?limit=20', { token: t, timeout }) },
  { name: 'balance-sheet', call: t => http('GET', '/reports/balance-sheet?asOnDate=2026-10-15', { token: t, timeout }) },
  { name: 'calculate-emi', call: t => http('POST', '/loans/calculate-emi', { token: t, body: { principal: 100000, annualRate: 12, tenureMonths: 36 }, timeout }) },
];

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

async function health() {
  const r = await http('GET', '/health', { timeout: 5000 });
  return r.status === 200;
}

async function runStage(tokens, concurrency) {
  const tokenPool = Array.isArray(tokens) ? tokens : [tokens];
  const started = Date.now();
  const results = new Array(concurrency);
  let unhealthy = 0;
  let monitor = true;
  const monitorPromise = (async () => {
    while (monitor) {
      if (!(await health())) unhealthy++;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  })();

  await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
    const route = routes[i % routes.length];
    const r = await route.call(tokenPool[i % tokenPool.length]);
    results[i] = { route: route.name, status: r.status, ms: r.ms };
  }));
  monitor = false;
  await monitorPromise;

  const latency = results.map(x => x.ms);
  const statuses = {};
  const byRoute = {};
  for (const r of results) {
    statuses[r.status] = (statuses[r.status] || 0) + 1;
    byRoute[r.route] ||= {};
    byRoute[r.route][r.status] = (byRoute[r.route][r.status] || 0) + 1;
  }
  return {
    concurrency,
    elapsedMs: Date.now() - started,
    requests: results.length,
    p50Ms: percentile(latency, 0.5),
    p95Ms: percentile(latency, 0.95),
    p99Ms: percentile(latency, 0.99),
    maxMs: Math.max(...latency),
    statuses,
    byRoute,
    failedHealthProbes: unhealthy,
  };
}

async function createLoadUsers(adminToken, count) {
  const stamp = Date.now().toString(36);
  const users = [];
  for (let i = 0; i < count; i++) {
    const username = `lt${stamp.slice(-6)}${String(i + 1).padStart(3, '0')}`;
    const password = `LoadTest!${stamp}_${String(i + 1).padStart(3, '0')}x`;
    const email = `${username}@example.test`;
    const r = await http('POST', '/admin/users', {
      token: adminToken,
      body: { username, email, password, firstName: 'Load', lastName: `Test${i + 1}`, role: 'clerk', isActive: true },
      timeout,
    });
    if (r.status >= 200 && r.status < 300) users.push({ username, password, id: r.json?.data?.id || r.json?.data?.data?.id || null });
    else if (i < 3) console.error(JSON.stringify({ createUserFailed: i + 1, status: r.status, response: r.text?.slice(0, 160) }));
  }
  return { stamp, users };
}

async function loginLoadUsers(users) {
  const results = await Promise.all(users.map(async user => ({ user, auth: await login(user.username, user.password) })));
  return results.filter(x => x.auth.token);
}

(async () => {
  const startedAt = new Date().toISOString();
  const first = await http('GET', '/health', { timeout: 5000 });
  if (first.status !== 200) throw new Error(`Backend preflight failed: HTTP ${first.status}`);
  const auth = await login();
  if (!auth.token) throw new Error(`Login failed: HTTP ${auth.res.status}`);

  const report = { startedAt, stages: [], createdUsers: 0, loggedInUsers: 0 };
  const loadUsers = await createLoadUsers(auth.token, 100);
  report.createdUsers = loadUsers.users.length;
  const credentialsPath = path.join(__dirname, 'results', `loadtest-users-${loadUsers.stamp}.json`);
  fs.mkdirSync(path.dirname(credentialsPath), { recursive: true });
  fs.writeFileSync(credentialsPath, JSON.stringify(loadUsers.users, null, 2));
  const userSessions = await loginLoadUsers(loadUsers.users);
  report.loggedInUsers = userSessions.length;
  report.credentialsFile = credentialsPath;
  const tokenPool = userSessions.map(x => x.auth.token);
  if (!tokenPool.length) throw new Error('No load-test user could log in');
  for (const concurrency of stages) {
    const row = await runStage(tokenPool, concurrency);
    row.distinctAuthenticatedUsers = tokenPool.length;
    report.stages.push(row);
    console.log(JSON.stringify(row));
    if (!(await health())) {
      report.abortedAt = concurrency;
      report.abortReason = 'health endpoint unavailable after stage';
      console.error(JSON.stringify({ abortedAt: concurrency, reason: report.abortReason }));
      break;
    }
  }
  report.finalHealth = await health();
  const out = path.join(__dirname, 'results', '10k-virtual-stress.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ finalHealth: report.finalHealth, output: out }));
})().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
