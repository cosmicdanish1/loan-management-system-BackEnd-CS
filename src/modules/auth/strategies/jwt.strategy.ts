import { Injectable, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ExtractJwt, Strategy } from 'passport-jwt';
import * as crypto from 'crypto';
import { User } from '../entities/user.entity';
import { UserMaster } from '../entities/user-master.entity';
import { isSamePlace, staffPhoneOf } from '../staff-phone';
import { mapUserMasterToUser } from '../utils';

export interface JwtPayload {
  sub: number;
  username: string;
  email: string;
  role: string;
  iat?: number;
  exp?: number;
  /** Session id shared by the access and refresh tokens of one login (and kept across refreshes). */
  sid?: string;
  /** ES-1248: the approved phone this session was started on; absent for the desktop. */
  phone?: number;
  /** ES-1250: phone sessions only, when the password was last typed (seconds) */
  since?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) implements OnModuleInit {
  constructor(
    @InjectRepository(UserMaster)
    private userMasterRepository: Repository<UserMaster>,
    private configService: ConfigService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET'),
      passReqToCallback: true,
    });
  }

  // Create the revoked-token denylist table once at boot so the per-request
  // check below never races an app that has never had a logout yet.
  async onModuleInit(): Promise<void> {
    await this.userMasterRepository.query(`
      CREATE TABLE IF NOT EXISTS revoked_tokens (
        token_hash  VARCHAR(64) PRIMARY KEY,
        user_id     INTEGER NOT NULL,
        revoked_at  TIMESTAMP DEFAULT NOW(),
        expires_at  TIMESTAMP NOT NULL
      )
    `);
  }

  async validate(req: any, payload: JwtPayload): Promise<User> {
    // ES-216: a MEMBER token (mobile app) must never be accepted as a staff token. Member tokens are signed with
    // another secret so they normally fail the signature check; this guards against both secrets ever being equal.
    if ((payload as any).typ === 'member' || (payload as any).aud === 'mobile') {
      throw new UnauthorizedException('Member tokens cannot be used on staff routes');
    }

    if (!isSamePlace(payload.phone, staffPhoneOf(req))) throw new UnauthorizedException('This session belongs to another device');

    const { sub: userId } = payload;

    // C-1 fix: reject tokens revoked by /auth/logout instead of letting them
    // ride out their natural expiry.
    const rawToken = ExtractJwt.fromAuthHeaderAsBearerToken()(req);
    if (rawToken) {
      const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
      // the token itself, or the whole session it belongs to (logout / refresh-token reuse revokes the session)
      const hashes = [hash];
      if (payload.sid) hashes.push(crypto.createHash('sha256').update(`sid:${payload.sid}`).digest('hex'));
      const revoked = await this.userMasterRepository.query(
        `SELECT 1 FROM revoked_tokens WHERE token_hash = ANY($1::text[]) AND expires_at > NOW()`,
        [hashes],
      );
      if (revoked.length > 0) {
        throw new UnauthorizedException('Token has been revoked');
      }
    }

    const userMaster = await this.userMasterRepository.findOne({
      where: { userid: userId },
      relations: ['userLevel'],
    });

    if (!userMaster) {
      throw new UnauthorizedException('User not found or inactive');
    }

    if (userMaster.enableDisable !== 'E') {
      throw new UnauthorizedException('User account is disabled');
    }

    // BUG FIX: an admin's "force logout" (LogOut User screen) used to only
    // flip loginStatus for display — this token would keep validating fine
    // until its natural expiry. Reject any token issued before the most
    // recent force-logout so it actually ends the session immediately.
    if (userMaster.forceLogoutAt && payload.iat) {
      const issuedAtMs = payload.iat * 1000;
      if (issuedAtMs < userMaster.forceLogoutAt.getTime()) {
        throw new UnauthorizedException('Session was terminated by an administrator');
      }
    }

    // BUG FIX: this used to duplicate mapUserMasterToUser's logic inline, and
    // had drifted — missing the MANAGE_SYSTEM_CONFIG/DAY_END_OPERATIONS/
    // PERFORM_BACKUP grants the other copy had. Since this function (not the
    // one in auth.service.ts) governs req.user on every authenticated
    // request, that meant every admin request potentially missed those
    // permissions, not just login. Now a single shared function.
    return mapUserMasterToUser(userMaster);
  }
}
