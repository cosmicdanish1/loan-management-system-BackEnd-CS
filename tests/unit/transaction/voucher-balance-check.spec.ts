import { BadRequestException, Logger } from '@nestjs/common';
import { assertVoucherBalanced } from '../../../src/modules/transaction/services-v2/voucher-balance-check';

const runner = (dr: number, cr: number, n: number) => ({
    query: jest.fn().mockResolvedValue([{ dr: String(dr), cr: String(cr), n: String(n) }]),
});

describe('assertVoucherBalanced (ES-850 systemic DR = CR check at Pass)', () => {
    const OLD = process.env.LEDGER_BALANCE_CHECK;
    afterEach(() => { if (OLD === undefined) delete process.env.LEDGER_BALANCE_CHECK; else process.env.LEDGER_BALANCE_CHECK = OLD; });

    it('passes a balanced voucher', async () => {
        await expect(assertVoucherBalanced(runner(4725, 4725, 2), 'VCH1')).resolves.toBeUndefined();
    });

    it('allows a one-paisa rounding difference', async () => {
        await expect(assertVoucherBalanced(runner(100.01, 100, 2), 'VCH1')).resolves.toBeUndefined();
    });

    it('refuses a one-sided voucher with a clear message and code', async () => {
        const p = assertVoucherBalanced(runner(0, 4725, 1), 'VCH451');
        await expect(p).rejects.toBeInstanceOf(BadRequestException);
        await expect(assertVoucherBalanced(runner(0, 4725, 1), 'VCH451')).rejects.toMatchObject({
            response: { code: 'LEDGER_UNBALANCED', message: expect.stringContaining('credit side') },
        });
    });

    it('leaves a voucher with no ledger rows alone', async () => {
        await expect(assertVoucherBalanced(runner(0, 0, 0), 'VCH2')).resolves.toBeUndefined();
    });

    it('WARN mode only logs, OFF mode does not even query', async () => {
        process.env.LEDGER_BALANCE_CHECK = 'WARN';
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        await expect(assertVoucherBalanced(runner(10, 0, 1), 'VCH3')).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
        process.env.LEDGER_BALANCE_CHECK = 'OFF';
        const r = runner(10, 0, 1);
        await assertVoucherBalanced(r, 'VCH3');
        expect(r.query).not.toHaveBeenCalled();
    });
});
