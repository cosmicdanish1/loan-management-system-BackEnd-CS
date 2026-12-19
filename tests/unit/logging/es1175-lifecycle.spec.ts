import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { installProcessLifecycleLogging } from '../../../src/common/logging/process-lifecycle';

describe('ES-1175 process lifecycle log', () => {
  const lines = (dir: string) => fs.readFileSync(path.join(dir, 'process-lifecycle.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('writes a boot line, and at the next start says the previous run was lost when it never wrote an exit line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const onSpy = jest.spyOn(process, 'on').mockImplementation(() => process);
    installProcessLifecycleLogging(dir, new Logger('t'));
    expect(lines(dir).map((l) => l.event)).toEqual(['boot']);
    installProcessLifecycleLogging(dir, new Logger('t')); // second start: first run never logged an exit
    expect(lines(dir).map((l) => l.event)).toEqual(['boot', 'previous-run-lost', 'boot']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ended without a shutdown line'));
    onSpy.mockRestore(); warn.mockRestore();
  });

  it('ES-1178: boot line carries memory figures, and a lost run reports the last heartbeat memory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-'));
    fs.writeFileSync(path.join(dir, 'process-lifecycle.log'), JSON.stringify({ event: 'boot', pid: 7, time: 't0' }) + '\n');
    fs.writeFileSync(path.join(dir, 'process-heartbeat.json'), JSON.stringify({ time: 't1', memory: { rssMb: 900, heapUsedMb: 850 } }));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const onSpy = jest.spyOn(process, 'on').mockImplementation(() => process);
    installProcessLifecycleLogging(dir, new Logger('t'));
    const [lost, boot] = lines(dir).slice(1);
    expect(lost.lastMemory).toEqual({ rssMb: 900, heapUsedMb: 850 });
    expect(boot.rssMb).toBeGreaterThan(0);
    expect(boot.heapLimitMb).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"rssMb":900'));
    onSpy.mockRestore(); warn.mockRestore();
  });

  it('does not report a lost run after a signal line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-'));
    fs.writeFileSync(path.join(dir, 'process-lifecycle.log'), JSON.stringify({ event: 'boot', pid: 1 }) + '\n' + JSON.stringify({ event: 'signal', pid: 1, signal: 'SIGTERM' }) + '\n');
    const onSpy = jest.spyOn(process, 'on').mockImplementation(() => process);
    installProcessLifecycleLogging(dir, new Logger('t'));
    expect(lines(dir).map((l) => l.event)).toEqual(['boot', 'signal', 'boot']);
    onSpy.mockRestore();
  });
});
