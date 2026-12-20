import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CastCategory } from '../entities/cast-category.entity';
import { logChange } from '../../../common/logging/log-change';
import { CreateCastCategoryDto, UpdateCastCategoryDto } from '../dto/cast-category.dto';

@Injectable()
export class CastCategoryService {
    private readonly logger = new Logger(CastCategoryService.name);
    constructor(
        @InjectRepository(CastCategory)
        private castCategoryRepository: Repository<CastCategory>,
    ) { }

    async create(createCastCategoryDto: CreateCastCategoryDto): Promise<CastCategory> {
        // save() on an existing primary key silently overwrites that category; creating must never do that (ES-299)
        if (createCastCategoryDto.id !== undefined && await this.castCategoryRepository.findOne({ where: { id: createCastCategoryDto.id } })) {
            throw new ConflictException(`Cast category ${createCastCategoryDto.id} already exists. Use update to change it.`);
        }
        const castCategory = this.castCategoryRepository.create(createCastCategoryDto);
        const saved = await this.castCategoryRepository.save(castCategory);
        logChange(this.logger, `Cast category ${saved.id} "${saved.name}" created`);
        return saved;
    }

    async findAll(): Promise<CastCategory[]> {
        return this.castCategoryRepository.find({
            order: {
                id: 'ASC',
            },
        });
    }

    async findOne(id: number): Promise<CastCategory> {
        const castCategory = await this.castCategoryRepository.findOne({ where: { id } });
        if (!castCategory) {
            throw new NotFoundException(`Cast Category with ID ${id} not found`);
        }
        return castCategory;
    }

    async update(id: number, updateCastCategoryDto: UpdateCastCategoryDto): Promise<CastCategory> {
        // ES-764: an update that sends nothing to change is a mistake, not a success
        if (updateCastCategoryDto?.name === undefined) throw new BadRequestException('Send at least one field to change');
        const castCategory = await this.findOne(id);
        Object.assign(castCategory, updateCastCategoryDto);
        const saved = await this.castCategoryRepository.save(castCategory);
        logChange(this.logger, `Cast category ${id} changed to "${saved.name}"`);
        return saved;
    }

    async remove(id: number): Promise<void> {
        const category = await this.castCategoryRepository.findOne({ where: { id } });
        if (!category) {
            throw new NotFoundException(`Cast Category with ID ${id} not found`);
        }
        // ES-1009: members store the category NAME, so a category that members still use cannot be deleted
        // (offices, wings and designations already refuse this).
        const used = await this.castCategoryRepository.manager.query(
            `SELECT COUNT(*)::int AS n FROM member_master WHERE upper(trim(cast_category)) = upper(trim($1))`,
            [category.name],
        );
        if (Number(used[0]?.n) > 0) {
            throw new ConflictException(`Cast category "${category.name}" cannot be deleted: ${used[0].n} member(s) use it.`);
        }
        const result = await this.castCategoryRepository.delete(id);
        if (result.affected === 0) {
            throw new NotFoundException(`Cast Category with ID ${id} not found`);
        }
        logChange(this.logger, `Cast category ${id} "${category.name}" deleted`);
    }
}
