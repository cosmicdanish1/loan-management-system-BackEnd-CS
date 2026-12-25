import {
    Injectable,
    NotFoundException,
    ConflictException,
    BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, QueryRunner } from 'typeorm';
import { Member } from '../entities/member.entity';
import { MemberMaster } from '../entities/member-master.entity';
import {
    CreateMemberDto,
    UpdateMemberDto,
    MemberResponseDto,
    SearchMemberDto,
} from '../dto';
import { MemberNumberUtil, MemberValidationUtil } from '../utils';
import { SequenceGeneratorService } from '../../shared/services';
import { SystemConfigService } from '../../admin/services/system-config.service';
import { RdMemberConfigService } from '../../rd/services/rd-member-config.service';
import { postRdCdReceipt } from '../../rd/rd-cd-receipt';
import type { FieldProblem } from '../../../common/validation/friendly-validation';
import { loadMemberRules, rangeProblem, minAgeProblem } from '../member-rules';
import { resolvePostingDate, assertPostingDateOpen } from '../../shared/utils/posting-date';
import { logCaught } from '../../../common/logging/log-caught';
import { AuditLogService } from '../../../common/logging/audit.service';
import { lockNextId } from '../../shared/utils/ledger-lock';
import { hasAtMostTwoDecimals } from '../../shared/utils/money';

/**
 * Member CRUD Service - Handles Create, Read, Update, Delete operations for members.
 * 
 * @version 2.0 - Part of backend restructuring
 * Extracted from member.service.ts for single responsibility
 */
@Injectable()
export class MemberCrudService {
    private readonly logger = new Logger('MemberCrudService');

    /** member_master.email has been ensured in this process (see saveMemberMaster) */
    private static emailColumnReady = false;

    constructor(
        @InjectRepository(Member)
        private readonly memberRepository: Repository<Member>,
        @InjectRepository(MemberMaster)
        private readonly memberMasterRepository: Repository<MemberMaster>,
        private readonly dataSource: DataSource,
        private readonly sequenceGenerator: SequenceGeneratorService,
        private readonly systemConfigService: SystemConfigService,
        private readonly rdMemberConfig: RdMemberConfigService,
    ) { }

    /**
     * Generate next sequential member number
     */
    async generateNextMemberNumber(): Promise<string> {
        return this.sequenceGenerator.generateNextMemberNumber();
    }

    /** Read-only preview of the number the next Save will get (does not consume it). */
    async peekNextMemberNumber(): Promise<string> {
        return this.sequenceGenerator.peekNextMemberNumber();
    }

    /**
     * Create a new member
     */
    async create(createMemberDto: CreateMemberDto): Promise<MemberResponseDto> {
        // Validate member data
        const validation = MemberValidationUtil.validateMemberData(createMemberDto);
        if (!validation.isValid) {
            throw new BadRequestException(validation.errors);
        }

        // --- Business Rules Validation ---
        const minAge = await this.systemConfigService.getConfigValue('RULE_MEMBER_MIN_AGE');
        const maxAge = await this.systemConfigService.getConfigValue('RULE_MEMBER_MAX_AGE');
        const minShareAmt = await this.systemConfigService.getConfigValue('RULE_MEMBER_MIN_SHARE_AMT');

        // Age validation
        if (!MemberValidationUtil.isValidAge(new Date(createMemberDto.dateOfBirth), minAge, maxAge)) {
            throw new BadRequestException(`Member age must be between ${minAge} and ${maxAge} years`);
        }

        // Share capital validation
        if ((createMemberDto.shareAmount || 0) < minShareAmt) {
            throw new BadRequestException(`Minimum share capital required is ₹${minShareAmt}`);
        }
        // ---------------------------------

        // Check for duplicate phone number
        const existingMemberByPhone = await this.memberRepository.findOne({
            where: { phoneNumber: createMemberDto.phoneNumber },
        });
        if (existingMemberByPhone) {
            throw new ConflictException('Member with this phone number already exists');
        }

        // Check for duplicate email if provided
        if (createMemberDto.email) {
            const existingMemberByEmail = await this.memberRepository.findOne({
                where: { email: createMemberDto.email },
            });
            if (existingMemberByEmail) {
                throw new ConflictException('Member with this email already exists');
            }
        }

        // Check for duplicate Aadhar if provided
        if (createMemberDto.aadharNumber) {
            const existingMemberByAadhar = await this.memberRepository.findOne({
                where: { aadharNumber: createMemberDto.aadharNumber },
            });
            if (existingMemberByAadhar) {
                throw new ConflictException('Member with this Aadhar number already exists');
            }
        }

        // Check for duplicate PAN if provided
        if (createMemberDto.panNumber) {
            const existingMemberByPAN = await this.memberRepository.findOne({
                where: { panNumber: createMemberDto.panNumber },
            });
            if (existingMemberByPAN) {
                throw new ConflictException('Member with this PAN number already exists');
            }
        }

        // Generate member number
        const lastMember = await this.memberRepository.findOne({
            order: { id: 'DESC' },
        });
        const nextSequence = lastMember ? lastMember.id + 1 : 1;
        const memberNumber = MemberNumberUtil.generateMemberNumber(nextSequence);

        // Format phone number
        const formattedPhoneNumber = MemberValidationUtil.formatPhoneNumber(
            createMemberDto.phoneNumber,
        );

        // Create member entity
        const member = this.memberRepository.create({
            ...createMemberDto,
            memberNumber,
            phoneNumber: formattedPhoneNumber,
            dateOfBirth: new Date(createMemberDto.dateOfBirth),
            shareAmount: createMemberDto.shareAmount || 0,
            status: 'ACTIVE',
        });

        const savedMember = await this.memberRepository.save(member);
        return new MemberResponseDto(savedMember);
    }

    /**
     * Find all members with search and pagination
     */
    async findAll(searchDto: SearchMemberDto) {
        // ES-888: members live in member_master. This used to read the retired ORM members table, so it always answered empty.
        const page = Math.max(1, Math.floor(Number((searchDto as any).page) || 1));
        const limit = Math.min(100, Math.max(1, Math.floor(Number((searchDto as any).limit) || 10)));
        const { search, memberNumber, firstName, lastName, phoneNumber, email, status } = searchDto as any;
        const sortBy = String((searchDto as any).sortBy ?? '');
        const sortOrder = String((searchDto as any).sortOrder ?? '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const SORTABLE: Record<string, string> = { memberNumber: 'mbno', firstName: 'f_name', lastName: 'l_name', phoneNumber: 'phoneno', email: 'email', createdAt: 'mbno' };
        const sortCol = SORTABLE[sortBy] ?? 'mbno';
        // a typed % _ \ is searched as itself, not as a wildcard
        const like = (v: any) => `%${String(v).trim().replace(/[\\%_]/g, '\\$&')}%`;
        const where: string[] = [];
        const params: any[] = [];
        const add = (sql: string, v: any) => { params.push(v); where.push(sql.replace(/\$#/g, '$' + params.length)); };
        if (search && String(search).trim()) {
            add(`(mbno::text ILIKE $# OR f_name ILIKE $# OR l_name ILIKE $# OR phoneno ILIKE $# OR email ILIKE $#)`.replace(/\$#/g, '$#'), like(search));
            // the one parameter is used five times: repeat the placeholder number
            where[where.length - 1] = where[where.length - 1].replace(/\$#/g, '$' + params.length);
        }
        if (memberNumber) add('mbno::text ILIKE $#', like(memberNumber));
        if (firstName) add('f_name ILIKE $#', like(firstName));
        if (lastName) add('l_name ILIKE $#', like(lastName));
        if (phoneNumber) add('phoneno ILIKE $#', like(phoneNumber));
        if (email) add('email ILIKE $#', like(email));
        if (status) {
            const st = String(status).toUpperCase();
            if (st === 'ACTIVE') where.push(`isactive = 'Y'`);
            else if (st === 'INACTIVE') where.push(`isactive = 'N'`);
            else if (st === 'SUSPENDED') where.push('1 = 0'); // member_master has no suspended state
        }
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const [{ n }] = await this.dataSource.query(`SELECT COUNT(*)::int AS n FROM member_master ${clause}`, params);
        const rows = await this.dataSource.query(
            `SELECT mbno, f_name, m_name, l_name, phoneno, email, isactive, memb_date FROM member_master ${clause}
             ORDER BY ${sortCol} ${sortOrder} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, (page - 1) * limit],
        );
        const total = Number(n);
        return {
            data: rows.map((r: any) => ({
                memberNumber: String(r.mbno),
                firstName: r.f_name,
                middleName: r.m_name,
                lastName: r.l_name,
                phoneNumber: r.phoneno,
                email: r.email,
                status: r.isactive === 'Y' ? 'ACTIVE' : r.isactive === 'N' ? 'INACTIVE' : 'UNKNOWN',
                membershipDate: r.memb_date,
            })),
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        };
    }

    /**
     * Get member statistics
     */
    async getStatistics() {
        // ES-888: counted from member_master (isactive Y / N)
        const [r] = await this.dataSource.query(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE isactive = 'Y')::int AS active,
                    COUNT(*) FILTER (WHERE isactive = 'N')::int AS inactive
             FROM member_master`);
        return {
            totalMembers: Number(r.total),
            activeMembers: Number(r.active),
            inactiveMembers: Number(r.inactive),
            suspendedMembers: 0,
        };
    }

    /**
     * Find member by ID
     */
    async findOne(id: number): Promise<any> {
        // Members live in member_master (keyed by member number). The old query read a legacy `members` table that does
        // not exist, so every call failed with 'Database Error'. (ES-312) `id` is the member number here.
        const rows = await this.dataSource.query(`SELECT * FROM member_master WHERE mbno = $1`, [id]);
        if (!rows || rows.length === 0) {
            throw new NotFoundException(`Member ${id} not found`);
        }
        return rows[0];
    }

    /**
     * Update member
     */
    async update(id: number, updateMemberDto: UpdateMemberDto): Promise<MemberResponseDto> {
        const member = await this.memberRepository.findOne({
            where: { id },
        });

        if (!member) {
            throw new NotFoundException(`Member with ID ${id} not found`);
        }

        // Validate only what was sent (a partial update must not demand every required field again)
        const validation = MemberValidationUtil.validateMemberUpdate(updateMemberDto);
        if (!validation.isValid) {
            throw new BadRequestException(validation.errors);
        }

        // --- Business Rules Validation (Updates) ---
        if (updateMemberDto.dateOfBirth) {
            const minAge = await this.systemConfigService.getConfigValue('RULE_MEMBER_MIN_AGE');
            const maxAge = await this.systemConfigService.getConfigValue('RULE_MEMBER_MAX_AGE');
            if (!MemberValidationUtil.isValidAge(new Date(updateMemberDto.dateOfBirth), minAge, maxAge)) {
                throw new BadRequestException(`Member age must be between ${minAge} and ${maxAge} years`);
            }
        }

        if (updateMemberDto.shareAmount !== undefined) {
            const minShareAmt = await this.systemConfigService.getConfigValue('RULE_MEMBER_MIN_SHARE_AMT');
            if (updateMemberDto.shareAmount < minShareAmt) {
                throw new BadRequestException(`Minimum share capital required is ₹${minShareAmt}`);
            }
        }
        // -------------------------------------------

        // Check for duplicate phone number (excluding current member)
        if (updateMemberDto.phoneNumber && updateMemberDto.phoneNumber !== member.phoneNumber) {
            const existingMemberByPhone = await this.memberRepository.findOne({
                where: { phoneNumber: updateMemberDto.phoneNumber },
            });
            if (existingMemberByPhone && existingMemberByPhone.id !== id) {
                throw new ConflictException('Member with this phone number already exists');
            }
        }

        // Check for duplicate email (excluding current member)
        if (updateMemberDto.email && updateMemberDto.email !== member.email) {
            const existingMemberByEmail = await this.memberRepository.findOne({
                where: { email: updateMemberDto.email },
            });
            if (existingMemberByEmail && existingMemberByEmail.id !== id) {
                throw new ConflictException('Member with this email already exists');
            }
        }

        // Format phone number if provided
        if (updateMemberDto.phoneNumber) {
            updateMemberDto.phoneNumber = MemberValidationUtil.formatPhoneNumber(
                updateMemberDto.phoneNumber,
            );
        }

        // Format date of birth if provided
        if (updateMemberDto.dateOfBirth) {
            updateMemberDto.dateOfBirth = new Date(updateMemberDto.dateOfBirth) as any;
        }

        // Update member
        Object.assign(member, updateMemberDto);
        const updatedMember = await this.memberRepository.save(member);

        return new MemberResponseDto(updatedMember);
    }

    /**
     * Delete member
     */
    async remove(id: number): Promise<void> {
        // Delete a member only while it has no accounts or history; otherwise refuse and say what holds it. (ES-312)
        const existing = await this.dataSource.query(`SELECT mbno FROM member_master WHERE mbno = $1`, [id]);
        if (!existing || existing.length === 0) {
            throw new NotFoundException(`Member ${id} not found`);
        }

        const holders: Array<[string, string]> = [
            ['ledger entries', `SELECT COUNT(*)::int AS n FROM ledger WHERE mbno = $1`],
            ['loans', `SELECT COUNT(*)::int AS n FROM loan_master WHERE mbno = $1`],
            ['loan applications', `SELECT COUNT(*)::int AS n FROM loan_pending WHERE mbno = $1`],
            ['savings accounts', `SELECT COUNT(*)::int AS n FROM sbmaster WHERE mbno = $1`],
            ['RD instalments', `SELECT COUNT(*)::int AS n FROM rd_installment_ledger WHERE mbno::text = $1::text`],
            ['transactions', `SELECT COUNT(*)::int AS n FROM transactions WHERE mbno = $1`],
        ];
        const blocking: string[] = [];
        for (const [label, sql] of holders) {
            const r = await this.dataSource.query(sql, [id]);
            if (Number(r[0]?.n) > 0) blocking.push(`${r[0].n} ${label}`);
        }
        const funds = await this.dataSource.query(
            `SELECT COALESCE(ABS(mdamt),0)+COALESCE(ABS(cdamt),0)+COALESCE(ABS(shareamt),0) AS total FROM fundsmaster WHERE mbno = $1`, [id]);
        if (Number(funds[0]?.total) > 0) blocking.push('a non-zero share / deposit balance');
        if (blocking.length > 0) {
            throw new ConflictException(`Member ${id} cannot be deleted: it has ${blocking.join(', ')}.`);
        }

        const qr = this.dataSource.createQueryRunner();
        await qr.connect();
        await qr.startTransaction();
        try {
            await qr.query(`DELETE FROM fundsmaster WHERE mbno = $1`, [id]);
            await qr.query(`DELETE FROM member_balances WHERE mbno = $1`, [id]);
            await qr.query(`DELETE FROM rd_member_config WHERE mbno::text = $1::text`, [id]);
            await qr.query(`DELETE FROM member_master WHERE mbno = $1`, [id]);
            await qr.commitTransaction();
        } catch (e) {
            await qr.rollbackTransaction();
            throw e;
        } finally {
            await qr.release();
        }
    }

    /**
     * Save or update member master (legacy table support)
     */
    /** ES-481: plain field messages (same shape as the global validation pipe) instead of "Database operation failed". */
    private assertMemberFields(d: any, existing: any = null): void {
        const problems: FieldProblem[] = [];
        const blank = (v: any) => v === undefined || v === null || String(v).trim() === '';
        // ES-309: format rules apply to what is NEW. When an existing member is edited, a value that is the same as the
        // stored one is not checked again, so members migrated with an old-style phone / dates can still be edited.
        const norm = (v: any): string => {
            if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
            const s = String(v ?? '').trim();
            return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
        };
        const changed = (field: string): boolean => !existing || norm(existing[field]) !== norm(d?.[field]);
        const bad = (field: string, label: string, code: string, message: string, params?: Record<string, string | number>) =>
            problems.push({ field, label, code, message, ...(params ? { params } : {}) });
        const req = (field: string, label: string) => {
            if (blank(d?.[field])) problems.push({ field, label, code: 'FIELD_REQUIRED', message: `${label} is required.` });
        };
        req('f_name', 'First name');
        req('officeno', 'Office');
        for (const [field, label] of [['age', 'Age'], ['gross_salary', 'Gross salary'], ['basic_pay', 'Basic pay'],
            ['compulsory_deposit', 'Compulsory deposit'], ['share_amount', 'Share amount'], ['insureamt', 'Insurance amount']] as const) {
            const v = d?.[field];
            if (blank(v)) continue;
            if (!Number.isFinite(Number(v))) problems.push({ field, label, code: 'FIELD_NUMBER', message: `${label} must be a number.` });
            else if (Number(v) < 0) problems.push({ field, label, code: 'FIELD_MIN', message: `${label} cannot be less than 0.`, params: { min: 0 } });
        }
        // ES-1112 / ES-1126: money typed by a person is a number or numeric text (not an array / true) with whole paise at most;
        // the master field, the voucher, the ledger and the balance then always agree. Changed values only, so old rows still save.
        for (const [field, label] of [['compulsory_deposit', 'Compulsory deposit'], ['share_amount', 'Share amount'], ['insureamt', 'Insurance amount']] as const) {
            const v = d?.[field];
            if (blank(v)) continue;
            if (typeof v !== 'number' && typeof v !== 'string') { bad(field, label, 'FIELD_NUMBER', `${label} must be a number.`); continue; }
            if (Number.isFinite(Number(v)) && changed(field) && !hasAtMostTwoDecimals(Number(v))) bad(field, label, 'FIELD_DECIMALS', `${label} can have at most 2 decimal places (paise).`);
        }
        for (const [field, label] of [['dob', 'Date of birth'], ['dor', 'Retirement date'], ['memb_date', 'Membership date'], ['date_of_appt', 'Date of joining service']] as const) {
            const v = d?.[field];
            // ES-887: 1990-02-31 rolls over in new Date(); a calendar-impossible day is refused here, not by the database
            if (!blank(v) && !MemberCrudService.isRealDate(v)) problems.push({ field, label, code: 'FIELD_DATE', message: `${label} must be a valid date.` });
        }
        // ES-887: the office is a number; text such as "abc" used to reach the database
        if (!blank(d?.officeno) && !/^\d{1,9}$/.test(String(d.officeno).trim())) {
            problems.push({ field: 'officeno', label: 'Office', code: 'FIELD_NUMBER', message: 'Office must be a number.' });
        }
        if (!blank(d?.mbno) && String(d.mbno).trim() !== 'auto' && !/^\d{1,12}$/.test(String(d.mbno).trim())) {
            problems.push({ field: 'mbno', label: 'Member number', code: 'FIELD_NUMBER', message: 'Member number must be digits only (or "auto" for a new member).' });
        }

        // ---- ES-309 ----
        const textLimits: Array<[string, string, number]> = [
            ['f_name', 'First name', 50], ['m_name', 'Middle name', 50], ['l_name', 'Last name', 50], ['fathers_name', "Father's name", 100],
            ['desig', 'Designation', 40], ['dept_name', 'Department', 50], ['present_address', 'Present address', 200],
            ['permanent_address', 'Permanent address', 200], ['nominee_name', 'Nominee name', 40], ['remarks', 'Remarks', 100],
            ['pfno', 'PF number', 10], ['prefix', 'Title', 10], ['frs_no', 'FRS number', 20], ['wingno', 'Wing', 6],
            ['email', 'Email', 100],
        ];
        for (const [field, label, max] of textLimits) {
            const v = d?.[field];
            if (!blank(v) && changed(field) && String(v).length > max) bad(field, label, 'FIELD_MAX_LENGTH', `${label} can be at most ${max} characters.`, { max });
        }
        for (const [field, label] of [['gross_salary', 'Gross salary'], ['basic_pay', 'Basic pay'], ['compulsory_deposit', 'Compulsory deposit'],
            ['share_amount', 'Share amount'], ['insureamt', 'Insurance amount']] as const) {
            const v = d?.[field];
            if (!blank(v) && Number.isFinite(Number(v)) && Number(v) > 99999999.99 && changed(field)) bad(field, label, 'FIELD_MAX', `${label} cannot be more than 9,99,99,999.99.`, { max: 99999999.99 });
        }
        if (!blank(d?.age) && Number.isFinite(Number(d.age)) && Number(d.age) >= 0 && changed('age')
            && (!Number.isInteger(Number(d.age)) || Number(d.age) > 99)) bad('age', 'Age', 'FIELD_INTEGER', 'Age must be a whole number from 0 to 99.');
        if (!blank(d?.sex) && changed('sex') && !/^[MFOT]$/i.test(String(d.sex).trim())) bad('sex', 'Gender', 'FIELD_FORMAT', 'Gender must be M, F, O or T.');
        const phone = String(d?.phoneno ?? '').trim();
        if (phone && changed('phoneno')) {
            const digits = phone.replace(/\D/g, '').length;
            if (!/^[0-9+\-\s()]+$/.test(phone) || digits < 10 || digits > 15) bad('phoneno', 'Phone number', 'FIELD_FORMAT', 'Phone number must have 10 to 15 digits (digits, spaces, + and - only).');
        }
        const mail = String(d?.email ?? '').trim();
        if (mail && changed('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) bad('email', 'Email', 'FIELD_FORMAT', 'Email must look like name@example.com.');
        const aadhaar = String(d?.aadharno ?? '').trim();
        if (aadhaar && changed('aadharno') && !/^\d{12}$/.test(aadhaar.replace(/[\s-]/g, ''))) bad('aadharno', 'Aadhaar number', 'FIELD_FORMAT', 'Aadhaar number must have exactly 12 digits.');
        const pan = String(d?.pan_no ?? '').trim();
        if (pan && changed('pan_no') && !/^[A-Za-z]{5}\d{4}[A-Za-z]$/.test(pan)) bad('pan_no', 'PAN', 'FIELD_FORMAT', 'PAN must look like ABCDE1234F (5 letters, 4 digits, 1 letter).');
        const dobT = blank(d?.dob) ? NaN : new Date(d.dob).getTime();
        const dorValue = !blank(d?.dor) ? d.dor : d?.date_of_retirement;
        const dorT = blank(dorValue) ? NaN : new Date(dorValue).getTime();
        if (Number.isFinite(dobT) && changed('dob')) {
            if (dobT > Date.now()) bad('dob', 'Date of birth', 'FIELD_DATE_FUTURE', 'Date of birth cannot be in the future.');
            else if (dobT < new Date('1900-01-01').getTime()) bad('dob', 'Date of birth', 'FIELD_DATE_RANGE', 'Date of birth cannot be before 1900.');
        }
        if (Number.isFinite(dobT) && Number.isFinite(dorT) && dorT < dobT
            && (changed('dob') || (!blank(d?.dor) ? changed('dor') : changed('date_of_retirement')))) {
            bad('dor', 'Retirement date', 'FIELD_DATE_ORDER', 'Retirement date cannot be before the date of birth.');
        }
        // ES-382: a member cannot join before being born (the migrated data holds 20 such rows; only a changed value is checked)
        const membT = blank(d?.memb_date) ? NaN : new Date(d.memb_date).getTime();
        if (Number.isFinite(dobT) && Number.isFinite(membT) && membT < dobT && (changed('dob') || changed('memb_date'))) {
            bad('memb_date', 'Membership date', 'FIELD_DATE_ORDER', 'Membership date cannot be before the date of birth.');
        }
        // ES-887: a membership date cannot be in the future, and retirement cannot come before joining (changed values only)
        const todayStr = MemberCrudService.todayLocal();
        if (!blank(d?.memb_date) && MemberCrudService.isRealDate(d.memb_date) && changed('memb_date') && norm(d.memb_date) > todayStr) {
            bad('memb_date', 'Membership date', 'FIELD_DATE_FUTURE', 'Membership date cannot be in the future.');
        }
        if (Number.isFinite(membT) && Number.isFinite(dorT) && dorT < membT
            && (changed('memb_date') || (!blank(d?.dor) ? changed('dor') : changed('date_of_retirement')))) {
            bad('dor', 'Retirement date', 'FIELD_DATE_ORDER', 'Retirement date cannot be before the membership date.');
        }
        // ES-886: Y / N flags are whitelisted, gender is stored upper-case, Aadhaar / PAN are stored in one normal form
        for (const [field, label] of [['isactive', 'Active flag'], ['flg_retire', 'Retired flag']] as const) {
            const v = d?.[field];
            if (!blank(v) && changed(field) && !/^[YN]$/i.test(String(v).trim())) bad(field, label, 'FIELD_FORMAT', `${label} must be Y or N.`);
            else if (!blank(v) && /^[yn]$/.test(String(v).trim())) d[field] = String(v).trim().toUpperCase();
        }
        if (!blank(d?.sex) && /^[mfot]$/i.test(String(d.sex).trim())) d.sex = String(d.sex).trim().toUpperCase();
        if (!blank(d?.aadharno) && /^\d{12}$/.test(String(d.aadharno).replace(/[\s-]/g, ''))) {
            const a = String(d.aadharno).replace(/[\s-]/g, '');
            if (/^0{12}$/.test(a) && changed('aadharno')) bad('aadharno', 'Aadhaar number', 'FIELD_FORMAT', 'Aadhaar number cannot be all zeros.');
            else d.aadharno = a;
        }
        if (!blank(d?.pan_no) && /^[A-Za-z]{5}\d{4}[A-Za-z]$/.test(String(d.pan_no).trim())) d.pan_no = String(d.pan_no).trim().toUpperCase();
        {
            const digits = String(d?.phoneno ?? '').replace(/\D/g, '');
            if (digits.length === 10 && changed('phoneno') && !/^[6-9]\d{9}$/.test(digits)) bad('phoneno', 'Phone number', 'FIELD_FORMAT', 'A 10-digit mobile number must start with 6, 7, 8 or 9.');
        }
        if (problems.length) {
            throw new BadRequestException({
                statusCode: 400, error: 'Bad Request', code: 'VALIDATION_FAILED',
                message: problems.map((p) => p.message), errors: problems,
            });
        }
    }

    /** ES-887: true only for a real calendar day (YYYY-MM-DD, optionally followed by a time); 1990-02-31 is false. */
    static isRealDate(v: any): boolean {
        if (v instanceof Date) return !Number.isNaN(v.getTime());
        const s = String(v ?? '').trim();
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(s);
        if (!m) return !Number.isNaN(new Date(s).getTime());
        const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
        const t = new Date(Date.UTC(y, mo - 1, da));
        return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === da && new Date(s).getTime() === new Date(s).getTime();
    }

    static todayLocal(): string {
        const n = new Date();
        return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
    }

    /** The one message shown whenever a Personal Number is already held by another member (ES-652). */
    static readonly PERSONAL_NUMBER_TAKEN = 'This Personal Number is already registered. A member account with this Personal Number already exists.';

    /**
     * ES-382: the legacy data stores "no date" as 1900-01-01 (1,540 retirement dates). A date before 1901 is not a real
     * date for any member, so it is treated as empty: it is neither shown as a date nor saved back.
     */
    static isPlaceholderDate(v: any): boolean {
        if (v === null || v === undefined || v === '') return false;
        const t = new Date(v).getTime();
        return Number.isFinite(t) && new Date(t).getFullYear() < 1901;
    }

    /** ES-652: One Personal Number = One Member. Called for a new member, and for an edit that changes the number. */
    private async assertPersonalNumberFree(pfno: any, mbno: string | null): Promise<void> {
        const value = String(pfno ?? '').trim();
        if (!value) return; // a member may have no Personal Number; blank numbers are never compared
        const rows = await this.dataSource.query(
            `SELECT mbno FROM member_master WHERE btrim(pfno) = $1 AND ($2::text IS NULL OR mbno::text <> $2) LIMIT 1`,
            [value, mbno],
        );
        if (rows.length > 0) throw new ConflictException(MemberCrudService.PERSONAL_NUMBER_TAKEN);
    }

    /**
     * The legacy Save also writes FUNDSMASTER (Monthly Contribution = MDAMT, Compulsory Deposit = CDAMT) and MEMBERCATEGORY
     * (cast category code, member type). Ours kept these only in member_master columns, so the screen read 0 / 0 and lost the
     * member type. UPDATE-then-INSERT because neither table has a unique key on mbno. A value that was not sent is left alone.
     */
    private async saveFundsAndCategory(runner: { query: (sql: string, params?: any[]) => Promise<any> }, mbno: string, d: any): Promise<void> {
        const num = (v: any): number | null => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
        const rowsOf = (r: any): any[] => (Array.isArray(r?.[0]) ? r[0] : r) ?? [];
        const md = num(d?.monthly_contribution);
        const cd = num(d?.compulsory_deposit);
        if (md !== null || cd !== null) {
            const upd = await runner.query(`UPDATE fundsmaster SET mdamt = COALESCE($2, mdamt), cdamt = COALESCE($3, cdamt) WHERE mbno = $1 RETURNING mbno`, [mbno, md, cd]);
            if (rowsOf(upd).length === 0) {
                await runner.query(`INSERT INTO fundsmaster (mbno, mdamt, cdamt) VALUES ($1, $2, $3)`, [mbno, md ?? 0, cd ?? 0]);
            }
        }
        // member type: a name ("Other Nominal") or an id
        let typeId: number | null = null;
        const typeRaw = String(d?.member_type ?? '').trim();
        if (typeRaw) {
            if (/^\d+$/.test(typeRaw)) typeId = Number(typeRaw);
            else {
                const t = rowsOf(await runner.query(`SELECT id FROM membertypemaster WHERE lower(btrim(membertype)) = lower($1) LIMIT 1`, [typeRaw]));
                if (t.length === 0) throw new BadRequestException(`Member type "${typeRaw}" does not exist.`);
                typeId = Number(t[0].id);
            }
        }
        let castId: number | null = null;
        const castRaw = String(d?.cast_category ?? '').trim();
        if (castRaw) {
            const c = rowsOf(await runner.query(`SELECT id FROM castcategorymaster WHERE lower(btrim(castcategory)) = lower($1) LIMIT 1`, [castRaw]));
            if (c.length > 0) castId = Number(c[0].id);
        }
        if (typeId === null && castId === null) return;
        const upd = await runner.query(`UPDATE membercategory SET categorycode = COALESCE($2, categorycode), membertype = COALESCE($3, membertype) WHERE mbno = $1 RETURNING mbno`, [mbno, castId, typeId]);
        if (rowsOf(upd).length === 0) {
            await runner.query(`INSERT INTO membercategory (mbno, categorycode, membertype) VALUES ($1, $2, $3)`, [mbno, castId ?? 2, typeId ?? 1]);
        }
    }

    /**
     * The rules set in Modify Business Rules > Members (0 = no limit): minimum age at joining and the Compulsory Deposit /
     * Monthly Contribution ranges. A value that did not change is not checked again, so members saved before a rule existed
     * (the 88 old members under 18, the 5,653 contributions of 8) can still be edited.
     */
    private async assertMemberRules(d: any, existing: any, mbno: string | null): Promise<void> {
        const rules = await loadMemberRules(this.dataSource);
        const day = (v: any): string => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v ?? '').trim()); return m ? m[1]! : ''; };
        const problems: FieldProblem[] = [];
        const dobChanged = !existing || day(existing.dob) !== day(d?.dob);
        const membChanged = !existing || day(existing.memb_date) !== day(d?.memb_date);
        if (dobChanged || membChanged) {
            const msg = minAgeProblem(day(d?.dob), day(d?.memb_date), rules.RULE_MEMBER_MIN_AGE);
            if (msg) problems.push({ field: 'dob', label: 'Date of birth', code: 'FIELD_MIN_AGE', message: msg, params: { min: rules.RULE_MEMBER_MIN_AGE } });
        }
        const num = (v: any): number | null => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
        const cd = num(d?.compulsory_deposit);
        const md = num(d?.monthly_contribution);
        let stored: any = {};
        if (existing && mbno && (cd !== null || md !== null)) {
            try { stored = (await this.dataSource.query(`SELECT mdamt, cdamt FROM fundsmaster WHERE mbno = $1 LIMIT 1`, [mbno]))?.[0] ?? {}; } catch { stored = {}; }
        }
        if (cd !== null && (!existing || cd !== Number(stored.cdamt ?? NaN))) {
            const msg = rangeProblem('Compulsory Deposit', cd, rules.RULE_MEMBER_CD_MIN, rules.RULE_MEMBER_CD_MAX);
            if (msg) problems.push({ field: 'compulsory_deposit', label: 'Compulsory deposit', code: 'FIELD_RANGE', message: msg });
        }
        if (md !== null && (!existing || md !== Number(stored.mdamt ?? NaN))) {
            const msg = rangeProblem('Monthly Contribution', md, rules.RULE_MEMBER_MD_MIN, rules.RULE_MEMBER_MD_MAX);
            if (msg) problems.push({ field: 'monthly_contribution', label: 'Monthly contribution', code: 'FIELD_RANGE', message: msg });
        }
        // ES-782: the wing must be a real wing code and the office must belong to it. Only checked when the value is new or changed,
        // so members already stored with an old value stay editable.
        let wing = String(d?.wingno ?? '').trim();
        const office = String(d?.officeno ?? '').trim();
        if (wing && (!existing || wing !== String(existing.wingno ?? '').trim())) {
            // a wing NAME that matches exactly one wing is turned into its code
            const byCode = await this.dataSource.query(`SELECT 1 FROM wingmast WHERE wingno::text = $1 LIMIT 1`, [wing]);
            if (!byCode?.length) {
                const byName = await this.dataSource.query(`SELECT wingno FROM wingmast WHERE upper(trim(wname)) = upper($1)`, [wing]);
                if (byName?.length === 1) { wing = String(byName[0].wingno).trim(); d.wingno = wing; }
            }
        }
        const wingChanged = !existing || wing !== String(existing.wingno ?? '').trim();
        const officeChanged = !existing || office !== String(existing.officeno ?? '').trim();
        if (wing && wingChanged) {
            const w = await this.dataSource.query(`SELECT 1 FROM wingmast WHERE wingno::text = $1 LIMIT 1`, [wing]);
            if (!w || w.length === 0) {
                problems.push({ field: 'wingno', label: 'Wing', code: 'WING_UNKNOWN', message: `Wing "${wing}" does not exist. Send the wing code, not the name.` });
            }
        }
        if (wing && office && (wingChanged || officeChanged) && !problems.some((p) => p.field === 'wingno')) {
            const o = await this.dataSource.query(`SELECT 1 FROM division_master WHERE officeno::text = $1 AND wingno::text = $2 LIMIT 1`, [office, wing]);
            if (!o || o.length === 0) {
                problems.push({ field: 'officeno', label: 'Office', code: 'OFFICE_NOT_IN_WING', message: `Office "${office}" does not belong to wing "${wing}".` });
            }
        }
        // ES-886: the office must exist, and Aadhaar / PAN belong to one member (same idea as the Personal Number, ES-652).
        // Only a new or changed value is checked, so members already stored stay editable.
        if (office && /^\d{1,9}$/.test(office) && officeChanged) {
            const o = await this.dataSource.query(`SELECT 1 FROM division_master WHERE officeno::text = $1 LIMIT 1`, [office]);
            if (!o || o.length === 0) problems.push({ field: 'officeno', label: 'Office', code: 'OFFICE_UNKNOWN', message: `Office "${office}" does not exist.` });
        }
        problems.push(...await this.findTakenIdentity(this.dataSource, d, existing, mbno));
        // ES-883: the Active switch must not change a member's status silently; Member Status keeps the reason and the history
        const flagOf = (v: any): string => { const s = String(v ?? '').trim().toUpperCase(); return s === '1' ? 'Y' : s === '0' ? 'N' : s; };
        // a member stored with no flag at all (blank) may still be given one, which repairs the row
        if (existing && flagOf(d?.isactive) !== '' && flagOf(existing.isactive) !== '' && flagOf(d.isactive) !== flagOf(existing.isactive)) {
            problems.push({ field: 'isactive', label: 'Active flag', code: 'USE_MEMBER_STATUS', message: 'Active / Inactive cannot be changed here. Use the Member Status window, which records the reason and the history.' });
        }
        if (problems.length) {
            throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'VALIDATION_FAILED', message: problems.map((p) => p.message), errors: problems });
        }
    }

    /** ES-886: Aadhaar, PAN and mobile number belong to one member. Only a new or changed value is checked, so members already stored with a shared one stay editable. */
    private async findTakenIdentity(runner: { query: (sql: string, params?: any[]) => Promise<any> }, d: any, existing: any, mbno: string | null): Promise<any[]> {
        const taken: any[] = [];
        for (const [field, label] of [['aadharno', 'Aadhaar number'], ['pan_no', 'PAN']] as const) {
            const v = String(d?.[field] ?? '').trim();
            if (!v || (existing && String(existing[field] ?? '').trim().toUpperCase() === v.toUpperCase())) continue;
            const dup = await runner.query(
                `SELECT mbno FROM member_master WHERE upper(btrim(${field})) = upper($1) AND ($2::text IS NULL OR mbno::text <> $2) LIMIT 1`,
                [v, mbno],
            );
            if (dup?.length) taken.push({ field, label, code: 'FIELD_DUPLICATE', message: `This ${label} is already registered to member ${dup[0].mbno}.` });
        }
        const digits = String(d?.phoneno ?? '').replace(/\D/g, '');
        const oldDigits = String(existing?.phoneno ?? '').replace(/\D/g, '');
        if (digits.length >= 10 && (!existing || digits !== oldDigits)) {
            const dup = await runner.query(
                `SELECT mbno FROM member_master WHERE regexp_replace(COALESCE(phoneno, ''), '\\D', '', 'g') = $1 AND ($2::text IS NULL OR mbno::text <> $2) LIMIT 1`,
                [digits, mbno],
            );
            if (dup?.length) taken.push({ field: 'phoneno', label: 'Phone number', code: 'FIELD_DUPLICATE', message: `This mobile number is already registered to member ${dup[0].mbno}. Two members cannot share one mobile number.` });
        }
        return taken;
    }

    /** ES-1293: saves that arrive together all pass the check above, so it is repeated inside the save's own transaction, one save at a time. */
    private async assertIdentityStillFree(runner: QueryRunner, d: any, existing: any, mbno: string | null): Promise<void> {
        await runner.query(`SELECT pg_advisory_xact_lock(hashtext('member.identity'))`);
        const problems = await this.findTakenIdentity(runner, d, existing, mbno);
        if (problems.length) {
            throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'VALIDATION_FAILED', message: problems.map((p) => p.message), errors: problems });
        }
    }

    /**
     * `beforeUpdate` (member app, "Change my details") runs inside the transaction of an edit, just before the row is written, with the row the
     * edit is based on. When it throws, nothing is saved. The desktop does not pass it.
     */
    async saveMemberMaster(memberData: any, postedBy?: string, beforeUpdate?: (runner: QueryRunner, existing: any) => Promise<void>) {
        if (typeof memberData?.pfno === 'string') memberData.pfno = memberData.pfno.trim(); // spaces never count (ES-652)
        for (const f of ['dor', 'date_of_retirement', 'supanuationdate']) {
            if (MemberCrudService.isPlaceholderDate(memberData?.[f])) memberData[f] = null;
        }
        // ES-309: when an existing member is edited, only changed values are format-checked (see assertMemberFields)
        let existing: any = null;
        if (memberData?.mbno && memberData.mbno !== 'auto' && /^\d+$/.test(String(memberData.mbno).trim())) {
            try {
                existing = (await this.dataSource.query(`SELECT * FROM member_master WHERE mbno = $1`, [String(memberData.mbno).trim()]))?.[0] ?? null;
            } catch { existing = null; }
        }
        this.assertMemberFields(memberData, existing);
        await this.assertMemberRules(memberData, existing, memberData?.mbno && memberData.mbno !== 'auto' ? String(memberData.mbno).trim() : null);
        {
            const isEdit = !!memberData?.mbno && memberData.mbno !== 'auto';
            const newPf = String(memberData?.pfno ?? '').trim();
            const oldPf = String(existing?.pfno ?? '').trim();
            // an edit that leaves the number as it is never fails (members migrated with a shared number stay editable)
            if (!isEdit || newPf !== oldPf) await this.assertPersonalNumberFree(newPf, isEdit ? String(memberData.mbno).trim() : null);
        }
        // Older installs may not have member_master.email yet — add it once (idempotent).
        if (!MemberCrudService.emailColumnReady) {
            await this.dataSource.query(`ALTER TABLE member_master ADD COLUMN IF NOT EXISTS email varchar(100)`);
            MemberCrudService.emailColumnReady = true;
        }
        try {
            // ES-99: date_of_retirement is the single retirement date. Clients may still
            // send it as `dor`; accept either and write the same value to both columns.
            if (memberData.date_of_retirement && !memberData.dor) {
                memberData.dor = memberData.date_of_retirement;
            }
            const dorSent = 'dor' in memberData || 'date_of_retirement' in memberData;
            memberData.dor = memberData.dor || null;
            if (memberData.mbno && memberData.mbno !== 'auto') {
                // Update existing member
                const updateQuery = `
          UPDATE member_master SET
            prefix = $2, f_name = $3, m_name = $4, l_name = $5, sex = $6, desig = $7,
            present_address = $8, permanent_address = $9, wingno = $10, officeno = $11, age = $12,
            dob = $13, dor = $14, date_of_retirement = $14, gross_salary = $15, basic_pay = $16, nominee_name = $17,
            nominee_address = $18, nominee_relation = $19, declare_date = $20, memb_date = $21,
            pfno = $22, flg_insured = $23, insureamt = $24, remarks = $25, dept_name = $26,
            isactive = $27, flg_retire = $28, aadharno = $29, phoneno = $30, pan_no = $31,
            frs_no = $32, fathers_name = $33, branchmsno = $34,
            supanuationdate = $35, compulsory_deposit = $36, share_amount = $37, cast_category = $38,
            date_of_appt = $39, email = $40
          WHERE mbno = $1
          RETURNING *
        `;

                // ES-885: a field the caller did not send keeps its stored value (it used to be overwritten with NULL / 0)
                const m: any = { ...memberData };
                if (existing) {
                    for (const k of Object.keys(existing)) if (m[k] === undefined) m[k] = existing[k];
                    if (!dorSent) m.dor = existing.dor ?? existing.date_of_retirement ?? null;
                    // the Active flag is changed only through Member Status (ES-883)
                    if (existing.isactive !== null && existing.isactive !== undefined && String(existing.isactive).trim() !== '') m.isactive = existing.isactive;
                }
                // ES-1020: the member row and the funds / category rows are one unit
                const updateRunner = this.dataSource.createQueryRunner();
                await updateRunner.connect();
                await updateRunner.startTransaction();
                let updatedRows: any[];
                try {
                await this.assertIdentityStillFree(updateRunner, memberData, existing, String(memberData.mbno).trim());
                await beforeUpdate?.(updateRunner, existing);
                const result = await updateRunner.query(updateQuery, [
                    memberData.mbno, m.prefix, m.f_name, m.m_name,
                    m.l_name, m.sex, m.desig, m.present_address,
                    m.permanent_address, m.wingno, m.officeno, m.age,
                    m.dob, m.dor, 'gross_salary' in m ? m.gross_salary : (existing?.gross_salary ?? 0), m.basic_pay,
                    m.nominee_name, m.nominee_address, m.nominee_relation,
                    m.declare_date, m.memb_date, m.pfno, m.flg_insured,
                    m.insureamt, m.remarks, m.dept_name, m.isactive,
                    m.flg_retire, m.aadharno, m.phoneno, m.pan_no,
                    m.frs_no, m.fathers_name, m.branchmsno,
                    m.supanuationdate || null, m.compulsory_deposit || 0,
                    m.share_amount || 0, m.cast_category || '',
                    // Joining date / email: a caller that does not send them leaves the stored value alone
                    'date_of_appt' in m ? (m.date_of_appt || null) : (existing?.date_of_appt ?? null),
                    'email' in m ? (String(m.email ?? '').trim() || null) : (existing?.email ?? null),
                ]);

                // A pg UPDATE ... RETURNING through TypeORM answers [rows, rowCount]; unwrap it so an update returns the
                // same single row object as a create, and an unknown member number is a 404, not a silent 201. (ES-311)
                updatedRows = Array.isArray(result[0]) ? result[0] : result;
                if (!updatedRows || updatedRows.length === 0) {
                    throw new NotFoundException(`Member ${memberData.mbno} not found`);
                }
                await this.saveFundsAndCategory(updateRunner, String(memberData.mbno).trim(), memberData);
                await updateRunner.commitTransaction();
                AuditLogService.record('MEMBER_UPDATED', String(postedBy ?? 'system'), `Member ${memberData.mbno} updated`, { memberNo: String(memberData.mbno).trim() });
                } catch (e) {
                    if (updateRunner.isTransactionActive) await updateRunner.rollbackTransaction();
                    throw e;
                } finally {
                    await updateRunner.release();
                }
                return updatedRows[0];
            } else {
                // Insert new member - use shared sequence generator
                // The date the screen puts in the greyed Declaration Date box (legacy: the Day-End WORKING date). Day End > Date settings
                // can switch this window to the system date. It is filled only when a nominee is named and no date was given.
                // ES-1111: a new member with no Active flag is Active (a NULL flag hid the member from every dropdown)
                if (memberData.isactive === undefined || memberData.isactive === null || String(memberData.isactive).trim() === '') memberData.isactive = 'Y';
                const workDay = (await resolvePostingDate(this.dataSource, 'MEMBER_MASTER')).date;
                if (String(memberData.nominee_name ?? '').trim() && !String(memberData.declare_date ?? '').trim()) memberData.declare_date = workDay;

                // Wrapped in a transaction (unlike the plain dataSource.query()
                // used everywhere else in this method) because a new member
                // with a Compulsory Deposit amount now ALSO posts a real
                // ledger/cashbook/member_balances entry and starts RD for the
                // current financial year — per the user's explicit request
                // that RD auto-starts at member creation, using whatever
                // amount is in the Compulsory Deposit field. All three writes
                // (member row, CD posting, RD setup) must succeed or fail
                // together — a member should never end up half-created.
                const queryRunner = this.dataSource.createQueryRunner();
                await queryRunner.connect();
                await queryRunner.startTransaction();
                try {
                    await this.assertIdentityStillFree(queryRunner, memberData, null, null);
                    // ES-887: the number is taken inside the transaction, so a failed save hands it back (no gaps)
                    const memberNumber = await this.sequenceGenerator.generateNextMemberNumber(queryRunner);
                    // BUG FIX 2: INSERT was missing aadharno, phoneno, pan_no, frs_no,
                    // fathers_name, branchmsno — all present in the UPDATE path but silently
                    // dropped on new member creation. Added as $31–$36.
                    const insertQuery = `
          INSERT INTO member_master (
            mbno, prefix, f_name, m_name, l_name, sex, desig,
            present_address, permanent_address, wingno, officeno, age,
            dob, dor, date_of_retirement, gross_salary, basic_pay, nominee_name, nominee_address,
            nominee_relation, declare_date, memb_date, pfno, lfno, flg_incometax,
            flg_insured, insureamt, remarks, dept_name, isactive, flg_retire,
            aadharno, phoneno, pan_no, frs_no, fathers_name, branchmsno,
            supanuationdate, compulsory_deposit, share_amount, cast_category,
            date_of_appt, email
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
            $13, $14, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
            $25, $26, $27, $28, $29, $30,
            $31, $32, $33, $34, $35, $36,
            $37, $38, $39, $40,
            $41, $42
          )
          RETURNING *
        `;

                    const result = await queryRunner.query(insertQuery, [
                        memberNumber, memberData.prefix, memberData.f_name, memberData.m_name,
                        memberData.l_name, memberData.sex, memberData.desig, memberData.present_address,
                        memberData.permanent_address, memberData.wingno, memberData.officeno, memberData.age,
                        memberData.dob, memberData.dor, memberData.gross_salary ?? 0, memberData.basic_pay,
                        memberData.nominee_name, memberData.nominee_address, memberData.nominee_relation,
                        memberData.declare_date, memberData.memb_date, memberData.pfno, memberData.lfno,
                        memberData.flg_incometax, memberData.flg_insured, memberData.insureamt,
                        memberData.remarks, memberData.dept_name, memberData.isactive, memberData.flg_retire,
                        memberData.aadharno || '', memberData.phoneno || '', memberData.pan_no || '',
                        memberData.frs_no || '', memberData.fathers_name || '', memberData.branchmsno || '',
                        memberData.supanuationdate || null, memberData.compulsory_deposit || 0,
                        memberData.share_amount || 0, memberData.cast_category || '',
                        memberData.date_of_appt || null,
                        String(memberData.email ?? '').trim() || null,
                    ]);

                    await this.saveFundsAndCategory(queryRunner, memberNumber, memberData);
                    const compulsoryDeposit = Number(memberData.compulsory_deposit) || 0;
                    // RD always starts with the member (no opt-out): the Compulsory Deposit amount is
                    // the monthly RD amount from the joining month.
                    if (compulsoryDeposit > 0) {
                        await this.postInitialCompulsoryDeposit(
                            queryRunner, memberNumber, compulsoryDeposit, postedBy || 'system', workDay,
                        );
                        await this.setupInitialRd(
                            queryRunner, memberNumber, compulsoryDeposit, postedBy || 'system', workDay,
                        );
                    }

                    // ES-874: the share amount typed at signup is real money received: CR share capital L1001 / DR cash,
                    // with a voucher, a cash-book line and the member's share balance. Done only here, in the insert of
                    // a NEW member and in the same transaction, never on an edit, so it cannot be posted twice; later
                    // share contributions (payroll / vouchers) simply add on top of this opening amount.
                    const shareAtJoining = Math.round((Number(memberData.share_amount) || 0) * 100) / 100;
                    if (shareAtJoining > 0) {
                        await this.postInitialShare(queryRunner, memberNumber, shareAtJoining, postedBy || 'system', workDay);
                    }

                    // FRS (MD) eligibility: a member who JOINS at age 50 or
                    // above is not eligible for the regular FRS contribution
                    // — only a nominal ₹2 is deducted instead. This is fixed
                    // at membership time based on age-at-joining, not
                    // re-evaluated later as an existing member ages past 50.
                    if (memberData.dob) {
                        const membershipDate = memberData.memb_date ? new Date(memberData.memb_date) : new Date();
                        const ageAtJoining = MemberValidationUtil.ageAtDate(new Date(memberData.dob), membershipDate);
                        if (ageAtJoining >= 50) {
                            await this.setFrsRestrictedAmount(queryRunner, memberNumber);
                        }
                    }

                    await queryRunner.commitTransaction();
                    AuditLogService.record('MEMBER_CREATED', String(postedBy ?? 'system'), `Member ${memberNumber} created`, { memberNo: String(memberNumber) });
                    // Return raw row — TransformInterceptor handles the { success, data } envelope
                    return result[0];
                } catch (error) {
                    await queryRunner.rollbackTransaction();
                    throw error;
                } finally {
                    await queryRunner.release();
                }
            }
        } catch (error) {
            // ES-652: two saves at the same moment: the database refuses the second one; show the same friendly message
            if (/MEMBER_NUMBER_EXISTS/.test(String((error as any)?.message ?? ''))) {
                throw new ConflictException('This member number was just taken by another member. Please save again to get the next number.');
            }
            if ((error as any)?.code === '23505' || /PERSONAL_NUMBER_EXISTS/.test(String((error as any)?.message ?? ''))) {
                throw new ConflictException(MemberCrudService.PERSONAL_NUMBER_TAKEN);
            }
            logCaught(this.logger, 'Error saving member master', error);
            throw error;
        }
    }

    /**
     * Posts a NEW member's initial Compulsory Deposit as real money — ledger
     * entry (crediting L1004, the same GL head the RD system uses, since RD
     * and CD are the same product in this society), a cashbook entry (cash
     * received), and the member_balances running total. Previously this
     * field only ever wrote a number into member_master.compulsory_deposit
     * with no other effect at all — no ledger posting, no balance anywhere
     * else in the app that reads a member's real CD balance ever reflected
     * it. Runs on the caller's transaction (queryRunner) so it commits or
     * rolls back together with the member row itself.
     */
    private async postInitialCompulsoryDeposit(
        queryRunner: QueryRunner,
        mbno: string,
        amount: number,
        username: string,
        postingDate: string,
    ): Promise<void> {
        // ES-573: the starting amount is cash received, booked the same way as every other RD/CD receipt: a CD voucher,
        // both ledger legs (CR RD/CD L1004, DR cash), the transaction rows, a cash-book line carrying the voucher number
        // and user, and the member's balance. Cash is assumed because the form has no mode-of-payment field.
        // The voucher number comes from the shared generator (voucherNumber is not a plain integer column).
        const voucherNo = await this.sequenceGenerator.getNextVoucherNumber();
        const today = postingDate; // the working date (or the system date when Day End > Date settings says so)
        await postRdCdReceipt(queryRunner, {
            mbno, amount, date: today, voucherNo,
            text: 'Initial RD/CD deposit - new member',
            description: 'Initial RD/CD deposit - New Member',
            remarks: 'NEW_MEMBER_CD', username,
            createBalanceIfMissing: true,
        });
    }

    /** ES-874: books the share capital paid at joining (CR L1001 SHR / DR A1001 cash) on the caller's transaction. */
    private async postInitialShare(qr: QueryRunner, mbno: string, amount: number, username: string, date: string): Promise<void> {
        await assertPostingDateOpen(qr, date);
        const voucherNo = await this.sequenceGenerator.getNextVoucherNumber();
        const text = 'Share capital at joining - new member';
        await lockNextId(qr, 'vouchers', 'id');
        const vid = Number((await qr.query(`SELECT COALESCE(MAX(id), 0) + 1 AS n FROM vouchers`))[0].n);
        await qr.query(
            `INSERT INTO vouchers (id, "voucherNumber", "voucherDate", "voucherType", "totalAmount", description, "memberId", "payeeName", status, remarks, "createdAt")
             VALUES ($1, $2, $3::date, 'RECEIPT', $4, $5, $6, '', 'POSTED', 'NEW_MEMBER_SHARE', NOW())`,
            [vid, voucherNo, date, amount, text, mbno],
        );
        await lockNextId(qr, 'ledger', 'ledgerid');
        let ledgerId = Number((await qr.query(`SELECT COALESCE(MAX(ledgerid), 0) + 1 AS n FROM ledger`))[0].n);
        let transNo = Number((await qr.query(`SELECT COALESCE(MAX(trans_no), 0) + 1 AS n FROM ledger`))[0].n);
        const upd = await qr.query(
            `UPDATE member_balances SET shares = COALESCE(shares, 0) + $1 WHERE mbno::numeric = $2::numeric RETURNING shares::float AS balance`,
            [amount, mbno],
        );
        const rows: any[] = Array.isArray(upd?.[0]) ? upd[0] : upd;
        let balance = Number(rows?.[0]?.balance);
        if (!rows || rows.length === 0) {
            await qr.query(`INSERT INTO member_balances (mbno, shares) VALUES ($1, $2)`, [mbno, amount]);
            balance = amount;
        }
        const legs: Array<[string, string, string, number]> = [
            ['L1001', 'CR', 'SHR', balance],
            ['A1001', 'DR', 'CINH', 0],
        ];
        for (const [code, dir, accType, plBal] of legs) {
            await qr.query(
                `INSERT INTO ledger (trans_no, trans_date, trans_type, code, mbno, acc_no, acc_type, trans_amt, receipt_vchr_no, vchr_type,
                                     modeofpay, pl_balance, narration, username, ledgerid)
                 VALUES ($1, $2::date, $3, $4, $5, 0, $6, $7, $8, 'R', 'C', $9, $10, $11, $12)`,
                [transNo++, date, dir, code, mbno, accType, amount, voucherNo, plBal, text, username, ledgerId++],
            );
        }
        await lockNextId(qr, 'transactions', 'trans_no');
        let tNo = Number((await qr.query(`SELECT COALESCE(MAX(trans_no), 0) + 1 AS n FROM transactions`))[0].n);
        for (const [type, code, accType] of [['R', 'L1001', 'SHR'], ['DR', 'A1001', 'CINH']] as Array<[string, string, string]>) {
            await qr.query(
                `INSERT INTO transactions (trans_no, trans_type, trans_date, mbno, trans_amt, receipt_vchr_no, vchr_type, modeofpay,
                                           pass_flag, cashier_flag, narration, code, username, acc_type, cheq_amt)
                 VALUES ($1, $2, $3::date, $4, $5, $6, 'R', 'C', 'Y', 'Y', $7, $8, $9, $10, 0)`,
                [tNo++, type, date, mbno, amount, voucherNo, text, code, username, accType],
            );
        }
        await qr.query(
            `INSERT INTO tblcashbook (headcode, headname, rcash, rtransfer, pcash, ptransfer, trans_date, voucher_no, username)
             VALUES ('L1001', $1, $2, 0, 0, 0, $3::date, $4, $5)`,
            [text, amount, date, voucherNo, username],
        );
    }

    /** Locks a member's FRS/MD monthly contribution (fundsmaster.mdamt) to
     *  the ₹2 nominal amount for members who joined at age 50+. fundsmaster
     *  has no unique constraint on mbno (confirmed live), so this uses the
     *  same UPDATE-then-INSERT-if-absent pattern as postInitialCompulsoryDeposit
     *  rather than an ON CONFLICT upsert. */
    private async setFrsRestrictedAmount(queryRunner: QueryRunner, mbno: string): Promise<void> {
        const updated = await queryRunner.query(
            `UPDATE fundsmaster SET mdamt = 2 WHERE mbno = $1 RETURNING mbno`,
            [mbno],
        );
        const updatedRows = Array.isArray(updated[0]) ? updated[0] : updated; // [rows, count] shape
        if (updatedRows.length === 0) {
            await queryRunner.query(
                `INSERT INTO fundsmaster (mbno, mdamt) VALUES ($1, 2)`,
                [mbno],
            );
        }
    }

    /** Starts RD for a new member using the Compulsory Deposit amount as
     *  their monthly RD contribution for the current financial year — per
     *  the user's explicit request that RD auto-starts at member creation
     *  rather than needing a separate visit to RD Member Setup. Silently
     *  does nothing if there's no financial year currently active (should
     *  not happen in practice, but must never block member creation). */
    private async setupInitialRd(queryRunner: QueryRunner, mbno: string, monthlyAmount: number, username: string, onDate: string): Promise<void> {
        const yearRows = await queryRunner.query(
            `SELECT yearcode FROM yearend WHERE start_date <= $1::date AND end_date >= $1::date LIMIT 1`, [onDate],
        );
        if (!yearRows[0]) return;
        await this.rdMemberConfig.setMonthlyAmount(
            mbno, Number(yearRows[0].yearcode), monthlyAmount, username, undefined, queryRunner,
        );
    }
}
