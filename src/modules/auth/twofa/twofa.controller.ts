import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength, Max, Min, IsArray } from 'class-validator';
import { Public, CurrentUser, Roles } from '../decorators';
import { RoleGuard } from '../guards';
import { User, UserRole } from '../entities/user.entity';
import { AuthService } from '../auth.service';
import { staffPhoneOf } from '../staff-phone';
import { TwoFaService } from './twofa.service';
import { TwoFaManageGuard, canManageTwoFactor, isAdminUser } from './manage.guard';
import type { TwoFaSettings, GuardConfig } from './twofa.service';
import { GUARD_ACTIONS } from './twofa.service';

class ChallengeDto {
  @IsString() @MaxLength(2000) challengeToken: string;
}
class VerifyDto extends ChallengeDto {
  @IsString() @MaxLength(40) code: string;
  @IsOptional() @IsBoolean() rememberDevice?: boolean;
}
class ForgotVerifyDto {
  @IsString() @MaxLength(100) username: string;
  @IsString() @MaxLength(40) code: string;
}
class ForgotResetDto {
  @IsString() @MaxLength(2000) resetToken: string;
  @IsString() @MaxLength(128) newPassword: string;
}
class ConfirmDto {
  @IsString() @MaxLength(40) code: string;
}
class LoginConfirmDto extends ChallengeDto {
  @IsString() @MaxLength(40) code: string;
}
class PasswordDto {
  @IsString() @MaxLength(200) password: string;
}
class DisableDto extends PasswordDto {
  @IsString() @MaxLength(40) code: string;
}
/** ES-777: the acting admin's own password and a current approver code, same as the Date settings unlock. */
class AdminConfirmDto {
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(40) code?: string;
}
class LoanConfirmDto {
  @IsString() @MaxLength(40) code: string;
}
class PrefsDto {
  @IsBoolean() alwaysAsk: boolean;
}
class GuardsDto {
  @IsObject() guards: Record<string, Partial<GuardConfig>>;
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(40) code?: string;
}
class RequireDto {
  @IsBoolean() required: boolean;
  /** also end the user's current session so they must set up 2FA when they sign in again */
  @IsOptional() @IsBoolean() signOutNow?: boolean;
}
class ApproversDto {
  @IsOptional() @IsArray() @IsInt({ each: true }) add?: number[];
  @IsOptional() @IsArray() @IsInt({ each: true }) remove?: number[];
}
class SettingsDto {
  @IsOptional() @IsIn(['off', 'optional', 'all']) policy?: TwoFaSettings['policy'];
  @IsOptional() @IsArray() @IsInt({ each: true }) requiredLevelIds?: number[];
  @IsOptional() @IsInt() @Min(0) @Max(365) graceDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(365) rememberDays?: number;
  @IsOptional() @IsInt() recoveryCount?: number;
  @IsOptional() @IsInt() maxAttempts?: number;
  @IsOptional() @IsInt() lockoutMinutes?: number;
  @IsOptional() @IsString() @MaxLength(40) issuer?: string;
  @IsOptional() @IsBoolean() approverCanApproveOwn?: boolean;
  @IsOptional() @IsBoolean() forgotAuthenticator?: boolean;
  @IsOptional() @IsBoolean() loginCode?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(365) monthlyCheckDays?: number;
}

// Tight limit on every unauthenticated step of the login flow. Per-account
// lockout (in the service) is the real brake; this just slows blind spraying.
const LOGIN_STEP_LIMIT = { default: { limit: 20, ttl: 60_000 } };

@ApiTags('Two-factor authentication')
@Controller('auth/2fa')
export class TwoFaController {
  constructor(
    private readonly twofa: TwoFaService,
    private readonly auth: AuthService,
  ) {}

  // ------------------------------------------------ second step of login

  @Public()
  @Throttle(LOGIN_STEP_LIMIT)
  @Post('login/verify')
  @HttpCode(HttpStatus.OK)
  async loginVerify(@Body() dto: VerifyDto, @Req() req: any) {
    const userId = this.twofa.readChallenge(dto.challengeToken, 'verify', staffPhoneOf(req)?.id);
    const kind = await this.twofa.verifyUserCode(userId, dto.code, true);
    const deviceToken = dto.rememberDevice && kind === 'totp' ? await this.twofa.trustDevice(userId) : null;
    const session = await this.auth.completeTwoFaLogin(userId, staffPhoneOf(req));
    return { ...session, deviceToken, usedRecoveryCode: kind === 'recovery' };
  }

  @Public()
  @Throttle(LOGIN_STEP_LIMIT)
  @Post('login/enroll/begin')
  @HttpCode(HttpStatus.OK)
  async loginEnrollBegin(@Body() dto: ChallengeDto, @Req() req: any) {
    const userId = this.twofa.readChallenge(dto.challengeToken, 'enrol', staffPhoneOf(req)?.id);
    return this.twofa.beginEnroll(userId, { skipPassword: true });
  }

  /** Confirms the first code, then finishes the login. The UI holds the session back until the recovery codes are acknowledged. */
  @Public()
  @Throttle(LOGIN_STEP_LIMIT)
  @Post('login/enroll/confirm')
  @HttpCode(HttpStatus.OK)
  async loginEnrollConfirm(@Body() dto: LoginConfirmDto, @Req() req: any) {
    const userId = this.twofa.readChallenge(dto.challengeToken, 'enrol', staffPhoneOf(req)?.id);
    const { recoveryCodes } = await this.twofa.confirmEnroll(userId, dto.code);
    const session = await this.auth.completeTwoFaLogin(userId, staffPhoneOf(req));
    return { ...session, recoveryCodes };
  }

  // ------------------------------------------- forgot password (ES-161)

  @Public()
  @Get('forgot/methods')
  forgotMethods() {
    return this.twofa.forgotMethods();
  }

  @Public()
  @Throttle(LOGIN_STEP_LIMIT)
  @Post('forgot/verify')
  @HttpCode(HttpStatus.OK)
  forgotVerify(@Body() dto: ForgotVerifyDto) {
    return this.twofa.forgotVerify(dto.username, dto.code);
  }

  @Public()
  @Throttle(LOGIN_STEP_LIMIT)
  @Post('forgot/reset')
  @HttpCode(HttpStatus.OK)
  async forgotReset(@Body() dto: ForgotResetDto) {
    await this.twofa.forgotReset(dto.resetToken, dto.newPassword);
    return { message: 'Password changed. You can sign in with your new password.' };
  }

  // ---------------------------------------------------- signed-in user

  @Get('status')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  status(@CurrentUser() user: User) {
    return this.twofa.status(user.id);
  }

  @Post('enroll/begin')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  enrollBegin(@CurrentUser() user: User, @Body() dto: PasswordDto) {
    return this.twofa.beginEnroll(user.id, { password: dto.password });
  }

  @Post('enroll/confirm')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  enrollConfirm(@CurrentUser() user: User, @Body() dto: ConfirmDto) {
    return this.twofa.confirmEnroll(user.id, dto.code);
  }

  /** ES-205: "Always ask me for the code" switch. */
  @Put('prefs')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  async setPrefs(@CurrentUser() user: User, @Body() dto: PrefsDto) {
    await this.twofa.setAlwaysAsk(user.id, dto.alwaysAsk);
    return { alwaysAsk: dto.alwaysAsk };
  }

  /** ES-205: "Forget my remembered computers". */
  @Post('devices/forget')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  async forgetDevices(@CurrentUser() user: User) {
    return { forgotten: await this.twofa.forgetDevices(user.id) };
  }

  // ---- ES-179: loan-approval authenticator (approvers only; separate from the login authenticator)
  @Post('loan/enroll/begin')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  loanEnrollBegin(@CurrentUser() user: User, @Body() dto: PasswordDto) {
    return this.twofa.beginLoanEnroll(user.id, dto.password);
  }

  @Post('loan/enroll/confirm')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  loanEnrollConfirm(@CurrentUser() user: User, @Body() dto: LoanConfirmDto) {
    return this.twofa.confirmLoanEnroll(user.id, dto.code);
  }

  @Post('loan/disable')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  async loanDisable(@CurrentUser() user: User, @Body() dto: DisableDto) {
    await this.twofa.disableLoan(user.id, dto.password, dto.code);
    return { message: 'Loan-approval authenticator turned off' };
  }

  @Post('admin/reset-loan/:userid')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'), TwoFaManageGuard)
  @ApiBearerAuth()
  async adminResetLoan(@CurrentUser() user: User, @Param('userid', ParseIntPipe) userid: number, @Body() dto: AdminConfirmDto) {
    await this.twofa.assertCanManageTarget(isAdminUser(user), userid);
    await this.twofa.confirmAdminOperation({ id: user.id }, dto?.password ?? '', dto?.code ?? '');
    await this.twofa.adminResetLoan(userid, user.username);
    return { message: 'Loan-approval authenticator reset. The approver must set it up again.' };
  }

  @Post('disable')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  async disable(@CurrentUser() user: User, @Body() dto: DisableDto) {
    await this.twofa.disable(user.id, dto.password, dto.code);
    return { message: 'Two-factor authentication turned off' };
  }

  @Post('recovery/regenerate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  async regenerate(@CurrentUser() user: User, @Body() dto: ConfirmDto) {
    return { recoveryCodes: await this.twofa.regenerateRecovery(user.id, dto.code) };
  }

  // ------------------------------------------------------- admin only

  @Get('settings')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  async getSettings() {
    return { settings: await this.twofa.getSettings(), levels: await this.twofa.levels() };
  }

  @Put('settings')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  async saveSettings(@CurrentUser() user: User, @Body() dto: SettingsDto) {
    return { settings: await this.twofa.saveSettings(dto, user.username) };
  }

  /** Per-window approver-code switches (ES-116) and the approver roster (ES-124). */
  @Get('guards')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  async getGuards() {
    return {
      actions: Object.entries(GUARD_ACTIONS).map(([key, v]) => ({ key, ...v })),
      guards: await this.twofa.getGuards(),
      approvers: await this.twofa.listApprovers(),
    };
  }

  /** Switching a protection OFF needs password + an approver's code in the body; switching ON needs neither. */
  @Put('guards')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  async saveGuards(@CurrentUser() user: User, @Body() body: GuardsDto) {
    return {
      guards: await this.twofa.saveGuards(body?.guards || {}, { id: user.id, username: user.username }, { password: body?.password, code: body?.code }),
      approvers: await this.twofa.listApprovers(),
    };
  }

  /** Grant / remove the Approver (OTP) right (same right as in the Access Privilege Matrix). */
  @Put('approvers')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  async setApprovers(@CurrentUser() user: User, @Body() body: ApproversDto) {
    return { approvers: await this.twofa.setApprovers(body?.add || [], body?.remove || [], { id: user.id, username: user.username }) };
  }

  /** What the signed-in user may see in the Two-Factor & Approvals window (the backend enforces it too). */
  @Get('access')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth()
  access(@CurrentUser() user: User) {
    const perms: string[] = Array.isArray((user as any).permissions) ? (user as any).permissions : [];
    return { isAdmin: isAdminUser(user), canManageUsers: canManageTwoFactor(user), isApprover: perms.includes('approve_actions') };
  }

  /** Recent two-factor activity (administrators only). */
  @Get('audit')
  @UseGuards(AuthGuard('jwt'), RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  audit() {
    return this.twofa.listAudit(150);
  }

  @Get('admin/users')
  @UseGuards(AuthGuard('jwt'), TwoFaManageGuard)
  @ApiBearerAuth()
  adminUsers() {
    return this.twofa.adminList();
  }

  /** Mark a user as "must use 2FA" (or clear it). They scan their own QR at their next sign-in. */
  @Put('users/:userid/require')
  @UseGuards(AuthGuard('jwt'), TwoFaManageGuard)
  @ApiBearerAuth()
  async setRequired(@CurrentUser() user: User, @Param('userid', ParseIntPipe) userid: number, @Body() body: RequireDto) {
    await this.twofa.assertCanManageTarget(isAdminUser(user), userid);
    await this.twofa.setRequired(userid, body.required, { id: user.id, username: user.username }, !!body.signOutNow);
    return { message: body.required ? (body.signOutNow ? 'This user was signed out and must set up 2FA when they sign in again' : 'This user must set up 2FA at their next sign-in') : 'This user is no longer required to use 2FA' };
  }

  @Post('admin/reset/:userid')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'), TwoFaManageGuard)
  @ApiBearerAuth()
  async adminReset(@CurrentUser() user: User, @Param('userid', ParseIntPipe) userid: number, @Body() dto: AdminConfirmDto) {
    await this.twofa.assertCanManageTarget(isAdminUser(user), userid);
    await this.twofa.confirmAdminOperation({ id: user.id }, dto?.password ?? '', dto?.code ?? '');
    await this.twofa.adminReset(userid, user.username);
    return { message: 'Two-factor authentication reset. The user must set it up again.' };
  }

  @Post('admin/unlock/:userid')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard('jwt'), TwoFaManageGuard)
  @ApiBearerAuth()
  async adminUnlock(@CurrentUser() user: User, @Param('userid', ParseIntPipe) userid: number, @Body() dto: AdminConfirmDto) {
    await this.twofa.assertCanManageTarget(isAdminUser(user), userid);
    await this.twofa.confirmAdminOperation({ id: user.id }, dto?.password ?? '', dto?.code ?? '');
    await this.twofa.clearLock(userid, user.username);
    return { message: 'Lockout cleared' };
  }
}
