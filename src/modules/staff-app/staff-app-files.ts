import { X509Certificate } from 'crypto';
import * as os from 'os';
import * as path from 'path';

type Get = (setting: string) => unknown;

/** Where the staff phone connection keeps its files (.env settings, with defaults). The updater never touches this folder. */
export function staffAppFiles(get: Get) {
  const cert = path.resolve(String(get('STAFF_APP_CERT_FILE') || './certs/staff-app/server.crt'));
  const key = path.resolve(String(get('STAFF_APP_KEY_FILE') || './certs/staff-app/server.key'));
  const beside = (name: string) => path.join(path.dirname(key), name);
  return {
    cert,
    /** In use now. */
    current: { key, csr: beside('server.csr'), info: beside('server.json') },
    /** A replacement key waiting for its certificate; the current one keeps working until then. */
    next: { key: beside('next.key'), csr: beside('next.csr'), info: beside('next.json') },
  };
}

export const isStaffHttpsOn = (get: Get): boolean => String(get('STAFF_APP_HTTPS_ENABLED') ?? 'false').trim().toLowerCase() === 'true';

/** The server ID a certificate was made for (its DNS entry). */
export const serverIdOf = (cert: X509Certificate): string | null => cert.subjectAltName?.match(/DNS:([a-z0-9-]+)(?=,|$)/)?.[1] ?? null;

/** This PC's own addresses on private (office) networks. */
export function officeAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
    .map((a) => a!.address);
}
