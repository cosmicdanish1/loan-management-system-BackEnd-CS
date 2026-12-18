import { Injectable, BadRequestException, HttpException, Logger } from '@nestjs/common';
import { parseSafeDate, parseBusinessDate, assertSaneClientDate } from '../../shared/utils/date-utils';
import { resolvePostingDate, postingDateAsDate } from '../../shared/utils/posting-date';
import { DataSource } from 'typeorm';
import { SequenceGeneratorService } from '../../shared/services';
import { SystemConfigService } from '../../admin/services/system-config.service';
import { LoanEligibilityService } from './loan-eligibility.service';
import { requireCaseNo, canonicalMemberNo } from './case-no.util';
import { AuditLogService } from '../../../common/logging/audit.service';
import { logCaught } from '../../../common/logging/log-caught';
import {
    ensureRetireOverrideColumns, getMemberStatus, suretyProblem, retiredBorrowerError,
    assertMayOverrideRetired, validateOverrideReason,
} from '../loan-member-status';

/**
 * Loan Application Service - Handles loan applications and case management.
 *
 * @version 2.0 - Part of backend restructuring
 * Extracted from member.service.ts for single responsibility
 */
@Injectable()
export class LoanApplicationService {
    private readonly logger = new Logger('LoanApplicationService');

    constructor(
        private readonly dataSource: DataSource,
        private readonly sequenceGenerator: SequenceGeneratorService,
        private readonly systemConfigService: SystemConfigService,
        private readonly loanEligibilityService: LoanEligibilityService,
    ) { }

    /**
     * Generate next sequential loan case number
     */
    async generateNextLoanCaseNo(): Promise<string> {
        return this.sequenceGenerator.generateNextLoanCaseNo();
    }

    /**
     * Get editable (pending / unsanctioned) loan cases for a member.
     * Only returns loan_pending rows that have not yet been paid/disbursed.
     * These are the only ones the Loan Application form can sensibly edit.
     */
    async getMemberLoanCases(memberNo: string) {
        try {
            const query = `
        SELECT DISTINCT ON (loancaseno)
          loancaseno,
          loantype,
          applied_amt::numeric  AS loan_amt,
          0::numeric            AS balance,
          purpose,
          flg_sanctioned,
          flg_paid
        FROM loan_pending
        WHERE mbno = $1
          AND flg_paid = 'N'
          AND COALESCE(application_kind, 'NEW') = 'NEW'
        ORDER BY loancaseno DESC
      `;

            const loanCases = await this.dataSource.query(query, [memberNo]);

            this.logger.log(`Found ${loanCases.length} editable pending cases for member ${memberNo}`);

            return loanCases.map((loan: any) => ({
                memberNo,
                loanCaseNo: loan.loancaseno,
                loanType: loan.loantype,
                loanAmount: loan.loan_amt,
                balance: loan.balance,
                purpose: loan.purpose,
                sanctioned: loan.flg_sanctioned === 'Y',
            }));
        } catch (error) {
            logCaught(this.logger, `Error getting member loan cases`, error);
            throw error; // ES-402: a failure must not look like "no cases"
        }
    }

    /**
     * Save loan application — INSERT new case or UPDATE existing one.
     * Runs inside a single DB transaction so sequence + loan_pending + suretymaster
     * are committed atomically or rolled back together.
     */
    async saveLoanApplication(loanData: any, actor?: { id?: number | string; username?: string; role?: string }) {
        // Only identifiers and the amount: the body also holds nominee names, addresses and FDR details (personal data).
        this.logger.log(`Saving loan application: member ${loanData?.mbno ?? loanData?.memberNo ?? '-'}, type ${loanData?.loanType ?? loanData?.loantype ?? '-'}, amount ${loanData?.loanAmount ?? loanData?.amount ?? '-'}, case ${loanData?.loanCaseNo ?? loanData?.caseNo ?? 'new'}`);

        // --- 1. Loan type normalisation (moved ahead of the eligibility
        // checks below — both need the normalised RLN/ALN/ELN code, not
        // whatever free-text label the form happened to send) ---
        const loanTypeMapping: Record<string, string> = {
            'EMERGENCY': 'ALN', 'EMERGENCY LOAN': 'ALN', 'Emergency': 'ALN', 'ALN': 'ALN',
            'REGULAR': 'RLN', 'REGULAR LOAN': 'RLN', 'Regular': 'RLN', 'RLN': 'RLN',
            'AGAINST': 'ELN', 'LOAN AGAINST RECOVERY': 'ELN', 'LOAN AGAINST RD': 'ELN', 'Against': 'ELN', 'ELN': 'ELN',
        };
        const lookupKey = (loanData.loanType || '').toString();
        const mappedLoanType = loanTypeMapping[lookupKey]
            || loanTypeMapping[lookupKey.toUpperCase()]
            || lookupKey.substring(0, 3).toUpperCase();

        // --- 2. Eligibility checks (outside transaction — read-only) ---
        // ES-317: the amount must be a real positive number; installments default to 60 only when none was sent
        const rawAmount = loanData.loanAmount ?? loanData.appliedAmount;
        // ES-1022: only a real number or a plain numeric text (at most 2 decimals) counts; true, [5] or 100.123456 used to pass Number()
        const plainAmount = typeof rawAmount === 'number'
            ? Number.isFinite(rawAmount) && Math.abs(Math.round(rawAmount * 100) - rawAmount * 100) < 1e-6
            : typeof rawAmount === 'string' && /^\d+(\.\d{1,2})?$/.test(rawAmount.trim());
        const amount = plainAmount ? Number(rawAmount) : NaN;
        if (!Number.isFinite(amount) || amount <= 0 || amount > 999_999_999.99) {
            throw new BadRequestException('Loan amount must be a number greater than 0, with at most 2 decimals.');
        }
        // ES-807: a paisa-sized amount (0.01) is not a loan; the smallest application is one rupee
        if (amount < 1) throw new BadRequestException('Loan amount must be at least ₹1.');
        const rawInst = loanData.noOfInstallments;
        const installments = rawInst === undefined || rawInst === null || rawInst === '' ? 60 : Number(rawInst);
        if (!Number.isInteger(installments) || installments <= 0 || installments > 600) {
            throw new BadRequestException('Number of installments must be a whole number greater than 0.');
        }
        // ES-405: a surety can not be the borrower, and the two sureties must be different members
        const surety1Text = canonicalMemberNo(loanData.surety1); // ES-801: 0900000003 is member 900000003
        const surety2Text = canonicalMemberNo(loanData.surety2); // ES-801: 0900000003 is member 900000003
        const borrowerText = canonicalMemberNo(loanData.memberNo);
        const isSurety = (t: string) => t !== '' && t !== '0';
        if ((isSurety(surety1Text) && surety1Text === borrowerText) || (isSurety(surety2Text) && surety2Text === borrowerText)) {
            throw new BadRequestException('A member cannot stand surety for his own loan.');
        }
        if (isSurety(surety1Text) && surety1Text === surety2Text) {
            throw new BadRequestException('The same member cannot be both sureties.');
        }
        // The application is dated by the client's Date setting for this window (Day End > Date settings): the Day-End
        // WORKING date by default (as in the legacy system), or the real date of the day. A date sent by the screen is
        // ignored. It is stored at midnight, like the legacy APP_DATE.
        for (const key of ['applDate', 'appDate', 'applicationDate']) assertSaneClientDate(loanData[key], 'Application date'); // ES-768
        const appDate = postingDateAsDate((await resolvePostingDate(this.dataSource, 'LOAN_APP')).date);
        // ES-317: the borrower, both sureties and the loan type must exist
        // ES-800: an inactive borrower is allowed (activated when the loan is paid out); a retired one needs an override
        const borrower = await getMemberStatus(this.dataSource, borrowerText);
        if (!borrower.exists) throw new BadRequestException(`Member ${borrowerText || '(none)'} was not found.`);
        await ensureRetireOverrideColumns(this.dataSource);
        let retireOverride: { reason: string; by: string } | null = null;
        const notices: string[] = [];
        if (borrower.retired) {
            const sentReason = String(loanData.retireOverrideReason ?? '').trim();
            const saved = loanData.loanCaseNo
                ? await this.dataSource.query(`SELECT retire_override_reason AS r, retire_override_by AS b FROM loan_pending WHERE loancaseno::text = $1 AND mbno::text = $2`, [String(loanData.loanCaseNo), borrowerText])
                : [];
            if (sentReason) {
                await assertMayOverrideRetired(this.dataSource, actor);
                retireOverride = { reason: validateOverrideReason(sentReason), by: String(actor?.username ?? 'system').slice(0, 100) };
                notices.push(`Member ${borrowerText} is retired; the loan is given on override by ${retireOverride.by}.`);
            } else if (saved[0]?.r) {
                retireOverride = { reason: String(saved[0].r), by: String(saved[0].b ?? '') };
            } else {
                throw retiredBorrowerError(borrowerText, borrower.name);
            }
        }
        if (borrower.exists && !borrower.active) {
            notices.push(`Member ${borrowerText} is inactive; the member will be made active when the loan is paid out.`);
        }
        for (const [label, text] of [['First surety', surety1Text], ['Second surety', surety2Text]] as const) {
            if (!isSurety(text)) continue;
            const suretyStatus = await getMemberStatus(this.dataSource, text);
            if (!suretyStatus.exists) throw new BadRequestException(`${label} ${text} is not a member.`);
            // ES-800: an inactive or a retired surety is always refused
            const suretyIssue = suretyProblem(text, suretyStatus);
            if (suretyIssue) throw new BadRequestException(`${label}: ${suretyIssue}`);
        }
        if (!['RLN', 'ALN', 'ELN'].includes(mappedLoanType)) {
            throw new BadRequestException(`Loan type '${String(loanData.loanType ?? '').slice(0, 20)}' is not valid. Use Regular, Emergency or Loan Against RD.`);
        }
        await this.validateLoanEligibility(loanData.memberNo, amount, installments, mappedLoanType);
        // RD/Share Value requirement — per loan type, configurable and
        // defaulting to on for RLN/ALN/ELN alike (see loan-eligibility.service.ts).
        // A shortfall doesn't block the application by default (it's withheld
        // at disbursement instead) — this only throws for a genuine breach of
        // the max-exposure limit, or an explicit BLOCK shortfall policy.
        if (loanData.loanCaseNo) loanData.loanCaseNo = requireCaseNo(loanData.loanCaseNo); // ES-810: "abc" is a 400, not a 500
        await this.loanEligibilityService.enforceEligibility(loanData.memberNo, amount, mappedLoanType, loanData.loanCaseNo ? String(loanData.loanCaseNo) : undefined);

        // --- 3. Sanitise fields ---
        // purpose is VARCHAR(50); form_number is VARCHAR(10)
        const purpose = (loanData.reason || loanData.purpose || '').slice(0, 50);
        const formNumber = (loanData.formNumber || '0').slice(0, 10);
        // g1/g2 must be numeric — use 0 instead of NULL (column default is 0, not nullable)
        const g1mbno = loanData.surety1 || 0;
        const g2mbno = loanData.surety2 || 0;

        // --- 4. Sequence generation (before transaction so gaps are predictable) ---
        let loanCaseNo = loanData.loanCaseNo;
        if (!loanCaseNo) {
            loanCaseNo = await this.sequenceGenerator.generateNextLoanCaseNo();
        }

        // --- 5. Transactional writes ---
        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // Decide INSERT vs UPDATE based on whether this case already exists in loan_pending
            // locked, so two saves of the same case can not interleave (ES-316)
            const existing = await queryRunner.query(
                `SELECT loancaseno, mbno, loantype, flg_sanctioned, flg_paid FROM loan_pending WHERE loancaseno::text = $1 FOR UPDATE`,
                [String(loanCaseNo)]
            );
            const isUpdate = existing.length > 0;
            // ES-808: a NEW application is refused while the member already has an open one (not yet paid out) of the
            // same loan type: a double click, a retry or two parallel requests must not make two cases. The member is
            // locked first so two parallel saves queue up and the second one sees the first. Editing an existing case
            // (case number sent) is not affected.
            if (!isUpdate) {
                await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`loan_application:${String(loanData.memberNo).trim()}`]);
                const open = await queryRunner.query(
                    `SELECT 1 AS open_case, loancaseno FROM loan_pending
                      WHERE mbno::text = $1 AND UPPER(loantype) = $2 AND flg_paid = 'N' AND COALESCE(application_kind, 'NEW') = 'NEW'
                      ORDER BY loancaseno DESC LIMIT 1`,
                    [String(loanData.memberNo).trim(), mappedLoanType],
                );
                if (open.length > 0) {
                    throw new BadRequestException(
                        `Member ${String(loanData.memberNo).trim()} already has an open ${mappedLoanType} application (case ${open[0].loancaseno}). ` +
                        `Edit that case, or sanction/pay it out first; a second application of the same loan type cannot be started.`,
                    );
                }
            }
            // ES-804: a case number sent by the client is only for editing an application that already exists. An unused number,
            // or one owned by a sanctioned loan, would create an application that can never be sanctioned.
            if (!isUpdate && loanData.loanCaseNo) {
                throw new BadRequestException(`Loan case ${loanCaseNo} is not an open application. Leave the case number empty to start a new application.`);
            }
            if (isUpdate) {
                // ES-316: a case number that belongs to another member must never be overwritten
                if (String(existing[0].mbno).trim() !== String(loanData.memberNo).trim()) {
                    throw new BadRequestException(`Loan case ${loanCaseNo} belongs to another member.`);
                }
                // and once sanctioned (or paid out) the application terms are fixed
                if (existing[0].flg_sanctioned === 'Y' || existing[0].flg_paid === 'Y') {
                    throw new BadRequestException(`Loan case ${loanCaseNo} is already sanctioned and can no longer be edited.`);
                }
                // ES-1122: editing must not get round the one-open-application-per-type rule (ES-808) by changing the loan type
                if (String(existing[0].loantype ?? '').trim().toUpperCase() !== mappedLoanType) {
                    await queryRunner.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`loan_application:${String(loanData.memberNo).trim()}`]);
                    const clash = await queryRunner.query(
                        `SELECT loancaseno FROM loan_pending
                          WHERE mbno::text = $1 AND UPPER(loantype) = $2 AND flg_paid = 'N' AND COALESCE(application_kind, 'NEW') = 'NEW' AND loancaseno::text <> $3
                          ORDER BY loancaseno DESC LIMIT 1`,
                        [String(loanData.memberNo).trim(), mappedLoanType, String(loanCaseNo)],
                    );
                    if (clash.length > 0) {
                        throw new BadRequestException(
                            `Member ${String(loanData.memberNo).trim()} already has an open ${mappedLoanType} application (case ${clash[0].loancaseno}). The loan type of case ${loanCaseNo} cannot be changed to it.`);
                    }
                }
            }

            let result: any[];
            if (isUpdate) {
                this.logger.log(`Updating existing loan_pending case: ${loanCaseNo}`);
                result = await queryRunner.query(`
                    UPDATE loan_pending SET
                        loantype    = $1,
                        applied_amt = $2,
                        app_date    = COALESCE(app_date, $3),
                        no_of_instal = $4,
                        purpose     = $5,
                        form_number = $6,
                        g1mbno      = $7,
                        g2mbno      = $8
                    WHERE loancaseno::text = $9
                    RETURNING *
                `, [mappedLoanType, amount, appDate, installments, purpose, formNumber,
                    g1mbno, g2mbno, String(loanCaseNo)]);
            } else {
                this.logger.log(`Inserting new loan_pending case: ${loanCaseNo}`);
                result = await queryRunner.query(`
                    INSERT INTO loan_pending (
                        mbno, loantype, loancaseno, applied_amt, sanctioned_amt, app_date,
                        no_of_instal, purpose, flg_sanctioned, flg_paid, form_number, g1mbno, g2mbno
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                    RETURNING *
                `, [loanData.memberNo, mappedLoanType, loanCaseNo, amount,
                    0, appDate, installments, purpose, 'N', 'N', formNumber, g1mbno, g2mbno]);
            }

            if (retireOverride) {
                await queryRunner.query(
                    `UPDATE loan_pending SET retire_override_reason = $1, retire_override_by = $2 WHERE loancaseno::text = $3`,
                    [retireOverride.reason, retireOverride.by, String(loanCaseNo)],
                );
            }

            // ES-750: suretymaster is kept PER LOAN CASE (mbno + loancaseno), the same key loan-surety.service uses.
            // It used to be keyed by member alone, so saving a new application rewrote the guarantors of every
            // earlier loan of that member and inserted rows with no case number.
            const smCase = await queryRunner.query(
                `SELECT 1 FROM suretymaster WHERE mbno = $1 AND loancaseno::text = $2 FOR UPDATE`,
                [loanData.memberNo, String(loanCaseNo)]
            );
            if (isSurety(surety1Text) || isSurety(surety2Text)) {
                if (smCase.length > 0) {
                    await queryRunner.query(
                        `UPDATE suretymaster SET g1mbno = $1, g2mbno = $2 WHERE mbno = $3 AND loancaseno::text = $4`,
                        [g1mbno, g2mbno, loanData.memberNo, String(loanCaseNo)]
                    );
                } else {
                    await queryRunner.query(
                        `INSERT INTO suretymaster (mbno, amount, g1mbno, g2mbno, g1amt, g2amt, addflag, loancaseno)
                         VALUES ($1, 0, $2, $3, 0, 0, 'N', $4)`,
                        [loanData.memberNo, g1mbno, g2mbno, loanCaseNo]
                    );
                }
            } else if (smCase.length > 0) {
                // the guarantors of this case were removed on edit: drop only this case's row
                await queryRunner.query(
                    `DELETE FROM suretymaster WHERE mbno = $1 AND loancaseno::text = $2`,
                    [loanData.memberNo, String(loanCaseNo)]
                );
            }

            // Save nominees — always replace existing rows for this case
            const nominees: any[] = Array.isArray(loanData.nominees) ? loanData.nominees : [];
            const validNominees = nominees.filter((n: any) => n.name && n.name.trim());
            if (validNominees.length > 0) {
                await queryRunner.query(
                    `DELETE FROM loan_nominee WHERE loancaseno = $1`, [String(loanCaseNo)]
                );
                for (let i = 0; i < validNominees.length; i++) {
                    const n = validNominees[i];
                    await queryRunner.query(
                        `INSERT INTO loan_nominee (srno, loancaseno, name, address, age, relation)
                         VALUES ($1, $2, $3, $4, $5, $6)`,
                        [i + 1, String(loanCaseNo),
                         (n.name || '').slice(0, 50),
                         (n.address || '').slice(0, 50),
                         parseInt(n.age, 10) || null,   // smallint — must be integer or NULL
                         (n.relation || '').slice(0, 25)]
                    );
                }
                this.logger.log(`✅ Saved ${validNominees.length} nominee(s) for case: ${loanCaseNo}`);
            }

            // Save FDR/Loan-Against-Deposit rows — replace existing
            const fdrRows: any[] = Array.isArray(loanData.fdrDetails) ? loanData.fdrDetails : [];
            const validFdr = fdrRows.filter((f: any) => f.fdrNo && f.fdrNo.trim());
            if (validFdr.length > 0) {
                await queryRunner.query(
                    `DELETE FROM loan_fdr WHERE loancaseno = $1`, [String(loanCaseNo)]
                );
                for (const f of validFdr) {
                    await queryRunner.query(
                        `INSERT INTO loan_fdr
                            (loancaseno, srno, fdr_no, account_no, dep_date, period, unit,
                             rate, amount, mat_amount, lien,
                             mat_date, last_intt_date, intt_paid)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
                        [String(loanCaseNo),
                         parseInt(f.srno, 10) || null,
                         (f.fdrNo || '').slice(0, 30),
                         (f.accountNo || '').slice(0, 30),
                         f.depDate ? new Date(f.depDate) : null,
                         (f.period || '').slice(0, 20),
                         (f.unit || '').slice(0, 10),
                         parseFloat(f.rate) || 0,
                         parseFloat(f.amount) || 0,
                         parseFloat(f.matAmount) || 0,
                         f.lien === true || f.lien === 'true',
                         f.matDate ? new Date(f.matDate) : null,
                         f.lastIntt ? new Date(f.lastIntt) : null,
                         parseFloat(f.inttPaid) || 0]
                    );
                }
                this.logger.log(`✅ Saved ${validFdr.length} FDR row(s) for case: ${loanCaseNo}`);
            }

            await queryRunner.commitTransaction();
            this.logger.log(`Loan application ${isUpdate ? 'updated' : 'saved'}. Case No: ${loanCaseNo}`);
            AuditLogService.record('LOAN_APPLIED', String(actor?.username ?? 'system'), `Loan application ${isUpdate ? 'updated' : 'saved'}: case ${loanCaseNo}`, { memberNo: String(loanData?.mbno ?? loanData?.memberNo ?? ''), amount: Number(loanData?.loanAmount ?? loanData?.amount ?? 0) || undefined });

            return {
                success: true,
                message: isUpdate ? 'Loan application updated successfully' : 'Loan application saved successfully',
                loanCaseNo,
                nomineesSaved: validNominees.length,
                fdrRowsSaved: validFdr.length,
                notices, // ES-800: inactive borrower / override notices for the screen
                data: result[0],
            };
        } catch (error: any) {
            await queryRunner.rollbackTransaction();
            logCaught(this.logger, 'Transaction rolled back', error);
            if (error instanceof HttpException) throw error;
            throw new Error('Failed to save loan application: ' + error.message);
        } finally {
            await queryRunner.release();
        }
    }

    /**
     * Get all loan cases for loan payment processing
     */
    async getAllLoanCases() {
        try {
            const query = `
        SELECT 
          lp.loancaseno,
          lp.mbno,
          REGEXP_REPLACE(TRIM(COALESCE(mm.f_name, '') || ' ' || COALESCE(mm.m_name, '') || ' ' || COALESCE(mm.l_name, '')), '\\s+', ' ', 'g') as member_name,
          lp.loantype,
          lp.applied_amt,
          lp.sanctioned_amt,
          lp.flg_sanctioned,
          lp.flg_paid,
          lp.application_kind,
          lp.app_date as application_date
        FROM loan_pending lp
        JOIN member_master mm ON lp.mbno = mm.mbno
        WHERE lp.flg_paid = 'N'
          AND NOT EXISTS (
              SELECT 1 FROM loan_reagreements r
              WHERE r.new_loancaseno = lp.loancaseno AND r.status = 'VOUCHERED'
          )
        ORDER BY lp.app_date DESC
      `;

            const result = await this.dataSource.query(query);

            return result.map((loan: any) => ({
                loanCaseNo: loan.loancaseno,
                memberNo: loan.mbno,
                memberName: loan.member_name,
                loanType: loan.loantype,
                appliedAmount: loan.applied_amt,
                sanctionedAmount: loan.sanctioned_amt,
                applicationDate: loan.application_date,
                sanctioned: loan.flg_sanctioned === 'Y',
                applicationKind: loan.application_kind || 'NEW',
            }));
        } catch (error) {
            logCaught(this.logger, `Error getting loan cases`, error);
            throw error; // ES-402
        }
    }

    /**
     * Get pending loan cases for a member (from loan_pending table)
     */
    async getMemberPendingLoans(memberNo: string) {
        try {
            const query = `
        SELECT 
          lp.loancaseno,
          lp.loantype,
          lp.applied_amt,
          lp.sanctioned_amt,
          lp.flg_sanctioned,
          lp.app_date
        FROM loan_pending lp
        WHERE lp.mbno = $1 AND lp.flg_paid = 'N'
        ORDER BY lp.app_date DESC
      `;

            const result = await this.dataSource.query(query, [memberNo]);

            return result.map((loan: any) => ({
                loanCaseNo: loan.loancaseno,
                loanType: loan.loantype,
                appliedAmount: loan.applied_amt,
                sanctionedAmount: loan.sanctioned_amt,
                sanctioned: loan.flg_sanctioned === 'Y',
                applicationDate: loan.app_date
            }));
        } catch (error) {
            logCaught(this.logger, `Error getting member pending loans`, error);
            throw error; // ES-402
        }
    }

    /**
     * Validate loan eligibility (Dynamic Business Rules)
     */
    private async validateLoanEligibility(memberNo: string, amount: number, installments: number, loanType: string): Promise<void> {
        this.logger.log(`Validating eligibility for ${loanType} loan...`);

        // 1. Determine which rules to use based on loan type
        // Legacy codes: ALN = Emergency Loan, RLN = Regular Loan, ELN = Loan Against RD
        // (shown as "Loan Against Recovery" in older data/screens)
        const isEmergency = (loanType === 'ALN' || loanType?.toUpperCase().includes('EMERGENCY'));
        const isRecovery  = (loanType === 'ELN' || loanType?.toUpperCase().includes('RECOVERY') || loanType?.toUpperCase().includes('AGAINST RD'));
        // ELN uses its own config keys; ALN → EL prefix; RLN → LT prefix
        const typePrefix = isEmergency ? 'EL' : isRecovery ? 'EL' : 'LT';
        const typeLabel = isRecovery ? 'Loan Against RD' : isEmergency ? 'Emergency' : 'Regular';
        const maxAmtKey = isRecovery ? 'RULE_LOAN_ELN_MAX_AMT' : `RULE_LOAN_${typePrefix}_MAX_AMT`;
        const maxTenureKey = isRecovery ? 'RULE_LOAN_ELN_MAX_TENURE' : `RULE_LOAN_${typePrefix}_MAX_TENURE`;

        // 2. Fetch the limits. The Max Amount and No. of Instalments on the loan type's own card in
        // "Modify Business Rules" (busrules.{rln|aln|eln}maxloanamt / maxnoinst) are the limits in force.
        // They used to be ignored in favour of hidden system_configs values, so editing a card changed
        // nothing. A card left empty/zero falls back to those older values (generous defaults so a
        // missing key never hard-blocks), so a blank card can't refuse every application.
        const cardColumns: Record<string, { amt: string; inst: string }> = {
            RLN: { amt: 'rlnmaxloanamt', inst: 'rlnmaxnoinst' },
            ALN: { amt: 'alnmaxloanamt', inst: 'alnmaxnoinst' },
            ELN: { amt: 'elnmaxloanamt', inst: 'elnmaxnoinst' },
        };
        const cardType = isRecovery ? 'ELN' : isEmergency ? 'ALN' : (loanType || '').toUpperCase() === 'RLN' ? 'RLN' : null;
        let cardMaxAmt = 0;
        let cardMaxInst = 0;
        if (cardType) {
            try {
                const cardRows = await this.dataSource.query(
                    `SELECT ${cardColumns[cardType].amt} AS max_amt, ${cardColumns[cardType].inst} AS max_inst FROM busrules ORDER BY appdate DESC LIMIT 1`,
                );
                cardMaxAmt = Number(cardRows[0]?.max_amt) || 0;
                cardMaxInst = Number(cardRows[0]?.max_inst) || 0;
            } catch (e: any) {
                this.logger.warn(`Could not read the ${cardType} limits from Business Rules, using older defaults: ${e.message}`);
            }
        }
        // ES-802: the same limit the sanction uses (the type's card, else the general RULE_LOAN_R_MAX_LIMIT)
        const maxLoanLimit = isRecovery
            ? (cardMaxAmt > 0 ? cardMaxAmt : await this.systemConfigService.getConfigValue(maxAmtKey).catch(() => 1000000))
            : await this.loanEligibilityService.getMaxExposureLimit(loanType);
        const maxTenure = cardMaxInst > 0
            ? cardMaxInst
            : await this.systemConfigService.getConfigValue(maxTenureKey).catch(() => isRecovery ? 120 : 60);

        // 3. Check outstanding balance from member_balances (kept current by repayment processing)
        //    Do NOT use loan_master.balance — it is set once at disbursement and never reduced.
        const balanceCol = isEmergency ? 'emergency_loan_balance' : 'regularloan';
        const query = `
          SELECT COALESCE(${balanceCol}::numeric, 0) as total
          FROM member_balances
          WHERE mbno = $1
        `;

        const result = await this.dataSource.query(query, [memberNo]);
        const totalOutstanding = Number(result[0]?.total || 0);

        this.logger.log(`Eligibility figures (${loanType}, column ${balanceCol}): outstanding ₹${totalOutstanding.toLocaleString()} + applied ₹${amount.toLocaleString()} = ₹${(totalOutstanding + amount).toLocaleString()} against limit ₹${maxLoanLimit.toLocaleString()}`);

        // A Loan Against RD is limited by the member's RD and the per-member ceiling, checked by
        // LoanEligibilityService.checkLoanAgainstRd(); the balance read above is the regular-loan
        // balance for this type, so comparing it here would be wrong.
        if (!isRecovery && totalOutstanding + amount > maxLoanLimit) {
            throw new BadRequestException(
                `Total loan amount exceeds maximum limit of ₹${maxLoanLimit.toLocaleString()} for ${typeLabel} loans. ` +
                `Current ${typeLabel} loan balance: ₹${totalOutstanding.toLocaleString()}, Applied: ₹${amount.toLocaleString()}`
            );
        }

        // 4. Check installments (tenure)
        if (installments > maxTenure) {
            throw new BadRequestException(
                `Requested tenure (${installments} months) exceeds maximum allowed tenure of ${maxTenure} months for ${typeLabel} loans.`
            );
        }

        this.logger.log(`Eligibility check passed for member ${memberNo}`);
    }
}
