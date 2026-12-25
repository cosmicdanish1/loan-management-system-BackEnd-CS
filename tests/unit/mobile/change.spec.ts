import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { isPersonalDataRoute } from '../../../src/common/logging/redact';
import { STEP_UP_ACTIONS } from '../../../src/modules/mobile/access/app-code.service';
import { detailOf, effectAt, fieldsFor, GRACE_MS, sameDetail, STAFF_STATUSES, toStaffStatus, toStatus, toStored, versionOf, waitHours } from '../../../src/modules/mobile/changes/change.types';
import { AskChangeDto } from '../../../src/modules/mobile/changes/member-change.controller';

const made = (v: object) => plainToInstance(AskChangeDto, v);
const problems = (v: object) => validateSync(made(v)).map((e) => e.property);

describe('change my details (PRF-03)', () => {
  it('takes an Indian mobile number, an address and a nominee with a relation, and nothing else', () => {
    expect(problems({ what: 'phone', phone: '9000000321' })).toEqual([]);
    for (const phone of [undefined, '', '5000000321', '900000032', '90000003210', '+919000000321', 9000000321, ['9000000321']]) expect(problems({ what: 'phone', phone })).toEqual(['phone']);
    expect(problems({ what: 'address', address: 'Bhatapara' })).toEqual([]);
    for (const address of [undefined, ' \n ', 'abcd', 'x'.repeat(121), 5]) expect(problems({ what: 'address', address })).toEqual(['address']);
    expect(problems({ what: 'nominee', nominee: 'Asha Kumar', relation: 'Wife' })).toEqual([]);
    expect(problems({ what: 'nominee', nominee: 'x'.repeat(41), relation: 'x'.repeat(26) })).toEqual(['nominee', 'relation']); // the limits of member_master
    expect(problems({ what: 'nominee', nominee: 'Asha Kumar' })).toEqual(['relation']);
    expect(problems({ what: 'name', phone: '9000000321' })).toEqual(['what']);
    expect(problems({ what: 'address', address: 'Bhatapara', why: 'x'.repeat(121) })).toEqual(['why']);
    expect(made({ what: 'nominee', nominee: ' Asha \r\n Kumar\u0000 ', relation: 'WIFE' })).toMatchObject({ nominee: 'Asha Kumar', relation: 'Wife' });
    expect(made({ what: 'nominee', nominee: 'Asha', relation: 'Aunt' }).relation).toBe('Aunt');
  });

  it('turns the stored status into the steps; an approved change that waits is "called back" for the member', () => {
    for (const s of STAFF_STATUSES) expect(toStaffStatus(toStored[s])).toBe(s);
    expect(toStatus('APPROVED')).toBe('CALLED_BACK');
    expect(toStatus('DONE')).toBe('CHANGED');
  });

  it('reads the detail like the profile does, and compares phones by their digits', () => {
    expect(detailOf('address', { present_address: ' ', permanent_address: 'Bhilai' })).toEqual({ value: 'Bhilai', relation: null });
    expect(detailOf('nominee', { nominee_name: null, nominee_relation: '' })).toEqual({ value: null, relation: null });
    expect(sameDetail('phone', { value: '+91 90000-00321', relation: null }, { value: '9000000321', relation: null })).toBe(true);
    expect(sameDetail('nominee', { value: 'A', relation: 'Wife' }, { value: 'A', relation: 'Son' })).toBe(false);
    expect(versionOf({ value: 'a', relation: null })).not.toBe(versionOf({ value: null, relation: 'a' }));
  });

  it('changes only the fields of that detail; the address of the old nominee does not stay with a new one', () => {
    const old = { value: 'SITA', relation: 'Wife' };
    expect(fieldsFor('phone', { value: '1', relation: null }, { value: '9000000321', relation: null }, 'd')).toEqual({ phoneno: '9000000321' });
    expect(fieldsFor('address', old, { value: 'Bhilai', relation: null }, 'd')).toEqual({ present_address: 'Bhilai' });
    expect(fieldsFor('nominee', old, { value: 'Ravi', relation: 'Son' }, 'd')).toEqual({ nominee_name: 'Ravi', nominee_relation: 'Son', declare_date: 'd', nominee_address: null });
    expect(fieldsFor('nominee', old, { value: 'Sita', relation: 'Spouse' }, 'd')).not.toHaveProperty('nominee_address');
  });

  it('a time that passed while members could not reach the server gets one more hour', () => {
    const start = new Date('2026-12-28T04:30:00Z');
    const later = new Date('2026-12-28T09:00:00Z');
    expect(effectAt(later, start)).toEqual(later);
    expect(effectAt(new Date('2026-12-27T09:00:00Z'), start)).toEqual(new Date(start.getTime() + GRACE_MS));
  });

  it('waits 24 hours unless a real number is set', () => {
    for (const v of [undefined, '', 'x', 0, -5, null]) expect(waitHours(v)).toBe(24);
    expect(waitHours('48')).toBe(48);
  });

  it('is a sensitive action, and the access log keeps only the shape of the bodies', () => {
    expect(STEP_UP_ACTIONS).toContain('CHANGE_REQUEST');
    expect(isPersonalDataRoute('/api/v1/mobile/changes')).toBe(true);
    expect(isPersonalDataRoute('/api/v1/admin/mobile/changes/5/called-back')).toBe(true);
  });
});
