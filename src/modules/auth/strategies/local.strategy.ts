import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-local';
import { AuthService } from '../auth.service';
import { User } from '../entities/user.entity';
import { AuditLogService } from '../../../common/logging/audit.service';

@Injectable()
export class LocalStrategy extends PassportStrategy(Strategy) {
  constructor(private authService: AuthService) {
    super({
      usernameField: 'username', // Can be username or email
    });
  }

  async validate(username: string, password: string): Promise<User> {
    // ES-296: the password check happens here (before AuthService.login), so the lockout must too
    try {
      this.authService.assertNotLocked(username);
    } catch (err) {
      // A locked account is refused here, before AuthService.login runs: record it (ES-1088)
      AuditLogService.record('LOGIN_FAILED', String(username ?? ''), 'Sign-in refused: account temporarily locked after repeated failures');
      throw err;
    }
    const user = await this.authService.validateUser(username, password);

    if (!user) {
      this.authService.noteLoginFailure(username);
      // The guard rejects here, so AuthService.login (which also records this) is never reached: audit it here (ES-1088).
      AuditLogService.record('LOGIN_FAILED', String(username ?? ''), 'Sign-in refused: invalid credentials');
      throw new UnauthorizedException('Invalid credentials');
    }

    return user;
  }
}
