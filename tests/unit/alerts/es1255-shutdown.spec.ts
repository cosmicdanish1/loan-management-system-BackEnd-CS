import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { installProcessLifecycleLogging } from '../../../src/common/logging/process-lifecycle';
import { AlertsHealthService } from '../../../src/modules/alerts/alerts-health.service';

/** The SIGINT listener the alerts service registers, with the state file left alone. */
function alertsListener() {
  const svc: any = Object.create(AlertsHealthService.prototype);
  Object.assign(svc, { state: {}, saveState: jest.fn(), markClean: jest.fn() });
  const listeners: Record<string, () => void> = {};
  const once = jest.spyOn(process, 'once').mockImplementation(((e: string, fn: () => void) => { listeners[e] = fn; return process; }) as any);
  svc.markRunning();
  once.mockRestore();
  return { stop: listeners.SIGINT, markClean: svc.markClean as jest.Mock };
}

describe('ES-1255 stopping the backend', () => {
  let kill: jest.SpyInstance;
  beforeEach(() => { kill = jest.spyOn(process, 'kill').mockImplementation(() => true); });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it('alerts leave ending the process to the app that is closing itself', () => {
    const { stop, markClean } = alertsListener();
    jest.spyOn(process, 'listenerCount').mockReturnValue(1);
    stop();
    expect(markClean).toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('a script without shutdown handling is still ended', () => {
    const { stop } = alertsListener();
    jest.spyOn(process, 'listenerCount').mockReturnValue(0);
    stop();
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
  });

  it('a stop that hangs is ended after 10 seconds, and the log says so', () => {
    jest.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'es1255-'));
    const listeners: Record<string, () => void> = {};
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(process, 'on').mockImplementation(((e: string, fn: () => void) => { listeners[e] = fn; return process; }) as any);
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    installProcessLifecycleLogging(dir, new Logger('t'));
    listeners.SIGINT();
    jest.advanceTimersByTime(9_900);
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(200);
    expect(exit).toHaveBeenCalledWith(0);
    expect(fs.readFileSync(path.join(dir, 'process-lifecycle.log'), 'utf8')).toContain('shutdown-forced');
  });
});
