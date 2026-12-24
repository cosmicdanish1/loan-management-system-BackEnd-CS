import { X509Certificate } from 'crypto';
import * as fs from 'fs';
import { isStaffHttpsOn, officeAddresses, staffAppFiles } from './staff-app-files';

export const CERTIFICATE_WARNING_DAYS = 60;

export interface StaffCertificateNotice {
  kind: 'STAFF_CERTIFICATE';
  severity: 'warning' | 'error';
  title: string;
  body: string;
  dedupe_key: string;
}

/** ES-1246: Notification Centre conditions for the staff phone certificate. Silent while the phone connection is off. */
export function staffCertificateNotice(get: (k: string) => unknown = (k) => process.env[k], now = Date.now()): StaffCertificateNotice[] {
  if (!isStaffHttpsOn(get)) return [];
  const notice = (severity: 'warning' | 'error', title: string, body: string): StaffCertificateNotice[] =>
    [{ kind: 'STAFF_CERTIFICATE', severity, title, body, dedupe_key: 'staff-certificate' }];

  let cert: X509Certificate;
  try {
    cert = new X509Certificate(fs.readFileSync(staffAppFiles(get).cert));
  } catch {
    return notice('error', 'Staff phones cannot connect: no certificate', 'The phone connection is switched on, but this server has no usable certificate. An administrator has to get one from Kova.');
  }
  const ends = Date.parse(cert.validTo);
  const [y, m, d] = new Date(ends).toISOString().slice(0, 10).split('-');
  const days = Math.floor((ends - now) / 86_400_000);
  if (ends < now) {
    return notice('error', 'Staff phones cannot connect: the certificate has ended', `It ended on ${d}-${m}-${y}. An administrator has to get a new one from Kova. The desktop app is not affected.`);
  }
  if (!officeAddresses().some((a) => cert.checkIP(a))) {
    return notice('error', 'Staff phones cannot connect: the server address has changed', `The certificate is for ${cert.subjectAltName}. Give the server PC its old address back, or get a certificate for the new address from Kova.`);
  }
  if (days <= CERTIFICATE_WARNING_DAYS) {
    return notice('warning', `The staff phone certificate ends in ${days} day${days === 1 ? '' : 's'}`, `It ends on ${d}-${m}-${y}. After that staff phones cannot connect. An administrator should ask Kova for a new certificate now.`);
  }
  return [];
}
