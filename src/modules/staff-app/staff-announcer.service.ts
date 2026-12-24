import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { X509Certificate } from 'crypto';
import * as multicastDns from 'multicast-dns';
import { officeAddresses, serverIdOf } from './staff-app-files';

export const SERVICE_TYPE = '_fibe-loan._tcp.local';
const ALL_SERVICES = '_services._dns-sd._udp.local';
const CHECK_MS = 60_000;
const GOODBYE_MS = 500;

export interface Announced { serverId: string; address: string; port: number }

/** The mDNS records phones look for. They hold the server ID, address and port, and nothing else. ttl 0 means "gone". */
export function recordsOf(a: Announced, gone = false): any[] {
  const instance = `${a.serverId}.${SERVICE_TYPE}`;
  const host = `${a.serverId}.local`;
  const ttl = (seconds: number) => (gone ? 0 : seconds);
  return [
    { name: SERVICE_TYPE, type: 'PTR', ttl: ttl(4500), data: instance },
    { name: instance, type: 'SRV', ttl: ttl(120), flush: true, data: { target: host, port: a.port, priority: 0, weight: 0 } },
    { name: instance, type: 'TXT', ttl: ttl(4500), flush: true, data: [`id=${a.serverId}`] },
    { name: host, type: 'A', ttl: ttl(120), flush: true, data: a.address },
  ];
}

/** The answer to a query, or null when it is not about this service. */
export function answerTo(questions: { name: string; type: string }[], a: Announced): { answers: any[]; additionals: any[] } | null {
  const own = [...recordsOf(a), { name: ALL_SERVICES, type: 'PTR', ttl: 4500, data: SERVICE_TYPE }];
  const answers = own.filter((r) => questions.some((q) => q.name.toLowerCase() === r.name && (q.type === r.type || q.type === 'ANY')));
  if (!answers.length) return null;
  return { answers, additionals: recordsOf(a).filter((r) => !answers.some((x) => x.name === r.name && x.type === r.type)) };
}

/**
 * ES-1247: tells phones on the office network where the server is, so nobody types an address.
 * Runs only while the https port is open. On an installed (production) server it is on; anywhere else, such as a developer's
 * PC, only with STAFF_APP_ANNOUNCE=true. A backup or test server must have STAFF_APP_ANNOUNCE=false: phones refuse to
 * connect when they find two servers. A problem here never affects the phone port or the desktop app.
 */
@Injectable()
export class StaffAnnouncerService {
  private readonly logger = new Logger(StaffAnnouncerService.name);
  private source: { port: number; cert: X509Certificate } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private live: { socket: any; what: Announced } | null = null;
  private lastProblem = '';

  constructor(private readonly config: ConfigService) {}

  start(port: number, cert: X509Certificate): void {
    if (!this.allowed()) {
      this.logger.log('The server does not announce itself on the network (STAFF_APP_ANNOUNCE).');
      return;
    }
    this.source = { port, cert };
    void this.check();
    // The network may come up after the service, or the address may change.
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.source = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.silence();
  }

  private allowed(): boolean {
    const setting = String(this.config.get('STAFF_APP_ANNOUNCE') ?? '').trim().toLowerCase();
    return setting ? setting === 'true' : this.config.get('NODE_ENV') === 'production';
  }

  /** Starts, moves or stops the announcement to match the address this PC has now. */
  private async check(): Promise<void> {
    if (!this.source) return;
    const { port, cert } = this.source;
    const serverId = serverIdOf(cert);
    // Only the address the certificate is for: phones refuse the server at any other.
    const address = officeAddresses().find((a) => cert.checkIP(a));
    if (this.live && this.live.what.address === address) return;
    await this.silence();
    if (!this.source) return;
    if (!serverId || !address) {
      this.problem(serverId ? 'this PC does not have the address in the certificate' : 'the certificate holds no server ID');
      return;
    }
    this.announce({ serverId, address, port });
  }

  private announce(what: Announced): void {
    try {
      const socket = multicastDns({ interface: what.address, bind: '0.0.0.0' });
      this.live = { socket, what };
      socket.on('error', (e: Error) => {
        this.problem(e.message);
        void this.silence();
      });
      socket.on('warning', () => undefined); // unreadable packets of other devices
      socket.on('query', (query: any, from: { address: string; port: number }) => {
        const answer = answerTo(query.questions ?? [], what);
        if (!answer) return;
        // Simple clients ask from another port and expect the answer there (RFC 6762, 6.7).
        if (from.port !== 5353) socket.respond({ id: query.id, questions: query.questions, ...answer }, from);
        else socket.respond(answer);
      });
      const tell = () => { if (this.live?.socket === socket) socket.respond({ answers: recordsOf(what) }); };
      socket.on('ready', () => {
        this.lastProblem = '';
        this.logger.log(`The server announces itself to phones as ${what.serverId} at ${what.address}:${what.port}`);
        tell();
        setTimeout(tell, 1000).unref(); // RFC 6762 asks for two announcements
      });
    } catch (e) {
      this.live = null;
      this.problem((e as Error).message);
    }
  }

  private async silence(): Promise<void> {
    const live = this.live;
    this.live = null;
    if (!live) return;
    await new Promise<void>((resolve) => {
      const close = () => { clearTimeout(limit); live.socket.destroy(() => resolve()); };
      const limit = setTimeout(close, GOODBYE_MS);
      live.socket.respond({ answers: recordsOf(live.what, true) }, null, close);
    });
  }

  /** Once per problem, not every minute. */
  private problem(reason: string): void {
    if (reason === this.lastProblem) return;
    this.lastProblem = reason;
    this.logger.warn(`Phones cannot find the server by themselves: ${reason}. They can still connect with the address or QR code.`);
  }
}
