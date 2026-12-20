import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { logChange } from '../../../common/logging/log-change';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { CertificateTemplate, CertificateField } from '../entities';
import { CreateCertificateTemplateDto, UpdateCertificateTemplateDto } from '../dto';

@Injectable()
export class CertificateTemplateService {
    private readonly logger = new Logger(CertificateTemplateService.name);
    constructor(
        @InjectRepository(CertificateTemplate)
        private readonly templateRepository: Repository<CertificateTemplate>,
        @InjectRepository(CertificateField)
        private readonly fieldRepository: Repository<CertificateField>,
        private readonly dataSource: DataSource,
    ) { }

    async findAll(): Promise<CertificateTemplate[]> {
        return this.templateRepository.find({
            relations: ['fields'],
            order: { templateName: 'ASC' },
        });
    }

    // ES-928: inside a transaction the read must use the transaction's own manager, or it cannot see the uncommitted row (404)
    async findOne(id: number, manager?: import('typeorm').EntityManager): Promise<CertificateTemplate> {
        const repo = manager ? manager.getRepository(CertificateTemplate) : this.templateRepository;
        const template = await repo.findOne({
            where: { id },
            relations: ['fields'],
        });

        if (!template) {
            throw new NotFoundException(`Certificate template with ID ${id} not found`);
        }

        return template;
    }

    async findByName(name: string): Promise<CertificateTemplate> {
        const template = await this.templateRepository.findOne({
            where: { templateName: name },
            relations: ['fields'],
        });

        if (!template) {
            throw new NotFoundException(`Certificate template with name ${name} not found`);
        }

        return template;
    }

    async findDefaultByAccountType(accountType: string): Promise<CertificateTemplate> {
        const template = await this.templateRepository.findOne({
            where: { accountType, isDefault: true },
            relations: ['fields'],
        });

        if (!template) {
            // Fallback to the first one available for this type if no default is marked
            const fallback = await this.templateRepository.findOne({
                where: { accountType },
                relations: ['fields'],
                order: { createdAt: 'ASC' },
            });

            if (!fallback) {
                throw new NotFoundException(`No certificate templates found for account type ${accountType}`);
            }
            return fallback;
        }

        return template;
    }

    async create(dto: CreateCertificateTemplateDto): Promise<CertificateTemplate> {
        const out = await this.dataSource.transaction(async (manager) => {
            // If marked as default, unset other defaults for same account type
            if (dto.isDefault) {
                await manager.update(CertificateTemplate,
                    { accountType: dto.accountType, isDefault: true },
                    { isDefault: false }
                );
            }

            const template = manager.create(CertificateTemplate, {
                templateName: dto.templateName,
                accountType: dto.accountType,
                isDefault: dto.isDefault,
            });

            const savedTemplate = await manager.save(template);

            const fields = dto.fields.map(f => manager.create(CertificateField, {
                ...f,
                templateId: savedTemplate.id
            }));

            await manager.save(fields);

            return this.findOne(savedTemplate.id, manager);
        });
        logChange(this.logger, `Certificate template ${out.id} "${out.templateName}" created`);
        return out;
    }

    async update(id: number, dto: UpdateCertificateTemplateDto): Promise<CertificateTemplate> {
        const out = await this.dataSource.transaction(async (manager) => {
            const existing = await this.findOne(id, manager);

            // If marked as default, unset other defaults for same account type
            if (dto.isDefault && !existing.isDefault) {
                await manager.update(CertificateTemplate,
                    { accountType: dto.accountType, isDefault: true },
                    { isDefault: false }
                );
            }

            // Update basic info
            await manager.update(CertificateTemplate, id, {
                templateName: dto.templateName,
                accountType: dto.accountType,
                isDefault: dto.isDefault,
            });

            // Simple strategy for fields: Remove all and re-add 
            // (Better for mapping dynamic UI grids where keys might change order)
            await manager.delete(CertificateField, { templateId: id });

            const newFields = dto.fields.map(f => manager.create(CertificateField, {
                ...f,
                id: undefined, // Don't use old IDs
                templateId: id
            }));

            await manager.save(newFields);

            return this.findOne(id, manager);
        });
        logChange(this.logger, `Certificate template ${id} changed`);
        return out;
    }

    async remove(id: number): Promise<void> {
        const result = await this.templateRepository.delete(id);
        if (result.affected === 0) {
            throw new NotFoundException(`Certificate template with ID ${id} not found`);
        }
        logChange(this.logger, `Certificate template ${id} deleted`);
    }
}
