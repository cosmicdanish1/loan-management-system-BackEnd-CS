import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { X509Certificate, createPrivateKey } from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import { StaffAnnouncerService } from './staff-announcer.service';
import { isStaffHttpsOn, serverIdOf, staffAppFiles } from './staff-app-files';

/**
 * ES-1245: the encrypted port for the staff phone app, next to the desktop's http port and in the same process.
 * Off unless STAFF_APP_HTTPS_ENABLED=true. Nothing that goes wrong here may stop the desktop port: every problem is
 * logged and the phone port simply stays closed.
 */
@Injectable()
export class StaffHttpsService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(StaffHttpsService.name);
  private server: https.Server | null = null;
  private handler: ((req: any, res: any) => void) | null = null;

  private certificate: X509Certificate | null = null;
  private problem: string | null = null;

  constructor(private readonly config: ConfigService, private readonly announcer: StaffAnnouncerService) {}

  /** The server ID in the certificate now in use, or null while the phone port is closed. */
  get serverId(): string | null {
    return this.certificate && serverIdOf(this.certificate);
  }

  /** For the desktop window (ES-1253): is the port open, which port, and why not. */
  state() {
    return { listening: this.server !== null, port: Number(this.config.get('STAFF_APP_HTTPS_PORT', 3443)), problem: this.problem };
  }

  /** Called by main.ts after the desktop port is listening. Resolves to true when the phone port is open; never throws. */
  async start(handler: (req: any, res: any) => void): Promise<boolean> {
    this.handler = handler;
    this.problem = null;
    if (!isStaffHttpsOn((k) => this.config.get(k))) return false;
    try {
      const port = this.port();
      const { cert, key, x509 } = this.loadCertificate();
      const server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, handler);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => { server.off('error', reject); resolve(); });
      });
      server.on('error', (e) => this.logger.error(`Staff phone connection: ${e.message}`));
      this.server = server;
      this.certificate = x509;
      this.logger.log(`Staff phone connection is ON: https port ${port}`);
      this.announcer.start(port, x509);
      return true;
    } catch (e) {
      this.problem = (e as Error).message;
      this.logger.error(`Staff phone connection is OFF, the desktop app is not affected. Reason: ${(e as Error).message}`);
      return false;
    }
  }

  /** Reopens the phone port with the files now on disk (ES-1246: a new certificate needs no backend restart). */
  async restart(): Promise<boolean> {
    if (!this.handler) return false;
    await this.beforeApplicationShutdown();
    return this.start(this.handler);
  }

  async beforeApplicationShutdown(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.certificate = null;
    await this.announcer.stop();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections(); // phones keep connections open; do not hold up the stop for them
    });
  }

  private port(): number {
    const port = Number(this.config.get('STAFF_APP_HTTPS_PORT', 3443));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('STAFF_APP_HTTPS_PORT is not a valid port number.');
    if (port === Number(this.config.get('PORT', 3000))) throw new Error(`STAFF_APP_HTTPS_PORT is ${port}, the same as the desktop port.`);
    return port;
  }

  private loadCertificate(): { cert: Buffer; key: Buffer; x509: X509Certificate } {
    const files = staffAppFiles((k) => this.config.get(k));
    const cert = this.readFile(files.cert, 'certificate');
    const key = this.readFile(files.current.key, 'key');

    let x509: X509Certificate;
    try { x509 = new X509Certificate(cert); } catch { throw new Error('The certificate file cannot be read as a certificate.'); }
    const now = Date.now();
    if (now > Date.parse(x509.validTo)) throw new Error(`The certificate expired on ${x509.validTo}.`);
    if (now < Date.parse(x509.validFrom)) throw new Error(`The certificate is not valid before ${x509.validFrom}. Check the date of this PC.`);

    let matches = false;
    try { matches = x509.checkPrivateKey(createPrivateKey(key)); } catch { throw new Error('The key file cannot be read as a private key.'); }
    if (!matches) throw new Error('The certificate does not belong to the key file.');
    return { cert, key, x509 };
  }

  private readFile(file: string, what: string): Buffer {
    try {
      return fs.readFileSync(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new Error(code === 'ENOENT' ? `The ${what} file is missing: ${file}` : `The ${what} file cannot be opened (${code}): ${file}`);
    }
  }
}
