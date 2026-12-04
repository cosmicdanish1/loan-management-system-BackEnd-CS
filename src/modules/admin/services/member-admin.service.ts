import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BankMember } from '../entities/member.entity';

@Injectable()
export class MemberAdminService {
    constructor(
        @InjectRepository(BankMember)
        private readonly memberRepository: Repository<BankMember>,
    ) { }

    /**
     * Read-only lookup of a member by member number in member_master, where the real members live (the same table
     * GET /members/{id} reads). The old lookup read the unrelated bankmas table, so it said "not found" for every
     * real member. The answer keeps the same field names (memberNo, name, officeId, mobileNo, email).
     */
    async findInMaster(memberNo: string | number): Promise<{ memberNo: number; name: string; officeId: string | null; mobileNo: string | null; email: string | null }> {
        const text = String(memberNo).trim();
        if (!/^[0-9]{1,12}$/.test(text)) throw new BadRequestException('Member number must be a number');
        const rows = await this.memberRepository.manager.query(
            `SELECT mbno, TRIM(COALESCE(f_name,'') || ' ' || COALESCE(m_name,'') || ' ' || COALESCE(l_name,'')) AS name,
                    officeno, phoneno, email
               FROM member_master WHERE mbno = $1::numeric LIMIT 1`,
            [text],
        );
        if (!rows || rows.length === 0) throw new NotFoundException(`Member ${text} not found`);
        const r = rows[0];
        return {
            memberNo: Number(r.mbno),
            name: r.name,
            officeId: r.officeno === null || r.officeno === undefined ? null : String(r.officeno).trim(),
            mobileNo: r.phoneno ?? null,
            email: r.email ?? null,
        };
    }

    async findOne(memberNo: number): Promise<BankMember> {
        const member = await this.memberRepository.findOne({ where: { memberNo } });
        if (!member) {
            throw new NotFoundException(`Member with ID ${memberNo} not found`);
        }
        return member;
    }

    async updateOffice(memberNo: number, newOfficeId: string): Promise<BankMember> {
        const member = await this.findOne(memberNo);
        member.officeId = newOfficeId;
        return this.memberRepository.save(member);
    }
}
