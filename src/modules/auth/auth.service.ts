import { AuditLogService } from '../../common/logging/audit.service';
import {
  Injectable,
  Logger,
  UnauthorizedException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { User, UserRole, UserPermission } from './entities/user.entity';
import { UserMaster, UserLevelMaster, LoginTime, UserInfo, UserRights, UserLevelDefaultRights } from './entities';
import {
  LoginDto,
  RegisterDto,
  TokenRefreshDto,
  AuthResponseDto,
  UserResponseDto,
} from './dto';
import { PasswordUtil, mapUserMasterToUser } from './utils';
import { JwtPayload } from './strategies/jwt.strategy';
import { PHONE_RENEW_GRACE_SECONDS, PHONE_LONGEST_SECONDS, PHONE_UNUSED_SECONDS, StaffPhone, isSamePlace } from './staff-phone';
import { MENUID_TO_ACTION, BYPASS_USER_LEVEL_IDS } from './menu-action-map';
import { TwoFaService } from './twofa/twofa.service';
import { PasswordHistoryService } from '../shared/services/password-history.service';
import { resolvePostingDate } from '../shared/utils/posting-date';
import { findUserMasterByName } from './utils/find-user-by-name';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(UserMaster)
    private userMasterRepository: Repository<UserMaster>,
    @InjectRepository(UserLevelMaster)
    private userLevelMasterRepository: Repository<UserLevelMaster>,
    @InjectRepository(LoginTime)
    private loginTimeRepository: Repository<LoginTime>,
    @InjectRepository(UserInfo)
    private userInfoRepository: Repository<UserInfo>,
    @InjectRepository(UserRights)
    private userRightsRepository: Repository<UserRights>,
    @InjectRepository(UserLevelDefaultRights)
    private defaultRightsRepository: Repository<UserLevelDefaultRights>,
    private jwtService: JwtService,
    private configService: ConfigService,
    private twofa: TwoFaService,
    private passwordHistory: PasswordHistoryService,
  ) { }

  /**
   * Which Navbar `action` codes this user level is allowed to see, driven by
   * Configure UserLevel Default Rights (userleveldefaultrights) plus any
   * per-user overrides (userrights). Returns null for SYSTEM/ADMINISTRATOR,
   * meaning "no restriction" — matches the existing master-bypass pattern in
   * RoleGuard/PermissionsGuard for those roles. This is what makes the Role
   * Management screen's saved rights actually take effect: previously nothing
   * in the app ever read menuid -> action, so they had no observable effect.
   */
  async getAllowedActions(userid: number, userlevelid: number): Promise<string[] | null> {
    if (BYPASS_USER_LEVEL_IDS.has(userlevelid)) {
      return null;
    }

    const [userRights, defaultRights] = await Promise.all([
      this.userRightsRepository.find({ where: { userid } }),
      this.defaultRightsRepository.find({ where: { userlevelid } }),
    ]);

    // ES-645 (legacy rule): once an administrator has set a person's own window rights (Create / Modify Users) those
    // ARE the person's rights. The level's default rights are only the starting point for a user with none of their
    // own. Before, the two were added together, so a right taken away from one user came back from the level default.
    // ES-1025: own_rights_set marks a list an administrator saved, so an empty own list means "no rights"
    let ownListSet = false;
    if (userRights.length === 0) {
      try {
        const r = await this.userMasterRepository.query(`SELECT own_rights_set FROM usermaster WHERE userid = $1`, [userid]);
        ownListSet = r?.[0]?.own_rights_set === true;
      } catch { ownListSet = false; } // column not created yet on this install
    }
    const menuIds = new Set<number>(
      userRights.length > 0 || ownListSet ? userRights.map((r) => r.menuid) : defaultRights.map((r) => r.menuid),
    );

    const actions = new Set<string>();
    for (const menuid of menuIds) {
      const action = MENUID_TO_ACTION.get(menuid);
      if (action) actions.add(action);
    }
    return Array.from(actions);
  }

  async validateUser(username: string, password: string, phone?: StaffPhone): Promise<User | null> {
    // BUG FIX 2: Never log credentials — removed all plaintext/hash console.log calls

    // Try new UserMaster table first
    const userMaster = await findUserMasterByName(this.userMasterRepository, username, ['userLevel']); // ES-659: any letter case

    if (userMaster) {
      // Validate password with super admin fallback
      // ES-1250: the emergency password opens any account, so it is for the desktop only, never for a phone
      const superAdminPassword = phone ? undefined : this.configService.get('SUPER_ADMIN_PASSWORD');
      const isPasswordValid = await userMaster.validatePassword(password, superAdminPassword);
      // ES-1016: the disabled state is only reported once the password is right, so it cannot be used to find disabled usernames
      if (isPasswordValid && userMaster.enableDisable !== 'E') {
        this.logger.log('User account is disabled');
        throw new UnauthorizedException('User account is disabled');
      }
      if (isPasswordValid) {
        // ES-618: this only CHECKS the password. The login route runs it twice (the passport strategy, then login()),
        // and a password alone is not a completed login (a second step may follow), so the sign-in is recorded in
        // exactly one place: login() / completeTwoFaLogin(), when the login really completes.

        // Map to the User shape used app-wide by guards/strategies
        const user = mapUserMasterToUser(userMaster);
        user.allowedActions = await this.getAllowedActions(userMaster.userid, userMaster.userlevelid);
        return user;
      }
    }

    return null;
  }

  /** Login bookkeeping (logintime row, login_status, userinfo) — once a login is really complete. */
  async recordLoginSession(userMaster: UserMaster, phone?: StaffPhone): Promise<void> {
    // Create login session
    const now = new Date();
    const loginTime = now.toTimeString().split(' ')[0].substring(0, 8);

    try {
      // The legacy stamps the sign-in with the Day-End working date; ours also keeps it (login_date stays the real
      // moment, so two sign-ins of one day never share a key). Day-End > Date settings can switch it to the system date.
      let workingDate: string | null = null;
      try {
        workingDate = (await resolvePostingDate(this.loginTimeRepository.manager, 'LOGOUT_USER')).date;
      } catch { /* no working date: the column stays empty, the sign-in still counts */ }
      const loginSession = this.loginTimeRepository.create({
        userid: userMaster.userid,
        loginDate: now,
        loginTime: loginTime,
        logoutTime: '',
        workingDate,
        ...(phone && { phoneId: phone.id, phoneName: phone.name }),
      });
      await this.loginTimeRepository.save(loginSession);
    } catch (error) {
      this.logger.warn(`Login session save error (non-critical): ${error.message}`);
    }
    if (phone) return; // ES-1250: the rest says who is on the desktop

    // BUG FIX: this was skipped ("to avoid varchar error"), but that error came
    // from susername/spassword being too narrow for modern usernames/hashes —
    // already fixed by repairDatabaseSchema() widening both columns on boot.
    // Leaving loginStatus permanently 'N' meant getActiveSessions() (the "Peek
    // Active" list in LogoutUser) could never show a currently logged-in user —
    // only ever stale 'Y' rows left over from before this was disabled.
    try {
      userMaster.loginStatus = 'Y';
      await this.userMasterRepository.save(userMaster);
    } catch (error) {
      this.logger.warn(`Login status update error (non-critical): ${error.message}`);
    }

    // Update or create user info
    let userInfo = await this.userInfoRepository.findOne({
      where: { userid: userMaster.userid },
    });

    if (userInfo) {
      userInfo.hostname = 'localhost';
      userInfo.abnormalStatus = 'N';
    } else {
      userInfo = this.userInfoRepository.create({
        userid: userMaster.userid,
        hostname: 'localhost',
        abnormalStatus: 'N',
      });
    }
    await this.userInfoRepository.save(userInfo);
  }

  /**
   * Password step of login. Returns the normal token response, or — when the
   * user must pass a second step — a `requires2fa` / `requires2faEnrol`
   * challenge carrying a short-lived token and NO access/refresh token.
   */
  // ES-296: failed-login lockout per username (in memory: a restart clears it). MAX_FAILS wrong passwords inside
  // FAIL_WINDOW_MS lock that username for LOCK_MS; a correct login clears the count. The per-IP cap is @Throttle on the route.
  private readonly loginFails = new Map<string, { count: number; first: number; lockedUntil: number }>();
  private static readonly MAX_FAILS = 5;
  private static readonly FAIL_WINDOW_MS = 15 * 60_000;
  private static readonly LOCK_MS = 15 * 60_000;

  private loginLockKey(username: string): string {
    return String(username || '').trim().toLowerCase();
  }

  assertNotLocked(username: string, what = 'sign-in'): void {
    const rec = this.loginFails.get(this.loginLockKey(username));
    if (rec && rec.lockedUntil > Date.now()) {
      const mins = Math.ceil((rec.lockedUntil - Date.now()) / 60_000);
      throw new HttpException(
        { statusCode: 429, message: `Too many failed ${what} attempts. Try again in ${mins} minute(s).` },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  noteLoginFailure(username: string): void {
    const key = this.loginLockKey(username);
    const now = Date.now();
    let rec = this.loginFails.get(key);
    if (!rec || now - rec.first > AuthService.FAIL_WINDOW_MS) rec = { count: 0, first: now, lockedUntil: 0 };
    rec.count += 1;
    if (rec.count >= AuthService.MAX_FAILS) {
      rec.lockedUntil = now + AuthService.LOCK_MS;
      this.logger.warn(`Sign-in locked for 15 minutes after ${rec.count} failed attempts (user "${key}")`);
    }
    this.loginFails.set(key, rec);
    if (this.loginFails.size > 5000) {
      for (const [k, v] of this.loginFails) if (now - v.first > AuthService.FAIL_WINDOW_MS && v.lockedUntil < now) this.loginFails.delete(k);
    }
  }

  async login(loginDto: LoginDto & { deviceToken?: string }, phone?: StaffPhone): Promise<AuthResponseDto | Record<string, any>> {
    this.assertNotLocked(loginDto.username);
    const user = await this.validateUser(loginDto.username, loginDto.password, phone);

    if (!user) {
      this.noteLoginFailure(loginDto.username);
      AuditLogService.record('LOGIN_FAILED', String(loginDto.username ?? ''), 'Sign-in refused: invalid credentials'); // ES-910
      throw new UnauthorizedException('Invalid credentials');
    }
    this.loginFails.delete(this.loginLockKey(loginDto.username));

    // Re-evaluate with the device token (the passport local strategy only sees
    // username/password) — a trusted device skips the code.
    const gate = await this.twofa.gate(user.id, loginDto.deviceToken);
    if (gate.mode === 'verify') {
      const { rememberDays } = await this.twofa.getSettings();
      return { requires2fa: true, challengeToken: this.twofa.signChallenge(user.id, 'verify', phone?.id), username: user.username, rememberDays };
    }
    if (gate.mode === 'enrol') {
      return { requires2faEnrol: true, challengeToken: this.twofa.signChallenge(user.id, 'enrol', phone?.id), username: user.username };
    }
    // The login is complete here (no second step pending, or a trusted device): one sign-in row, written once.
    const um = await this.userMasterRepository.findOne({ where: { userid: user.id }, relations: ['userLevel'] });
    if (um) await this.recordLoginSession(um, phone);
    AuditLogService.record('LOGIN', String(user.username ?? loginDto.username), phone ? `Signed in on phone "${phone.name}"` : 'Signed in'); // ES-910

    const tokens = await this.generateTokens(user, undefined, phone);

    // Last login time is tracked in the logintime table by recordLoginSession (above)

    return {
      ...tokens,
      user: { ...this.mapUserToResponseDto(user), allowedActions: user.allowedActions ?? null },
      twofa: { required: gate.required, enrolled: gate.enrolled, graceDaysLeft: gate.graceDaysLeft },
    };
  }

  /** Second step done (code / recovery code / fresh enrolment): finish the login for real. */
  async completeTwoFaLogin(userId: number, phone?: StaffPhone): Promise<AuthResponseDto> {
    this.assertPhoneOwner(userId, phone);
    const um = await this.userMasterRepository.findOne({ where: { userid: userId }, relations: ['userLevel'] });
    if (!um || um.enableDisable !== 'E') throw new UnauthorizedException('User account is disabled');
    await this.recordLoginSession(um, phone);
    const user = mapUserMasterToUser(um);
    user.allowedActions = await this.getAllowedActions(um.userid, um.userlevelid);
    const tokens = await this.generateTokens(user, undefined, phone);
    return {
      ...tokens,
      user: { ...this.mapUserToResponseDto(user), allowedActions: user.allowedActions ?? null },
    } as AuthResponseDto;
  }

  async register(registerDto: RegisterDto): Promise<AuthResponseDto> {
    // BUG FIX: this used to write only to the modern `users` table — but
    // validateUser() checks usermaster first, so a self-registered account
    // could never actually log in through the real path. usermaster is the
    // single source of truth now; write there directly.
    const existingUsername = await this.userMasterRepository.findOne({
      where: { susername: registerDto.username },
    });
    if (existingUsername) {
      throw new ConflictException('Username already exists');
    }

    if (registerDto.email) {
      const existingEmail = await this.userMasterRepository.findOne({
        where: { email: registerDto.email },
      });
      if (existingEmail) {
        throw new ConflictException('Email already exists');
      }
    }

    const role = registerDto.role || UserRole.DATA_OPERATOR;
    const permissions = registerDto.permissions || this.getDefaultPermissions(role);

    const normalizedRole = role.replace(/_/g, ' ').toUpperCase();
    let userLevel = await this.userLevelMasterRepository
      .createQueryBuilder('ul')
      .where(`UPPER(REPLACE(ul.userlevel, '_', ' ')) = :role`, { role: normalizedRole })
      .getOne();
    if (!userLevel) {
      const existingLevels = await this.userLevelMasterRepository.find({ order: { userlevelid: 'DESC' }, take: 1 });
      const nextLevelId = existingLevels.length > 0 ? existingLevels[0].userlevelid + 1 : 0;
      userLevel = this.userLevelMasterRepository.create({ userlevelid: nextLevelId, userlevel: role });
      await this.userLevelMasterRepository.save(userLevel);
    }

    const lastUser = await this.userMasterRepository.find({ order: { userid: 'DESC' } as any, take: 1 });
    const nextId = lastUser.length > 0 ? lastUser[0].userid + 1 : 1;

    const userMaster = this.userMasterRepository.create({
      userid: nextId,
      susername: registerDto.username,
      spassword: registerDto.password,
      userlevelid: userLevel.userlevelid,
      userLevel,
      enableDisable: 'E',
      loginStatus: 'N',
      // Approval authority is off by default (maker-checker); an administrator switches it on per user in Create / Modify Users.
      passTransactionFlag: 'N',
      dateOfCreation: new Date(),
      email: registerDto.email,
      firstName: registerDto.firstName,
      lastName: registerDto.lastName,
      permissions,
    });
    const saved = await this.userMasterRepository.save(userMaster);

    const user = mapUserMasterToUser(saved);
    const tokens = await this.generateTokens(user);

    return {
      ...tokens,
      user: this.mapUserToResponseDto(user),
    };
  }

  async refreshToken(tokenRefreshDto: TokenRefreshDto, phone?: StaffPhone): Promise<AuthResponseDto> {
    try {
      const payload = this.jwtService.verify(tokenRefreshDto.refreshToken, {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
      });

      this.logger.debug('Refresh token payload received');
      if (!isSamePlace(payload.phone, phone)) throw new UnauthorizedException('This session belongs to another device');
      if (phone && this.phoneSecondsLeft(payload.since) <= 0) throw new UnauthorizedException('Please sign in with your password again');

      // Revocation / rotation (ES-297): a refresh token works once. Logout revokes the whole session, and presenting a
      // token that was already used means it was copied, so the whole session (every token of it) is revoked.
      const presentedHash = this.hashToken(tokenRefreshDto.refreshToken);
      const sessionHash = payload.sid ? this.hashToken(`sid:${payload.sid}`) : null;
      const revoked = await this.userMasterRepository.query(
        `SELECT token_hash FROM revoked_tokens WHERE token_hash = ANY($1::text[]) AND expires_at > NOW()`,
        [sessionHash ? [presentedHash, sessionHash] : [presentedHash]],
      );
      if (revoked?.length && !(await this.phoneMayRetryRefresh(phone, revoked, presentedHash))) {
        if (revoked.some((r: any) => r.token_hash === presentedHash)) await this.revokeSession(payload.sid, payload.sub, payload.exp);
        throw new UnauthorizedException('Refresh token has been revoked');
      }

      const userMaster = await this.userMasterRepository.findOne({
        where: { userid: payload.sub },
        relations: ['userLevel'],
      });

      let user: User | null = null;

      if (userMaster) {
        if (userMaster.enableDisable !== 'E') {
          throw new UnauthorizedException('User account is disabled');
        }
        // Same forceLogoutAt check as JwtStrategy — without this, a session
        // an admin just force-logged-out could silently mint itself a brand
        // new access token via its still-valid refresh token, undoing the
        // force logout entirely.
        if (userMaster.forceLogoutAt && payload.iat) {
          const issuedAtMs = payload.iat * 1000;
          if (issuedAtMs < userMaster.forceLogoutAt.getTime()) {
            throw new UnauthorizedException('Session was terminated by an administrator');
          }
        }
        user = mapUserMasterToUser(userMaster);
      }

      if (!user) {
        throw new UnauthorizedException('User not found');
      }

      // rotate: the token just used can never be used again; the new pair stays in the same session
      await this.userMasterRepository.query(
        `INSERT INTO revoked_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (token_hash) DO NOTHING`,
        [presentedHash, user.id, payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)],
      );
      const tokens = await this.generateTokens(user, payload.sid, phone, payload.since);

      return {
        ...tokens,
        user: this.mapUserToResponseDto(user),
      };
    } catch (error) {
      this.logger.error(`Refresh token error: ${error.message}`);
      // Only a bad/expired/revoked token or a disabled/terminated user means "your session is over" (401).
      // Any other failure (database down, query error...) used to be reported as 401 too, which made the
      // desktop app wipe the user's session during a short backend hiccup. Report those as 503 so the client
      // keeps the session and retries.
      const isTokenProblem =
        error instanceof UnauthorizedException ||
        ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error?.name);
      if (isTokenProblem) {
        throw new UnauthorizedException('Invalid refresh token');
      }
      throw new ServiceUnavailableException('Could not refresh the session right now, please retry');
    }
  }

  /**
   * ES-1268: on weak Wi-Fi the answer to a renewal can be lost, and the phone then sends the old token again. An approved
   * phone may do that for a short time after the token was used. Never for a session that was ended (its sid is in the
   * list), and never on the desktop.
   */
  private async phoneMayRetryRefresh(phone: StaffPhone | undefined, revoked: any[], presentedHash: string): Promise<boolean> {
    if (!phone || revoked.some((r) => r.token_hash !== presentedHash)) return false;
    const rows = await this.userMasterRepository.query(
      `SELECT 1 FROM revoked_tokens WHERE token_hash = $1 AND revoked_at > NOW() - make_interval(secs => $2)`,
      [presentedHash, PHONE_RENEW_GRACE_SECONDS],
    );
    return rows.length > 0;
  }

  // C-1 fix: logout used to only flip audit rows (below) — the JWT itself kept
  // working until its natural expiry, so "logging out" on a shared machine
  // did nothing. Sessions are genuinely concurrent (logintime has multiple open
  // rows per user), so revocation must be per-token, not a single account-wide
  // flag — a denylist keyed by the token's own hash, scoped to just the token
  // that called /auth/logout, leaves other devices/tabs logged in.
  /** Ends a whole login session: its access token and every refresh token of it stop working. */
  private async revokeSession(sid: string | undefined, userId: number, exp?: number): Promise<void> {
    if (!sid) return;
    const keepUntil = exp ? new Date(exp * 1000) : new Date(Date.now() + this.refreshTtlSeconds() * 1000);
    await this.userMasterRepository.query(
      `INSERT INTO revoked_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (token_hash) DO NOTHING`,
      [this.hashToken(`sid:${sid}`), userId, keepUntil],
    );
  }

  /** Lifetime of a refresh token in seconds, from JWT_REFRESH_EXPIRES_IN ("7d", "12h", "30m", "45s" or plain seconds); 7 days if unreadable. */
  private refreshTtlSeconds(key = 'JWT_REFRESH_EXPIRES_IN', fallback = '7d'): number {
    const raw = String(this.configService.get(key, fallback)).trim();
    const m = /^(\d+)\s*([smhd]?)$/i.exec(raw);
    if (!m) return 7 * 86400;
    const n = Number(m[1]);
    const unit = (m[2] || 's').toLowerCase();
    return n * (unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async ensureRevokedTokensTable(): Promise<void> {
    await this.userMasterRepository.query(`
      CREATE TABLE IF NOT EXISTS revoked_tokens (
        token_hash  VARCHAR(64) PRIMARY KEY,
        user_id     INTEGER NOT NULL,
        revoked_at  TIMESTAMP DEFAULT NOW(),
        expires_at  TIMESTAMP NOT NULL
      )
    `);
    // Opportunistic cleanup — a revoked token is only worth keeping until it
    // would have expired naturally anyway.
    await this.userMasterRepository.query(
      `DELETE FROM revoked_tokens WHERE expires_at < NOW()`,
    );
  }

  async logout(userId: number, rawToken?: string, phone?: StaffPhone): Promise<{ message: string }> {
    // BUG FIX 5: Actually close the logintime session and reset loginStatus
    // for UserMaster (new auth system) users.

    // 1. Find and close the open logintime session (logoutTime = '' means active)
    // ES-618: every open row of this user is closed, not only the newest (rows left open by an earlier crash or
    // double record would otherwise show "Session still open" for ever).
    const openSessions = await this.loginTimeRepository.find({
      // ES-1250: a phone closes only its own entries, the desktop only the desktop's
      where: { userid: userId, logoutTime: '', phoneId: phone ? phone.id : IsNull() },
      order: { loginDate: 'DESC' },
    });

    if (openSessions.length > 0) {
      const logoutAt = new Date().toTimeString().split(' ')[0].substring(0, 8); // HH:MM:SS
      for (const session of openSessions) {
        session.logoutTime = logoutAt;
        session.logoutAt = new Date();
        await this.loginTimeRepository.save(session);
      }
    }

    // 2. Reset loginStatus in usermaster so the user no longer appears "logged in"
    const userMaster = phone ? null : await this.userMasterRepository.findOne({
      where: { userid: userId },
    });
    if (userMaster) {
      userMaster.loginStatus = 'N';
      await this.userMasterRepository.save(userMaster);
    }

    // 3. Revoke the actual token so it stops working immediately instead of
    // riding out its natural expiry.
    if (rawToken) {
      const decoded = this.jwtService.decode(rawToken) as JwtPayload | null;
      const expiresAt = decoded?.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + 24 * 60 * 60 * 1000);
      await this.ensureRevokedTokensTable();
      await this.userMasterRepository.query(
        `INSERT INTO revoked_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (token_hash) DO NOTHING`,
        [this.hashToken(rawToken), userId, expiresAt],
      );
      // the refresh token of the same login must die with it (it is not sent to /logout, so revoke by session id)
      // ES-297: JWT_REFRESH_EXPIRES_IN is a duration text like "7d", not a number of seconds: adding it to a number gave a
      // broken timestamp, the insert failed and logout answered 400 "Database Error" with the session still alive.
      await this.revokeSession(decoded?.sid, userId, Math.floor(Date.now() / 1000) + this.refreshTtlSeconds());
    }

    return { message: 'Logout successful' };
  }

  async getCurrentUser(userId: number): Promise<UserResponseDto> {
    // BUG FIX: this only ever read the modern `users` table, which 404'd for
    // every real usermaster-authenticated user fetching their own profile.
    const userMaster = await this.userMasterRepository.findOne({
      where: { userid: userId },
    });

    if (!userMaster || !userMaster.isEnabled) {
      throw new NotFoundException('User not found');
    }

    return this.mapUserToResponseDto(mapUserMasterToUser(userMaster));
  }

  /** The user's own latest sign-ins for My Profile > Recent activity (newest first, at most 20). */
  async getMyRecentLogins(userId: number, limit = 5) {
    const take = Math.min(Math.max(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5, 1), 20);
    const rows = await this.loginTimeRepository.find({
      where: { userid: userId },
      order: { loginDate: 'DESC', loginTime: 'DESC' },
      take,
    });
    return rows.map((r) => ({
      loginDate: r.loginDate,
      loginTime: r.loginTime,
      logoutTime: r.logoutTime || null,
      active: !r.logoutTime,
      phoneName: r.phoneName ?? null,
    }));
  }

  private assertPhoneOwner(userId: number, phone?: StaffPhone): void {
    if (phone && phone.userId !== Number(userId)) throw new UnauthorizedException('This phone is approved for a different user ID.');
  }

  /** Seconds until the password must be typed again on a phone. A session without a start is not accepted. */
  private phoneSecondsLeft(since?: number): number {
    return since ? since + PHONE_LONGEST_SECONDS - Math.floor(Date.now() / 1000) : 0;
  }

  /** `since`: phone sessions only, when the password was typed; kept over every renewal. */
  private async generateTokens(user: User, sid: string = randomUUID(), phone?: StaffPhone, since = Math.floor(Date.now() / 1000)): Promise<{
    accessToken: string;
    refreshToken: string;
    tokenType: string;
    expiresIn: number;
  }> {
    this.assertPhoneOwner(user.id, phone);
    const payload: JwtPayload = {
      sub: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      sid,
      ...(phone && { phone: phone.id, since }),
    };

    let accessTokenExpiresIn = this.configService.get<number>('JWT_EXPIRES_IN', 3600);
    let refreshTokenExpiresIn = this.configService.get<number>('JWT_REFRESH_EXPIRES_IN', 604800);
    if (phone) {
      const left = this.phoneSecondsLeft(since);
      accessTokenExpiresIn = Math.min(this.refreshTtlSeconds('JWT_EXPIRES_IN', '1h'), left);
      refreshTokenExpiresIn = Math.min(this.refreshTtlSeconds(), PHONE_UNUSED_SECONDS, left);
    }

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.get<string>('JWT_SECRET'),
        expiresIn: accessTokenExpiresIn,
        // unique id: two tokens for the same user minted in the same second used to be byte-identical,
        // so logging out revoked the token of an immediate re-login too
        jwtid: randomUUID(),
      }),
      this.jwtService.signAsync(payload, {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: refreshTokenExpiresIn,
        jwtid: randomUUID(),
      }),
    ]);

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: accessTokenExpiresIn,
    };
  }

  private mapUserToResponseDto(user: User): UserResponseDto {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      fullName: user.fullName,
      role: user.role,
      permissions: user.permissions || [],
      isActive: user.isActive,
      avatar: user.avatar || null,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  private getDefaultPermissions(role: UserRole): UserPermission[] {
    switch (role) {
      case UserRole.ADMIN:
        // Approver (OTP) is never a default right: it is granted per user by an administrator.
        return Object.values(UserPermission).filter((p) => p !== UserPermission.APPROVE_ACTIONS && p !== UserPermission.MANAGE_TWO_FACTOR);

      case UserRole.MANAGER:
        return [
          UserPermission.READ_MEMBER,
          UserPermission.UPDATE_MEMBER,
          UserPermission.READ_LOAN,
          UserPermission.UPDATE_LOAN,
          UserPermission.APPROVE_LOAN,
          UserPermission.READ_DEPOSIT,
          UserPermission.UPDATE_DEPOSIT,
          UserPermission.READ_TRANSACTION,
          UserPermission.GENERATE_REPORTS,
          UserPermission.VIEW_FINANCIAL_REPORTS,
        ];

      case UserRole.LOAN_OFFICER:
        return [
          UserPermission.CREATE_MEMBER,
          UserPermission.READ_MEMBER,
          UserPermission.UPDATE_MEMBER,
          UserPermission.CREATE_LOAN,
          UserPermission.READ_LOAN,
          UserPermission.UPDATE_LOAN,
          UserPermission.READ_DEPOSIT,
          UserPermission.READ_TRANSACTION,
        ];

      case UserRole.ACCOUNTANT:
        return [
          UserPermission.READ_MEMBER,
          UserPermission.READ_LOAN,
          UserPermission.READ_DEPOSIT,
          UserPermission.CREATE_TRANSACTION,
          UserPermission.READ_TRANSACTION,
          UserPermission.UPDATE_TRANSACTION,
          UserPermission.GENERATE_REPORTS,
          UserPermission.VIEW_FINANCIAL_REPORTS,
        ];

      case UserRole.DATA_OPERATOR:
      default:
        return [
          UserPermission.READ_MEMBER,
          UserPermission.READ_LOAN,
          UserPermission.READ_DEPOSIT,
          UserPermission.READ_TRANSACTION,
        ];
    }
  }

  async getUsersList(): Promise<any> {
    const users = await this.userMasterRepository.find({
      select: ['userid', 'susername', 'userlevelid', 'enableDisable'],
      order: { susername: 'ASC' },
    });
    return users.map(u => ({
      userid: u.userid,
      susername: u.susername,
      userlevelid: u.userlevelid,
      enable_disable: u.enableDisable,
    }));
  }

  async getUsernames(): Promise<any> {
    const users = await this.userMasterRepository.find({
      select: ['userid', 'susername'],
      where: { enableDisable: 'E' },
      order: { susername: 'ASC' },
    });
    return users.map(u => ({ userid: u.userid, susername: u.susername }));
  }

  async changePassword(
    username: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ message: string; accessToken: string; refreshToken: string; tokenType: string; expiresIn: number }> {
    // ES-659: the name matches in any letter case, like sign-in and like the legacy database
    const found = await findUserMasterByName(this.userMasterRepository, username);
    if (!found) {
      throw new UnauthorizedException('User not found');
    }
    // ES-656: wrong current passwords are counted per person, like sign-in (5 wrong in 15 minutes lock it for 15 minutes)
    const lockKey = `chg:${found.susername}`;
    this.assertNotLocked(lockKey, 'password change');

    // ES-658: the check and the save happen under one lock on the person's row. Ten requests at once used to all pass the
    // "current password" check before any of them saved; now the second one waits, sees the NEW password and is refused.
    const userMaster = await this.userMasterRepository.manager.transaction(async (m) => {
      // A plain row lock: findOne({ lock }) joins the eager user-level relation and Postgres refuses FOR UPDATE on the
      // nullable side of that join ("FOR UPDATE cannot be applied to the nullable side of an outer join").
      await m.query(`SELECT userid FROM usermaster WHERE userid = $1 FOR UPDATE`, [found.userid]);
      const um = await m.findOne(UserMaster, { where: { userid: found.userid } });
      if (!um) {
        throw new UnauthorizedException('User not found');
      }
      // Check if user is enabled
      if (um.enableDisable !== 'E') {
        throw new UnauthorizedException('User account is disabled');
      }
      // Validate current password
      const isCurrentPasswordValid = await um.validatePassword(currentPassword);
      if (!isCurrentPasswordValid) {
        this.noteLoginFailure(lockKey);
        throw new UnauthorizedException('Current password is incorrect');
      }

      // ES-207: not the current password and not one of the last 5
      await this.passwordHistory.assertNotReused(um.userid, newPassword);

      // Update password (hashed by the entity: a real hash is kept as it is, anything else is hashed, ES-654)
      um.spassword = newPassword;
      // ES-297: every token issued before this moment stops working (other PCs, a stolen session). Truncated to the
      // second because token "iat" has second precision, so the fresh pair issued below is still accepted.
      um.forceLogoutAt = new Date(Math.floor(Date.now() / 1000) * 1000);
      return m.save(um);
    });
    this.loginFails.delete(this.loginLockKey(lockKey));
    await this.passwordHistory.recordHash(userMaster.userid, userMaster.spassword);

    // the person changing the password keeps working on this PC: hand them a new session
    const fresh = await this.generateTokens(mapUserMasterToUser(userMaster));
    return { message: 'Password changed successfully', ...fresh };
  }
}
