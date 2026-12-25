import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';

const ALSO_KEY = 'staffAlsoRight';

/**
 * ES-1273..1278: a phone page that shows what a desktop window shows needs that window's right too, on top of
 * "Staff Mobile App" (StaffPage). Any one of the listed rights is enough, like on the desktop.
 */
@Injectable()
export class StaffAlsoRightGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: DataSource, private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const actions = this.reflector.get<string[] | undefined>(ALSO_KEY, context.getHandler());
    const user = context.switchToHttp().getRequest().user;
    const rows = user ? await this.db.query(`SELECT userlevelid FROM usermaster WHERE userid = $1`, [user.id]) : [];
    if (!actions?.length || !rows.length) throw new ForbiddenException('User not found');
    const allowed = await this.auth.getAllowedActions(user.id, Number(rows[0].userlevelid));
    if (allowed === null || actions.some((a) => allowed.includes(a))) return true;
    throw new ForbiddenException({ statusCode: 403, code: 'MENU_RIGHT_REQUIRED', message: 'Your user ID does not have the right to see this.' });
  }
}

export const AlsoRight = (...actions: string[]) => applyDecorators(SetMetadata(ALSO_KEY, actions), UseGuards(StaffAlsoRightGuard));
