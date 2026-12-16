import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth.service';
import { AuditLogService } from '../../../common/logging/audit.service';

export const REQUIRE_PASS_AUTHORITY_KEY = 'requirePassAuthority';

/**
 * Maker-checker control (ES-362): passing, reversing or rejecting a voucher needs BOTH
 *  - the user's "Transaction Auth" switch (usermaster.pass_transaction_flag = 'Y', Create / Modify Users), and
 *  - the 'Pass Transactions' menu right of the user's level (Configure UserLevel Default Rights).
 * Until now neither was checked by the API, so any signed-in user could approve their own vouchers.
 * The flag is read from the database on every call, so switching it off takes effect immediately
 * (not only at the next login).
 */
export const RequirePassAuthority = () => SetMetadata(REQUIRE_PASS_AUTHORITY_KEY, true);

export const REQUIRE_SEPARATE_APPROVER_KEY = 'requireSeparateApprover';
/** system_configs key: BLOCK (default) = the maker of a voucher cannot pass or reverse it; ALLOW = they can, and every such case is logged. */
export const PASS_SELF_APPROVAL_KEY = 'RULE_PASS_SELF_APPROVAL';
/**
 * ES-823: maker-checker. On top of RequirePassAuthority: the user who CREATED the voucher (transactions.username) may not
 * pass or reverse it themselves. Rejecting one's own pending voucher stays allowed (withdrawing a mistake). The rule can be
 * switched to ALLOW in Business Rules for a society with a single operator; each self-approval is then written to the audit log.
 */
export const RequireSeparateApprover = () => SetMetadata(REQUIRE_SEPARATE_APPROVER_KEY, true);

@Injectable()
export class PassAuthorityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly dataSource: DataSource,
    private readonly authService: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.reflector.get<boolean | undefined>(REQUIRE_PASS_AUTHORITY_KEY, context.getHandler())) return true;
    const user = context.switchToHttp().getRequest().user;
    if (!user) return true; // not signed in: the JWT guard has already decided

    const rows = await this.dataSource.query(
      `SELECT userlevelid, pass_transaction_flag FROM usermaster WHERE userid = $1`,
      [user.id],
    );
    if (!rows.length) throw new ForbiddenException('User not found');

    if (String(rows[0].pass_transaction_flag || '').toUpperCase() !== 'Y') {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'PASS_AUTHORITY_REQUIRED',
        message: 'Transaction Auth is switched off for your user, so you cannot pass, reverse or reject vouchers. Ask an administrator (Create / Modify Users).',
      });
    }

    const allowed = await this.authService.getAllowedActions(user.id, Number(rows[0].userlevelid));
    if (allowed !== null && !allowed.includes('PASS_TRANSACTIONS')) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MENU_RIGHT_REQUIRED',
        message: 'Your user level does not have the Pass Transactions right. Ask an administrator (Configure UserLevel Default Rights).',
      });
    }
    if (this.reflector.get<boolean | undefined>(REQUIRE_SEPARATE_APPROVER_KEY, context.getHandler())) {
      await this.assertNotOwnVoucher(context, user);
    }
    return true;
  }

  /** ES-823: refuses when the signed-in user created the voucher, unless the society has switched the rule to ALLOW. */
  private async assertNotOwnVoucher(context: ExecutionContext, user: any): Promise<void> {
    const req = context.switchToHttp().getRequest();
    const voucherNo = String(req?.params?.voucherNo ?? '').trim();
    const me = String(user?.username ?? '').trim().toLowerCase();
    if (!voucherNo || !me) return; // nothing to compare; the service reports a missing voucher itself

    const makers: Array<{ username: string | null }> = await this.dataSource.query(
      `SELECT DISTINCT username FROM transactions WHERE receipt_vchr_no = $1`, [voucherNo]);
    const isMaker = makers.some((r) => String(r.username ?? '').trim().toLowerCase() === me);
    if (!isMaker) return;

    let mode = 'BLOCK';
    try {
      const cfg = await this.dataSource.query(
        `SELECT value FROM system_configs WHERE key = $1 AND "isActive" IS NOT FALSE ORDER BY id DESC LIMIT 1`, [PASS_SELF_APPROVAL_KEY]);
      if (String(cfg?.[0]?.value ?? '').trim().toUpperCase() === 'ALLOW') mode = 'ALLOW';
    } catch { /* an unreadable setting means the safe default: BLOCK */ }

    const action = String(req?.route?.path ?? req?.path ?? '').includes('reverse') ? 'reverse' : 'pass';
    if (mode === 'ALLOW') {
      AuditLogService.record(action === 'reverse' ? 'VOUCHER_REVERSED' : 'VOUCHER_PASSED', String(user.username),
        `SELF-APPROVAL: ${user.username} ${action === 'reverse' ? 'reversed' : 'passed'} voucher ${voucherNo} that they created (allowed by ${PASS_SELF_APPROVAL_KEY}=ALLOW)`);
      return;
    }
    throw new ForbiddenException({
      statusCode: 403,
      code: 'SELF_APPROVAL_NOT_ALLOWED',
      message: `You created voucher ${voucherNo}, so you cannot ${action} it yourself. Another authorised user must ${action} it. (You can still reject your own pending voucher.)`,
    });
  }
}
