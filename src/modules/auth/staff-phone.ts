import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

/** ES-1248: the approved phone a request came from. Set only by StaffPhoneService.checkRequest, from the phone's secret; empty on the desktop. */
export interface StaffPhone { id: number; userId: number; username: string; name: string }

/** ES-1250: on a phone the password is asked again after 7 days unused, and after 30 days in any case. Desktop sessions are not changed. */
export const PHONE_UNUSED_SECONDS = 7 * 86_400;
export const PHONE_LONGEST_SECONDS = 30 * 86_400;

/** ES-1268: how long after a renewal a phone may send the same token again, when the answer did not reach it. */
export const PHONE_RENEW_GRACE_SECONDS = 120;

export const staffPhoneOf = (req: any): StaffPhone | undefined => req?.staffPhone;

/**
 * A session belongs to where it was started: one phone, or the desktop. So a session of a blocked phone cannot be carried on
 * over the desktop port, and a desktop session does not work on a phone.
 */
export const isSamePlace = (sessionPhone: number | undefined, phone: StaffPhone | undefined): boolean => (sessionPhone ?? null) === (phone?.id ?? null);

/** A phone is approved for one person. Refused before the password is checked, so a phone cannot be used to try other people's passwords. */
@Injectable()
export class PhoneOwnerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const phone = staffPhoneOf(req);
    const same = (v: unknown) => String(v ?? '').trim().toLowerCase();
    if (phone && same(req.body?.username) !== same(phone.username)) {
      throw new UnauthorizedException({ statusCode: 401, code: 'PHONE_OTHER_USER', message: 'This phone is approved for a different user ID.' });
    }
    return true;
  }
}
