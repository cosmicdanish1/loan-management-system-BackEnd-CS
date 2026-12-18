import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditLogService } from '../../../common/logging/audit.service';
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

    /**
     * ES-900: the transfer writes member_master (where the real members live). It used to update the empty bankmas table,
     * so every transfer answered "Member not found". The office must exist in division_master; the wing is kept when the
     * new office has the member's current wing, otherwise it is the office's only wing (a choice is refused when there are several).
     */
    async updateOffice(memberNo: number, newOfficeId: string): Promise<{ success: boolean; memberNo: number; officeId: string; wingNo: number | null; previousOfficeId: string | null }> {
        const office = Number(newOfficeId);
        if (!Number.isInteger(office) || office <= 0) throw new BadRequestException('newOfficeId must be a valid office number');
        const result = await this.memberRepository.manager.transaction(async (em) => {
            const mem = await em.query(`SELECT mbno, officeno, wingno FROM member_master WHERE mbno = $1::numeric FOR UPDATE`, [memberNo]);
            if (mem.length === 0) throw new NotFoundException(`Member with ID ${memberNo} not found`);
            if (mem.length > 1) throw new BadRequestException(`Member number ${memberNo} is held by more than one row; fix the duplicate first.`);
            const wings = await em.query(`SELECT DISTINCT wingno FROM division_master WHERE officeno = $1 ORDER BY wingno`, [office]);
            if (wings.length === 0) throw new BadRequestException(`Office ${office} does not exist.`);
            const current = mem[0].wingno === null || mem[0].wingno === undefined ? null : Number(mem[0].wingno);
            const wingNos: number[] = wings.map((w: any) => Number(w.wingno));
            let wing: number;
            if (current !== null && wingNos.includes(current)) wing = current;
            else if (wingNos.length === 1) wing = wingNos[0];
            else throw new BadRequestException(`Office ${office} belongs to several wings (${wingNos.join(', ')}) and none is the member's current wing. Change the member's wing first.`);
            await em.query(`UPDATE member_master SET officeno = $2, wingno = $3 WHERE mbno = $1::numeric`, [memberNo, office, wing]);
            return {
                success: true,
                memberNo,
                officeId: String(office),
                wingNo: wing,
                previousOfficeId: mem[0].officeno === null || mem[0].officeno === undefined ? null : String(mem[0].officeno).trim(),
            };
        });
        AuditLogService.record('MEMBER_OFFICE_CHANGED', 'system', `Office changed from ${result.previousOfficeId ?? 'none'} to ${result.officeId}`, { memberNo: String(memberNo) });
        return result;
    }
}
