import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { run, setSetting, firewallCommands } = require('../../../scripts/update/staff-phones.js');

describe('"Allow staff phones" on the server PC (ES-1254)', () => {
  let root: string;
  let calls: string[];
  const exec = (cmd: string, args: string[]) => { calls.push(`${path.basename(cmd)} ${args.join(' ')}`); return args[2] === 'delete' ? 1 : 0; };
  const env = () => fs.readFileSync(path.join(root, '.env'));
  const write = (content: string | Buffer) => fs.writeFileSync(path.join(root, '.env'), content);
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-switch-')); calls = []; });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('changes its own line only and keeps every other byte', () => {
    const other = Buffer.concat([Buffer.from('# Fibe \u2014 settings\r\nJWT_SECRET=a=b$c\r\n#STAFF_APP_HTTPS_ENABLED=x\r\n'), Buffer.from([0x97, 0x0d, 0x0a])]);
    write(Buffer.concat([other, Buffer.from('STAFF_APP_HTTPS_ENABLED=false\r\nPORT=3001\r\n')]));
    expect(run('on', { root, exec, restart: false })).toBe(true);
    expect(env().equals(Buffer.concat([other, Buffer.from('STAFF_APP_HTTPS_ENABLED=true\r\nPORT=3001\r\n')]))).toBe(true);
  });
  it('adds the line to an older .env without it', () => {
    expect(setSetting('PORT=3001', 'X', 'true')).toBe('PORT=3001\nX=true\n');
    expect(setSetting('PORT=3001\r\n', 'X', 'true')).toBe('PORT=3001\r\nX=true\r\n');
  });
  it('on: both ports, private networks only, and the port from .env', () => {
    write('STAFF_APP_HTTPS_PORT=3555\n');
    run('on', { root, exec, restart: true });
    const added = calls.filter((c) => c.includes(' add '));
    expect(added).toHaveLength(2);
    expect(added.every((c) => c.endsWith('profile=private'))).toBe(true);
    expect(added[0]).toContain('protocol=TCP localport=3555');
    expect(added[1]).toContain('protocol=UDP localport=5353');
    expect(calls[calls.length - 1]).toBe('nssm.exe restart FibeBackend');
  });
  it('off: rules removed, none added', () => {
    write('STAFF_APP_HTTPS_ENABLED=true\n');
    expect(run('off', { root, exec, restart: false })).toBe(false);
    expect(env().toString()).toBe('STAFF_APP_HTTPS_ENABLED=false\n');
    expect(calls).toHaveLength(2);
    expect(firewallCommands(false, 3443).every((a: string[]) => a[2] === 'delete')).toBe(true);
  });
  it.each([['true', 4], ['false', 2]])('keep: the setting stays %s and the firewall follows it', (value, count) => {
    write(`STAFF_APP_HTTPS_ENABLED=${value}\n`);
    run('keep', { root, exec, restart: false });
    expect(env().toString()).toBe(`STAFF_APP_HTTPS_ENABLED=${value}\n`);
    expect(calls).toHaveLength(count);
  });
  it('a firewall that refuses changes nothing in .env; no .env and a wrong word are errors', () => {
    write('PORT=1\n');
    expect(() => run('on', { root, exec: () => 1, restart: false })).toThrow(/administrator/);
    expect(env().toString()).toBe('PORT=1\n');
    expect(() => run('maybe', { root, exec, restart: false })).toThrow(/on \| off/);
    fs.rmSync(path.join(root, '.env'));
    expect(() => run('on', { root, exec, restart: false })).toThrow(/missing/);
  });
});
