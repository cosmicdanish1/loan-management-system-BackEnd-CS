// Test server only: refuse every outbound connection except to this machine.
const net = require('net');
const fs = require('fs');
const path = require('path');
const LOG = path.join(process.cwd(), 'blocked-network.log');
const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '::', '0.0.0.0', undefined, null, '']);
const orig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  let host, pipe;
  if (a && typeof a === 'object') { host = a.host; pipe = a.path; }
  else if (typeof a === 'number' || /^\d+$/.test(String(a))) { host = typeof args[1] === 'string' ? args[1] : undefined; }
  else { pipe = a; }
  if (!pipe && !LOCAL.has(host)) {
    fs.appendFileSync(LOG, `${new Date().toISOString()} blocked ${host}:${a && a.port || a}\n`);
    process.nextTick(() => this.destroy(new Error(`API test guard: outbound connection to ${host} blocked`)));
    return this;
  }
  return orig.apply(this, args);
};
console.log('[netguard] outbound network blocked (loopback only)');

// Resolve tsconfig path aliases against the test build.
const Module = require('module');
const DIST = path.join(__dirname, '../../dist-apitest');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  const m = /^@(config|modules|common|utils)\/(.*)$/.exec(request) || /^@\/(.*)$/.exec(request);
  if (m) request = m.length === 3 ? path.join(DIST, m[1], m[2]) : path.join(DIST, m[1]);
  return resolve.call(this, request, ...rest);
};
