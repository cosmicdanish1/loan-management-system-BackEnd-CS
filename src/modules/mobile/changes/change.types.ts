import { ConflictException } from '@nestjs/common';
import * as crypto from 'crypto';

/** mobile_request.type of a change of details (questions and certificates have their own kinds). */
export const KIND_CHANGE = 'CHANGE';

export const CHANGE_WHATS = ['phone', 'address', 'nominee'] as const;
export type ChangeWhat = (typeof CHANGE_WHATS)[number];

export const ADDRESS_MAX = 120;
/** The limits of member_master, so nothing is accepted that the desktop save would refuse later. */
export const NOMINEE_MAX = 40;
export const RELATION_MAX = 25;
export const WHY_MAX = 120;
export const REFUSE_MAX = 300;

/** Steps for staff. WAITING = approved, takes effect at due_at. */
export type StaffChangeStatus = 'SENT' | 'CALLED_BACK' | 'WAITING' | 'CHANGED' | 'REFUSED' | 'STOPPED';
export const STAFF_STATUSES = ['SENT', 'CALLED_BACK', 'WAITING', 'CHANGED', 'REFUSED', 'STOPPED'] as const;
export const toStored: Record<StaffChangeStatus, string> = { SENT: 'NEW', CALLED_BACK: 'IN_REVIEW', WAITING: 'APPROVED', CHANGED: 'DONE', REFUSED: 'REJECTED', STOPPED: 'STOPPED' };
export const toStaffStatus = (stored: string): StaffChangeStatus => STAFF_STATUSES.find((s) => toStored[s] === stored) ?? 'SENT';
/** The member sees three steps; an approved change that waits is still at "called back", with the time it takes effect. */
export type ChangeStatus = Exclude<StaffChangeStatus, 'WAITING'>;
export const toStatus = (stored: string): ChangeStatus => {
  const s = toStaffStatus(stored);
  return s === 'WAITING' ? 'CALLED_BACK' : s;
};
export const OPEN_STORED = ['NEW', 'IN_REVIEW', 'APPROVED'];

/** One detail of the member. `relation` is only used for a nominee. */
export interface Detail { value: string | null; relation: string | null }

const text = (v: unknown): string | null => String(v ?? '').trim() || null;
export const digits10 = (v: unknown): string => String(v ?? '').replace(/\D/g, '').slice(-10);

/** What stands in Member Master now, the same way the profile in the app reads it. */
export function detailOf(what: ChangeWhat, m: Record<string, any>): Detail {
  if (what === 'phone') return { value: text(m.phoneno), relation: null };
  if (what === 'address') return { value: text(m.present_address) ?? text(m.permanent_address), relation: null };
  return { value: text(m.nominee_name), relation: text(m.nominee_relation) };
}

export const sameDetail = (what: ChangeWhat, a: Detail, b: Detail): boolean =>
  what === 'phone' ? digits10(a.value) === digits10(b.value) : (a.value ?? '') === (b.value ?? '') && (a.relation ?? '') === (b.relation ?? '');

/** Names what staff saw on the screen, so an approval never covers a value that changed in the meantime. */
export const versionOf = (d: Detail): string => crypto.createHash('sha256').update(JSON.stringify([d.value ?? '', d.relation ?? ''])).digest('hex');

/** Only the fields that change; the desktop save keeps the stored value of everything that is not sent. */
export function fieldsFor(what: ChangeWhat, old: Detail, next: Detail, declareDate: string): Record<string, unknown> {
  if (what === 'phone') return { phoneno: next.value };
  if (what === 'address') return { present_address: next.value };
  const otherPerson = (old.value ?? '').toUpperCase() !== (next.value ?? '').toUpperCase();
  // the stored address and declaration date belong to the nominee who stood there before
  return { nominee_name: next.value, nominee_relation: next.relation, declare_date: declareDate, ...(otherPerson ? { nominee_address: null } : {}) };
}

/** Waiting time in hours for a phone number or a nominee. Anything that is not a positive number is 24. */
export const waitHours = (v: unknown): number => (Number(v) > 0 ? Number(v) : 24);

/**
 * When a change really takes effect. A change whose time passed while members could not reach the server (it was off, or the feature was
 * switched off) waits a little longer, so the member still gets a chance to stop it.
 */
export const GRACE_MS = 60 * 60_000;
export const effectAt = (due: Date, reachableSince: Date): Date => (due >= reachableSince ? due : new Date(Math.max(due.getTime(), reachableSince.getTime() + GRACE_MS)));

/** Thrown inside the member save to undo it. HELD: staff must look again; AGAIN: try once more; ENDED: the request is not waiting any more. */
export class ChangeNotApplied extends ConflictException {
  constructor(readonly outcome: 'HELD' | 'AGAIN' | 'ENDED') {
    super(`Change of details not applied (${outcome})`);
  }
}

/** The list in Member Master. A relation the member typed gets the spelling of the list; another word stays as typed. */
const RELATIONS = ['Wife', 'Husband', 'Spouse', 'Son', 'Daughter', 'Father', 'Mother', 'Brother', 'Sister', 'Nephew'];
export const relationName = (v: string): string => RELATIONS.find((r) => r.toLowerCase() === v.toLowerCase()) ?? v;
