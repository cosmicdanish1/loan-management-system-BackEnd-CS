import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { StaffPhone } from '../auth/staff-phone';
import { isFromOffice } from './office-network';

/**
 * ES-1245: keeps the two ports apart.
 *
 *  - https port (phones): answers only the staff-app pages and the staff sign-in, two-step, refresh and sign-out pages.
 *    ES-1252: and only to the office network, never through the internet tunnel.
 *  - http port (desktop): answers everything as before, except the staff-app pages, which must never travel unencrypted.
 *
 * Which port a request came in on is read from the socket itself, never from a header a caller could send.
 */
const SIGN_IN_PATHS = [
  'auth/login',
  'auth/refresh',
  'auth/logout',
  'auth/2fa/login/verify',
  'auth/2fa/login/enroll/begin',
  'auth/2fa/login/enroll/confirm',
];

/** Lower case, decoded, single slashes, no trailing slash: every spelling of a path is judged the same way. */
function normalise(path: string): string {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* badly encoded: judge it as it is */ }
  return p.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '');
}

/** ES-1248: the only pages a phone may open before it is approved. */
const OPEN_TO_ANY_PHONE = ['staff-app/hello', 'staff-app/pair'];

/**
 * ES-1248: on the https port every other page needs the secret of an approved phone, checked before anything else and so before
 * a password. Goes right after the gate below.
 */
export function createStaffPhoneCheck(apiPrefix: string, identify: (secret: unknown, appVersion: unknown) => Promise<StaffPhone>) {
  const prefix = `/${apiPrefix.toLowerCase().replace(/^\/+|\/+$/g, '')}`;
  const open = new Set(OPEN_TO_ANY_PHONE.map((p) => `${prefix}/${p}`));

  return (req: any, _res: any, next: (err?: unknown) => void): void => {
    if (req.socket?.encrypted !== true || open.has(normalise(String(req.path ?? '')))) return next();
    identify(req.headers['x-staff-phone'], req.headers['x-app-version']).then((phone) => { req.staffPhone = phone; next(); }, next);
  };
}

export function createStaffPortGate(apiPrefix: string) {
  const prefix = `/${apiPrefix.toLowerCase().replace(/^\/+|\/+$/g, '')}`;
  const staffApp = `${prefix}/staff-app`;
  const signIn = new Set(SIGN_IN_PATHS.map((p) => `${prefix}/${p}`));

  return (req: any, _res: any, next: (err?: unknown) => void): void => {
    const path = normalise(String(req.path ?? ''));
    const isStaffApp = path === staffApp || path.startsWith(`${staffApp}/`);

    if (req.socket?.encrypted === true) {
      if (!isFromOffice(req)) {
        return next(new ForbiddenException({ statusCode: 403, code: 'OFFICE_ONLY', message: 'The staff app works only on the office Wi-Fi.' }));
      }
      const isSignIn = signIn.has(path) && (req.method === 'POST' || req.method === 'OPTIONS');
      return isStaffApp || isSignIn ? next() : next(new NotFoundException('This page is not available on the phone connection.'));
    }
    if (isStaffApp) {
      return next(new ForbiddenException({ message: 'The staff phone app must use the secure connection.', code: 'HTTPS_REQUIRED' }));
    }
    next();
  };
}
