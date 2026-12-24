import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { MEMBER_JWT_STRATEGY, MEMBER_TOKEN_AUDIENCE, MEMBER_TOKEN_TYPE, MOBILE_DS } from '../mobile.constants';
import { resolveMemberSecret } from './member-secret';
import { MemberTokenPayload } from './member-token.service';

/** What the guard puts on `req.user` for a signed-in member. Only the token decides who the member is. */
export interface CurrentMemberInfo {
  kind: 'member';
  mbno: string;
  deviceId: number;
}

@Injectable()
export class MemberJwtStrategy extends PassportStrategy(Strategy, MEMBER_JWT_STRATEGY) {
  constructor(
    config: ConfigService,
    @InjectDataSource(MOBILE_DS) private readonly ds: DataSource,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: resolveMemberSecret(config),
    });
  }

  async validate(payload: Partial<MemberTokenPayload>): Promise<CurrentMemberInfo> {
    // A staff token has no typ/aud (and is signed with a different secret): refuse anything that is not a member token.
    if (payload?.typ !== MEMBER_TOKEN_TYPE || payload?.aud !== MEMBER_TOKEN_AUDIENCE || !payload.mbno || !payload.did) {
      throw new UnauthorizedException('Invalid member token');
    }

    // Live checks on every request: access must be ACTIVE and the phone must still be trusted (not revoked).
    // ES-917: a token made after sign-in carries its session family (fid); once that family is signed out (logout, lost
    // phone, reuse alarm) the access token stops working at once instead of living on for its 15 minutes.
    const rows: Array<{ status: string; revoked: boolean; session_ok?: boolean; phone_blocked?: boolean }> = await this.ds.query(
      `SELECT a.status, d.revoked,
              ($3::text IS NULL OR EXISTS (SELECT 1 FROM mobile_session s WHERE s.family_id = $3 AND s.revoked_at IS NULL)) AS session_ok,
              EXISTS (SELECT 1 FROM mobile_blocklist b WHERE b.kind = 'DEVICE' AND b.value = d.device_id_hash AND b.unblocked_at IS NULL) AS phone_blocked
         FROM mobile_account a
         JOIN mobile_device d ON d.mbno = a.mbno AND d.id = $2
        WHERE a.mbno = $1`,
      [payload.mbno, payload.did, payload.fid ? String(payload.fid) : null],
    );
    if (!rows.length || rows[0].status !== 'ACTIVE' || rows[0].revoked || rows[0].session_ok === false) {
      throw new UnauthorizedException('Mobile access is not active for this phone');
    }

    // ES-908: the phone is known from the token, so leaving the X-Device-Id header out does not get a blocked phone through
    if (rows[0].phone_blocked) {
      throw new ForbiddenException({ statusCode: 403, code: 'ACCESS_BLOCKED', message: 'Access from this phone or network is blocked. Please contact the society.' });
    }

    return { kind: 'member', mbno: String(payload.mbno), deviceId: Number(payload.did) };
  }
}
