import { BadRequestException } from '@nestjs/common';
import { requireReversalReason } from '../../../src/modules/transaction/transaction-v2.controller';

describe('ES-762 requireReversalReason', () => {
    it.each([undefined, null, '', '   ', 'abcd', 42, {}])('rejects %p', (v) => {
        expect(() => requireReversalReason(v)).toThrow(BadRequestException);
    });
    it('trims and accepts 5 to 500 characters', () => {
        expect(requireReversalReason('  wrong member  ')).toBe('wrong member');
        expect(requireReversalReason('x'.repeat(500))).toHaveLength(500);
    });
    it('rejects more than 500 characters', () => {
        expect(() => requireReversalReason('x'.repeat(501))).toThrow(/at most 500/);
    });
});
