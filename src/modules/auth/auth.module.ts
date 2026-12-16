import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { TermsGuard } from '../onboarding/terms.guard';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import {
  UserMaster,
  UserLevelMaster,
  MenuMaster,
  UserRights,
  UserLevelDefaultRights,
  UserInfo,
  LoginTime,
} from './entities';
import { JwtStrategy, LocalStrategy } from './strategies';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { TwoFaService } from './twofa/twofa.service';
import { TwoFaController } from './twofa/twofa.controller';
import { AuthCodeGuard } from './twofa/require-auth-code';
import { AuthCodeOutcomeInterceptor } from './twofa/auth-code-outcome.interceptor';
import { MenuRightGuard } from './guards/menu-right.guard';
import { PassAuthorityGuard } from './guards/pass-authority.guard';

// The modern `users` table (the old `User` entity) has been retired —
// usermaster is now the single source of truth for user management. The
// `User` class itself still exists (see entities/user.entity.ts) purely as
// an in-memory shape for guards/strategies/UserRole+UserPermission enums; it
// is intentionally no longer registered with TypeORM here.
@Module({
  imports: [
    TypeOrmModule.forFeature([
      UserMaster,
      UserLevelMaster,
      MenuMaster,
      UserRights,
      UserLevelDefaultRights,
      UserInfo,
      LoginTime,
    ]),
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: configService.get<string>('JWT_EXPIRES_IN', '1h'),
        },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, TwoFaController],
  providers: [
    AuthService,
    TwoFaService,
    JwtStrategy,
    LocalStrategy,
    // C-2 fix: apply the JWT guard globally instead of opting in controller by
    // controller. Before this, only a handful of ~68 controllers used
    // @UseGuards(JwtAuthGuard), leaving a third of all endpoints reachable with
    // no Authorization header at all — some of them writing data. JwtAuthGuard
    // already reads the `@Public()` metadata, so routes that must stay open
    // (login, refresh, health, licence status/activate, client-log upload)
    // opt out explicitly instead of everything opting in.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // ES-924: Terms and Conditions acceptance enforced on the server (only when system_settings terms.enforce = 'true'); needs req.user, so right after JwtAuthGuard
    { provide: APP_GUARD, useClass: TermsGuard },
    // ES-362: right to pass / reverse / reject vouchers (Transaction Auth flag + Pass Transactions menu right).
    // Placed before the authenticator-code guard so a user without the right is refused before being asked for a code.
    { provide: APP_GUARD, useClass: PassAuthorityGuard },
    // ES-116: runs after JwtAuthGuard (so req.user is set); only acts on @RequireAuthCode() endpoints.
    { provide: APP_GUARD, useClass: AuthCodeGuard },
    // ES-1050: confirms (audit) or hands back the approver's code depending on whether the protected action succeeded
    { provide: APP_INTERCEPTOR, useClass: AuthCodeOutcomeInterceptor },
    // Role Governance on the server: only acts on @RequireMenuAction() endpoints.
    { provide: APP_GUARD, useClass: MenuRightGuard },
  ],
  exports: [AuthService, TwoFaService, TypeOrmModule],
})
export class AuthModule {}
