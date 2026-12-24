import { RequireMenuAction } from '../auth/guards/menu-right.guard';

/**
 * ES-1249: marks a page for people with the "Staff Mobile App" right. Administrators skip it, like every other right.
 * Goes on each METHOD of a /staff-app controller: the guard does not read it from the class (ES-907).
 * tests/unit/staff-app/staff-right.spec.ts fails for a page that has neither this nor @Public.
 */
export const StaffPage = () => RequireMenuAction('STAFF_MOBILE_APP');

/** ES-1253: the same for the pages behind the desktop window "Staff Phones" (/staff-phones). */
export const StaffPhonesWindow = () => RequireMenuAction('STAFF_PHONES');
