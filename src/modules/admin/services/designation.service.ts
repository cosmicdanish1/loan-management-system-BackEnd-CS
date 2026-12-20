import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Designation } from '../entities/designation.entity';
import { logChange } from '../../../common/logging/log-change';
import { CreateDesignationDto, UpdateDesignationDto } from '../dto/designation.dto';

@Injectable()
export class DesignationService {
    private readonly logger = new Logger(DesignationService.name);
    constructor(
        @InjectRepository(Designation)
        private designationRepository: Repository<Designation>,
        private readonly dataSource: DataSource,
    ) { }

    async create(createDesignationDto: CreateDesignationDto): Promise<Designation> {
        createDesignationDto.code = String(createDesignationDto.code ?? '').trim();
        createDesignationDto.name = String(createDesignationDto.name ?? '').trim();
        // save() on an existing primary key silently overwrites that designation; creating must never do that (ES-299)
        if (await this.designationRepository.findOne({ where: { code: createDesignationDto.code } })) {
            throw new ConflictException(`Designation ${createDesignationDto.code} already exists. Use update to change it.`);
        }
        // ES-1136: 'RR9D' and 'rr9d' are the same designation
        const sameCode = (await this.designationRepository.find()).find((d) => String(d.code ?? '').trim().toUpperCase() === createDesignationDto.code.toUpperCase());
        if (sameCode) throw new ConflictException(`Designation ${String(sameCode.code).trim()} already exists (a code that differs only in capital letters is the same code).`);
        const designation = this.designationRepository.create(createDesignationDto);
        const saved = await this.designationRepository.save(designation);
        logChange(this.logger, `Designation ${createDesignationDto.code} created`);
        return saved;
    }

    /** All designations with how many members hold each (members store the designation text, which is the code). */
    async findAll(): Promise<Array<Designation & { memberCount: number }>> {
        const rows = await this.designationRepository.find({ order: { code: 'ASC' } });
        const counts = await this.dataSource.query(
            `SELECT upper(btrim(desig)) AS k, COUNT(*)::int AS n FROM member_master WHERE desig IS NOT NULL AND btrim(desig) <> '' GROUP BY 1`,
        );
        const by = new Map<string, number>(counts.map((c: any) => [String(c.k), Number(c.n)]));
        return rows.map((d) => {
            const c = String(d.code).trim().toUpperCase();
            const n = String(d.name).trim().toUpperCase();
            return { ...d, memberCount: (by.get(c) ?? 0) + (n !== c ? (by.get(n) ?? 0) : 0) };
        });
    }

    async findOne(code: string): Promise<Designation> {
        const designation = await this.designationRepository.findOne({ where: { code } });
        if (!designation) {
            throw new NotFoundException(`Designation with code ${code} not found`);
        }
        return designation;
    }

    async update(code: string, updateDesignationDto: UpdateDesignationDto): Promise<Designation> {
        const designation = await this.findOne(code);
        Object.assign(designation, updateDesignationDto);
        const saved = await this.designationRepository.save(designation);
        logChange(this.logger, `Designation ${code} changed`);
        return saved;
    }

    async remove(code: string): Promise<void> {
        // A designation that members still hold cannot be deleted (same rule as offices and wings, ES-326)
        const row = await this.designationRepository.findOne({ where: { code } });
        const used = await this.dataSource.query(
            `SELECT COUNT(*)::int AS n FROM member_master WHERE upper(btrim(desig)) IN (upper(btrim($1)), upper(btrim($2)))`,
            [code, row?.name ?? code],
        );
        if (Number(used[0]?.n) > 0) {
            throw new ConflictException(`Designation ${code} cannot be deleted: ${used[0].n} member(s) hold it.`);
        }
        const result = await this.designationRepository.delete(code);
        if (result.affected === 0) {
            throw new NotFoundException(`Designation with code ${code} not found`);
        }
        logChange(this.logger, `Designation ${code} deleted`);
    }
}
