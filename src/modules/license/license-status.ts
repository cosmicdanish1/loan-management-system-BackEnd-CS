import { LicenseStatusResponse } from './dto/license.dto';
import { LICENSE_TYPES, NO_SERVER } from './license-crypto';
import { formatServerId } from './server-id';

/** The part of a stored license the status check needs. */
export interface StoredLicense {
  customer_name: string | null;
  activated_at: Date | null;
  expires_at: Date | null;
  grace_ends_at: Date | null;
  license_type: string | null;
  grace_days: number | null;
  server_id: string | null;
  last_seen_at: Date | null;
}

export interface LicenseEvaluation {
  response: LicenseStatusResponse;
  /** true = API calls are allowed (active or inside the grace period) */
  allowed: boolean;
}

/** A clock set back by more than this is treated as tampering (normal clock corrections are minutes, not days). */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 2 * 24 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function evaluateLicense(license: StoredLicense | null, now: Date, thisServerId: string): LicenseEvaluation {
  const serverIdShown = formatServerId(thisServerId);
  if (!license || !license.expires_at || !license.grace_ends_at) {
    return {
      allowed: false,
      response: {
        status: 'not_activated',
        days_remaining: 0,
        grace_days_remaining: 0,
        activated_at: null,
        expires_at: null,
        grace_ends_at: null,
        customer_name: null,
        license_type: null,
        grace_days: null,
        server_id: serverIdShown,
        server_bound: false,
        message: 'Software is not activated. Please enter your license key.',
      },
    };
  }

  const expiresAt = license.expires_at;
  const graceEndsAt = license.grace_ends_at;
  const daysToExpiry = Math.ceil((expiresAt.getTime() - now.getTime()) / MS_PER_DAY);
  const daysToGrace = Math.ceil((graceEndsAt.getTime() - now.getTime()) / MS_PER_DAY);
  const bound = !!license.server_id && license.server_id !== NO_SERVER;

  const base = {
    days_remaining: Math.max(0, daysToExpiry),
    grace_days_remaining: Math.max(0, daysToGrace),
    activated_at: license.activated_at,
    expires_at: license.expires_at,
    grace_ends_at: license.grace_ends_at,
    customer_name: license.customer_name,
    license_type: license.license_type ? LICENSE_TYPES[license.license_type] ?? license.license_type : null,
    grace_days: license.grace_days,
    server_id: serverIdShown,
    server_bound: bound,
  };

  if (bound && license.server_id !== thisServerId) {
    return {
      allowed: false,
      response: { ...base, status: 'expired', message: `This license was issued for a different server. This server's ID is ${serverIdShown}. Ask for a license issued for this server.` },
    };
  }

  if (license.last_seen_at && now.getTime() < license.last_seen_at.getTime() - CLOCK_ROLLBACK_TOLERANCE_MS) {
    return {
      allowed: false,
      response: { ...base, status: 'expired', message: 'The server date is earlier than a date this license has already seen. Correct the server date and time to continue.' },
    };
  }

  if (now < expiresAt) {
    return {
      allowed: true,
      response: {
        ...base,
        status: 'active',
        message: daysToExpiry <= 30 ? `License expires in ${daysToExpiry} days. Please renew soon.` : `License is active. Valid for ${daysToExpiry} more days.`,
      },
    };
  }
  if (now < graceEndsAt) {
    return {
      allowed: true,
      response: { ...base, status: 'grace', message: `License expired. Grace period: ${Math.max(0, daysToGrace)} days remaining. Please renew.` },
    };
  }
  return {
    allowed: false,
    response: { ...base, status: 'expired', message: 'License has expired. Software is locked. Please contact your administrator.' },
  };
}
