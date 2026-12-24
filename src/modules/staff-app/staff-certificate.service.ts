import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'child_process';
import { X509Certificate, createPrivateKey, generateKeyPairSync } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createCertificateRequest, publicKeyFingerprint } from './certificate-request';
import { isStaffHttpsOn, officeAddresses, staffAppFiles } from './staff-app-files';
import { StaffHttpsService } from './staff-https.service';

interface ServerInfo { serverId: string; society: string; createdAt: string }
type KeySet = ReturnType<typeof staffAppFiles>['current'];

/**
 * ES-1246: the server's own key, its certificate request, and the certificate Kova signs for it.
 * The private key is made here, never leaves this PC and is never returned by any endpoint.
 */
@Injectable()
export class StaffCertificateService {
  private readonly logger = new Logger(StaffCertificateService.name);

  constructor(private readonly config: ConfigService, private readonly https: StaffHttpsService) {}

  status() {
    const files = this.files();
    const waiting = fs.existsSync(files.next.key);
    return {
      enabled: isStaffHttpsOn((k) => this.config.get(k)),
      addresses: officeAddresses(),
      ...this.https.state(),
      request: this.requestOf(waiting ? files.next : files.current),
      /** true: a replacement key waits for its certificate, the old one is still in use. */
      replacing: waiting,
      certificate: this.installed(files.cert),
    };
  }

  /** Makes the key and the request. An existing key is only replaced when asked, and stays in use until the new certificate is installed. */
  createRequest(society: string, serverId: string, replace = false) {
    const files = this.files();
    const exists = fs.existsSync(files.current.key);
    if (exists && !replace) {
      throw new ConflictException('This server already has a key. To renew the certificate, send the existing request to Kova again. Replace the key only if it may have leaked or the PC is new.');
    }
    const target = exists ? files.next : files.current;
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const info: ServerInfo = { serverId, society, createdAt: new Date().toISOString() };

    fs.mkdirSync(path.dirname(target.key), { recursive: true });
    this.writeLocked(target.key, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    fs.writeFileSync(target.csr, createCertificateRequest(privateKey, society, serverId));
    fs.writeFileSync(target.info, JSON.stringify(info, null, 2));
    this.logger.log(`Certificate request made for server ID ${serverId}${exists ? ' (replaces the current key once its certificate is installed)' : ''}`);
    return this.status();
  }

  /** Takes in the certificate signed by Kova, after checking that it is really the one for this server. */
  async install(pem: string) {
    let cert: X509Certificate;
    try { cert = new X509Certificate(pem); } catch { throw new BadRequestException('This is not a certificate. Use the server.crt file you received from Kova.'); }

    const files = this.files();
    const owner = [files.next, files.current].find((s) => this.matches(cert, s));
    if (!owner) throw new BadRequestException('This certificate does not belong to the key on this server. Kova must sign the request made on this PC.');
    const info = this.readInfo(owner);
    if (!info) throw new BadRequestException('The server ID of this key is not known. Make a new request on this server.');
    if (cert.ca || cert.checkIssued(cert)) throw new BadRequestException('This certificate was not signed by Kova.');
    if (!cert.checkHost(info.serverId, { subject: 'never', wildcards: false })) {
      throw new BadRequestException(`This certificate is not for server ID ${info.serverId}.`);
    }
    const addresses = officeAddresses();
    if (!addresses.some((a) => cert.checkIP(a))) {
      throw new BadRequestException(`This certificate is for another address (${cert.subjectAltName ?? 'none'}). This PC has ${addresses.join(', ') || 'no office address'}.`);
    }
    if (Date.now() > Date.parse(cert.validTo)) throw new BadRequestException(`This certificate ended on ${cert.validTo}.`);
    if (Date.now() < Date.parse(cert.validFrom)) throw new BadRequestException(`This certificate is not valid before ${cert.validFrom}. Check the date of this PC.`);

    fs.mkdirSync(path.dirname(files.cert), { recursive: true });
    const fresh = `${files.cert}.new`;
    fs.writeFileSync(fresh, cert.toString());
    if (owner === files.next) {
      for (const part of ['key', 'csr', 'info'] as const) fs.renameSync(files.next[part], files.current[part]);
    }
    fs.renameSync(fresh, files.cert);
    this.logger.log(`Certificate installed for server ID ${info.serverId}, valid until ${cert.validTo}`);
    return { ...this.status(), listening: await this.https.restart() };
  }

  private files() {
    return staffAppFiles((k) => this.config.get(k));
  }

  private matches(cert: X509Certificate, set: KeySet): boolean {
    try { return cert.checkPrivateKey(createPrivateKey(fs.readFileSync(set.key))); } catch { return false; }
  }

  private readInfo(set: KeySet): ServerInfo | null {
    try { return JSON.parse(fs.readFileSync(set.info, 'utf8')); } catch { return null; }
  }

  private requestOf(set: KeySet) {
    try {
      const info = this.readInfo(set);
      return {
        serverId: info?.serverId ?? null,
        society: info?.society ?? null,
        csr: fs.readFileSync(set.csr, 'utf8'),
        fingerprint: publicKeyFingerprint(createPrivateKey(fs.readFileSync(set.key))),
      };
    } catch { return null; }
  }

  private installed(file: string) {
    try {
      const cert = new X509Certificate(fs.readFileSync(file));
      const ends = Date.parse(cert.validTo);
      return {
        validTo: new Date(ends).toISOString(),
        daysLeft: Math.floor((ends - Date.now()) / 86_400_000),
        issuedFor: cert.subjectAltName ?? null,
        serial: cert.serialNumber,
        addressMatches: officeAddresses().some((a) => cert.checkIP(a)),
      };
    } catch { return null; }
  }

  /** The file is locked while still empty, so the key is never readable by others, not even for a moment. */
  private writeLocked(file: string, content: string): void {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, '', { mode: 0o600 });
    try {
      if (process.platform === 'win32') {
        const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
        const run = (exe: string, args: string[]) => execFileSync(path.join(system32, exe), args, { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
        const me = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-[\d-]+/)?.[0];
        if (!me) throw new Error('the service account could not be read');
        // Local System, Administrators, and the account this service runs as. Nobody else.
        run('icacls.exe', [file, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F', `*${me}:F`]);
      }
      fs.writeFileSync(file, content);
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw new Error(`The key file could not be protected, so no key was made: ${(e as Error).message}`);
    }
  }
}
