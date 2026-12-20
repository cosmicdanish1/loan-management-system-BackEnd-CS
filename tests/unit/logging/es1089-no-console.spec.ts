import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '../../../src');
// ES-1089: running code logs through Nest's Logger (so lines reach the log files with the request id).
// One-off scripts and the pre-boot DB config loader (runs before any logger exists) may print to the console.
const EXEMPT = [/^scripts[\\/]/, /^database[\\/]/, /^config[\\/]db-config\.loader\.ts$/, /migrations[\\/]/];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

it('no console.* call in running code', () => {
  const bad = walk(SRC)
    .map((f) => path.relative(SRC, f))
    .filter((rel) => !EXEMPT.some((r) => r.test(rel)))
    .filter((rel) => /^\s*[^/\s].*\bconsole\.(log|warn|error|info|debug)\(/m.test(
      fs.readFileSync(path.join(SRC, rel), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n')));
  expect(bad).toEqual([]);
});
