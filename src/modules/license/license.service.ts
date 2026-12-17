import { Injectable, BadRequestException, ServiceUnavailableException, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';
import { LicenseKey, LicenseStatus } from './entities/license-key.entity';
import { ActivateLicenseDto, LicenseStatusResponse } from './dto/license.dto';
import { verifyV2Key, verifyV3Key, isLegacyAllowed, NO_SERVER } from './license-crypto';
import { getServerId, formatServerId } from './server-id';
import { AuditLogService } from '../../common/logging/audit.service';
import { evaluateLicense, LicenseEvaluation } from './license-status';

// Must match generate-license.js. There is deliberately NO fallback value here: a secret written in the source would let
// anyone who has the installer sign their own license keys (ES-393). It must come from LICENSE_SECRET in .env.
function licenseSecret(): string | null {
  const s = (process.env.LICENSE_SECRET || '').trim();
  return s || null;
}
/** Grace period of the older key formats (PWT0 / PWT1), which do not carry one. FLM1 keys carry their own (ES-1057). */
const DEFAULT_GRACE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The stored license is read from the database at most once a minute. Every API request goes through the license
 * guard (ES-914), so the check itself must be cheap, but a lock or an activation must still take effect within a minute
 * (activation clears this at once).
 */
const SNAPSHOT_TTL_MS = 60 * 1000;
/** last_seen_at is written at most once an hour */
const LAST_SEEN_WRITE_EVERY_MS = 60 * 60 * 1000;

// ── Key format: PWT0-CCCC-DDDD-SSSS-SSSS ──────────────────────────────────
// CCCC = customer code (4 chars)
// DDDD = expiry days since epoch in base36 (4 chars)
// SSSS-SSSS = HMAC signature (8 hex chars split into two groups of 4)

function parseAndVerifyKey(key: string, secret: string): { customerCode: string; expiryDate: Date } | null {
  // Normalise: uppercase, trim
  const k = key.trim().toUpperCase();
  const parts = k.split('-');

  // Expect exactly 5 parts: PWT0, CCCC, DDDD, SSSS, SSSS
  if (parts.length !== 5 || parts[0] !== 'PWT0') return null;

  const [, customerCode, expiryEncoded, sig1, sig2] = parts;
  if (!customerCode || !expiryEncoded || !sig1 || !sig2) return null;

  const payload = `${customerCode}${expiryEncoded}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex')
    .toUpperCase()
    .slice(0, 8);

  const providedSig = `${sig1}${sig2}`;
  if (providedSig !== expectedSig) return null;

  // Decode expiry
  const expiryDays = parseInt(expiryEncoded, 36);
  if (isNaN(expiryDays)) return null;

  const expiryDate = new Date(expiryDays * MS_PER_DAY);
  return { customerCode, expiryDate };
}

interface ParsedKey {
  customerCode: string;
  expiryDate: Date;
  graceDays: number;
  licenseType: string | null;
  serverId: string | null; // null = not bound
  issuedAt: Date | null;
}

@Injectable()
export class LicenseService implements OnModuleInit {
  private readonly logger = new Logger(LicenseService.name);

  private snapshot: { at: number; license: LicenseKey | null } | null = null;
  private lastSeenWriteAt = 0;

  constructor(
    @InjectRepository(LicenseKey)
    private readonly licenseRepo: Repository<LicenseKey>,
  ) {}

  /** Idempotent schema upkeep; safe to run on every start. */
  async onModuleInit(): Promise<void> {
    try {
      // Format 2 keys are about 120 characters and FLM1 keys about 150; the column used to hold 50.
      await this.licenseRepo.query('ALTER TABLE license_keys ALTER COLUMN "key" TYPE VARCHAR(200)');
    } catch (e: any) {
      this.logger.warn(`[License] could not widen license_keys.key: ${e?.message}`);
    }
    try {
      await this.licenseRepo.query(`
        ALTER TABLE license_keys
          ADD COLUMN IF NOT EXISTS license_type VARCHAR(1),
          ADD COLUMN IF NOT EXISTS grace_days INTEGER,
          ADD COLUMN IF NOT EXISTS server_id VARCHAR(10),
          ADD COLUMN IF NOT EXISTS issued_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP`);
    } catch (e: any) {
      this.logger.error(`[License] could not add the FLM1 columns to license_keys: ${e?.message}`);
    }
    this.logger.log(`[License] This server's ID is ${formatServerId(getServerId())}`);
  }

  /** Checks the key and returns what it says, or throws a message for the person activating. */
  private parseKey(cleanKey: string): ParsedKey {
    if (cleanKey.startsWith('FLM1-')) {
      const v = verifyV3Key(cleanKey);
      const expiryDays = v ? parseInt(v.expiryEncoded, 36) : NaN;
      const issuedDays = v ? parseInt(v.issuedEncoded, 36) : NaN;
      if (!v || isNaN(expiryDays) || isNaN(issuedDays)) throw new BadRequestException('Invalid license key. Please check and try again.');
      const bound = v.serverId !== NO_SERVER;
      if (bound && v.serverId !== getServerId()) {
        throw new BadRequestException(
          `This license key was issued for a different server. This server's ID is ${formatServerId(getServerId())}. Send this ID to get a key for this server.`,
        );
      }
      return {
        customerCode: v.customerCode,
        expiryDate: new Date(expiryDays * MS_PER_DAY),
        graceDays: v.graceDays,
        licenseType: v.typeCode,
        serverId: bound ? v.serverId : null,
        issuedAt: new Date(issuedDays * MS_PER_DAY),
      };
    }
    if (cleanKey.startsWith('PWT1-')) {
      // Format 2: signed with the issuer's private key, checked with the public key built into the backend (ES-393)
      const v = verifyV2Key(cleanKey);
      const days = v ? parseInt(v.expiryEncoded, 36) : NaN;
      if (!v || isNaN(days)) throw new BadRequestException('Invalid license key. Please check and try again.');
      return { customerCode: v.customerCode, expiryDate: new Date(days * MS_PER_DAY), graceDays: DEFAULT_GRACE_DAYS, licenseType: null, serverId: null, issuedAt: null };
    }
    if (cleanKey.startsWith('PWT0-')) {
      // Format 1 (shared secret) is only honoured during the announced overlap (LICENSE_LEGACY_UNTIL)
      if (!isLegacyAllowed()) {
        throw new BadRequestException('This license key is in the old format and is no longer accepted. Please ask for a new key.');
      }
      const secret = licenseSecret();
      if (!secret) {
        this.logger.error('[License] LICENSE_SECRET is not set in .env: old-format license keys cannot be verified');
        throw new ServiceUnavailableException('License checking is not configured on this server (LICENSE_SECRET is missing). Ask your administrator.');
      }
      const p = parseAndVerifyKey(cleanKey, secret);
      if (!p) throw new BadRequestException('Invalid license key. Please check and try again.');
      return { ...p, graceDays: DEFAULT_GRACE_DAYS, licenseType: null, serverId: null, issuedAt: null };
    }
    throw new BadRequestException('Invalid license key. Please check and try again.');
  }

  /**
   * Activate a self-validating license key.
   * - Verifies the signature (no DB pre-insert needed) and, for FLM1 keys, that the key is for this server
   * - Replaces any existing license; the revoke and the save are one transaction (ES-1019), so a failure can never
   *   leave the server with no license at all
   */
  async activate(dto: ActivateLicenseDto): Promise<LicenseStatusResponse> {
    // Keys may be pasted with spaces or line breaks
    const cleanKey = dto.key.replace(/\s+/g, '').toUpperCase();
    const parsed = this.parseKey(cleanKey);

    const now = new Date();
    if (parsed.expiryDate < now) {
      throw new BadRequestException('This license key has already expired.');
    }

    // A key made for another society must not replace this society's license. Only FLM1 keys carry a permanent
    // society code (older keys used a code made from the company name), so the rule applies when both the
    // current license and the new key are FLM1: a society moving from an older key to its first FLM1 key is accepted.
    if (parsed.licenseType) {
      const current = await this.licenseRepo
        .createQueryBuilder('l')
        .where('l.status IN (:...statuses)', { statuses: [LicenseStatus.ACTIVE, LicenseStatus.EXPIRED] })
        .orderBy('l.activated_at', 'DESC')
        .getOne();
      if (current?.license_type && current.customer_name && current.customer_name !== parsed.customerCode) {
        throw new BadRequestException(
          `This license key belongs to a different society (code ${parsed.customerCode}). This server is licensed to society code ${current.customer_name}. Please check that you are using the right key.`,
        );
      }
    }

    // ES-1019: a key that ends sooner than the licence already running must not replace it (this route is public)
    const running = await this.licenseRepo
      .createQueryBuilder('l')
      .where('l.status = :st', { st: LicenseStatus.ACTIVE })
      .orderBy('l.expires_at', 'DESC')
      .getOne();
    if (running?.expires_at && running.key !== cleanKey && parsed.expiryDate.getTime() < new Date(running.expires_at).getTime()) {
      throw new BadRequestException(
        `This key ends on ${parsed.expiryDate.toISOString().slice(0, 10)}, before the current license (${new Date(running.expires_at).toISOString().slice(0, 10)}). It was not applied.`,
      );
    }

    const graceEndsAt = new Date(parsed.expiryDate.getTime() + parsed.graceDays * MS_PER_DAY);

    const license = await this.licenseRepo.manager.transaction(async (m) => {
      const repo = m.getRepository(LicenseKey);

      await repo
        .createQueryBuilder()
        .update()
        .set({ status: LicenseStatus.REVOKED })
        .where('status IN (:...statuses)', { statuses: [LicenseStatus.ACTIVE, LicenseStatus.EXPIRED, LicenseStatus.PENDING] })
        .execute();

      // Check if this exact key already exists (re-activation of same key)
      const existing = await repo.findOne({ where: { key: cleanKey } });
      const fields = {
        status: LicenseStatus.ACTIVE,
        activated_at: now,
        expires_at: parsed.expiryDate,
        grace_ends_at: graceEndsAt,
        license_type: parsed.licenseType,
        grace_days: parsed.graceDays,
        server_id: parsed.serverId,
        issued_at: parsed.issuedAt,
      };
      if (existing) {
        // last_seen_at is kept: re-entering the key must not clear the clock-rollback memory
        Object.assign(existing, fields, { notes: 'Self-validated key (re-activated)' });
        return repo.save(existing);
      }
      return repo.save(
        repo.create({ ...fields, key: cleanKey, customer_name: parsed.customerCode, last_seen_at: now, notes: 'Self-validated key' }),
      );
    });

    this.logger.log(
      `[License] Activated for customer=${parsed.customerCode} expires=${parsed.expiryDate.toISOString().slice(0, 10)} grace=${parsed.graceDays}d bound=${!!parsed.serverId}`,
    );

    AuditLogService.record('LICENSE_ACTIVATED', 'system', `License activated for customer ${parsed.customerCode}, expires ${parsed.expiryDate.toISOString().slice(0, 10)}`);

    // Take effect immediately
    this.snapshot = null;

    return evaluateLicense(license, new Date(), getServerId()).response;
  }

  /** The newest stored license (cached for a minute), or null. */
  private async loadLicense(): Promise<LicenseKey | null> {
    const t = Date.now();
    if (this.snapshot && t - this.snapshot.at < SNAPSHOT_TTL_MS) return this.snapshot.license;
    const license = await this.licenseRepo
      .createQueryBuilder('l')
      .where('l.status IN (:...statuses)', { statuses: [LicenseStatus.ACTIVE, LicenseStatus.EXPIRED] })
      .orderBy('l.activated_at', 'DESC')
      .getOne();
    this.snapshot = { at: t, license };
    return license;
  }

  /** Evaluates the license now. Used by the status endpoint and, on every request, by the license guard. */
  async evaluate(): Promise<LicenseEvaluation> {
    const license = await this.loadLicense();
    const now = new Date();
    const result = evaluateLicense(license, now, getServerId());
    if (license) await this.recordUsage(license, result, now);
    return result;
  }

  /** Marks the row expired once the license passes its end date, and remembers the latest date seen (clock-rollback check). */
  private async recordUsage(license: LicenseKey, result: LicenseEvaluation, now: Date): Promise<void> {
    try {
      const s = result.response.status;
      if ((s === 'grace' || s === 'expired') && license.status !== LicenseStatus.EXPIRED && license.expires_at && now >= license.expires_at) {
        license.status = LicenseStatus.EXPIRED;
        await this.licenseRepo.update(license.id, { status: LicenseStatus.EXPIRED });
      }
      const seen = license.last_seen_at?.getTime() ?? 0;
      // only moves forward, and never while the clock is behind what was already seen
      if (now.getTime() > seen && now.getTime() - this.lastSeenWriteAt >= LAST_SEEN_WRITE_EVERY_MS && now.getTime() - seen >= LAST_SEEN_WRITE_EVERY_MS) {
        this.lastSeenWriteAt = now.getTime();
        license.last_seen_at = now;
        await this.licenseRepo.update(license.id, { last_seen_at: now });
      }
    } catch (e: any) {
      this.logger.warn(`[License] could not record license usage: ${e?.message}`);
    }
  }

  /** Get current license status (for the status endpoint). */
  async getStatus(): Promise<LicenseStatusResponse> {
    return (await this.evaluate()).response;
  }

  /** Admin: list all keys */
  async listAll(): Promise<LicenseKey[]> {
    return this.licenseRepo.find({ order: { created_at: 'DESC' } });
  }
}
