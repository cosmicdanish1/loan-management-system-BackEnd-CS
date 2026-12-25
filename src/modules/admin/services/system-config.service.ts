import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { describeRuleChanges, numericRuleProblem } from '../../shared/utils/business-rule-limits';
import { AuditLogService } from '../../../common/logging/audit.service';
import { Repository, FindManyOptions, Like } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  SystemConfig,
  ConfigCategory,
  ConfigDataType,
} from '../entities/system-config.entity';
import {
  InterestRate,
  InterestRateType,
} from '../entities/interest-rate.entity';
import {
  DepositSlab,
  DepositSlabType,
} from '../entities/deposit-slab.entity';
import {
  CreateSystemConfigDto,
  UpdateSystemConfigDto,
  SystemConfigResponseDto,
  CreateInterestRateDto,
  UpdateInterestRateDto,
  InterestRateResponseDto,
  CreateDepositSlabDto,
  UpdateDepositSlabDto,
  DepositSlabResponseDto,
} from '../dto';

@Injectable()
export class SystemConfigService {
  constructor(
    @InjectRepository(SystemConfig)
    private systemConfigRepository: Repository<SystemConfig>,
    @InjectRepository(InterestRate)
    private interestRateRepository: Repository<InterestRate>,
    @InjectRepository(DepositSlab)
    private depositSlabRepository: Repository<DepositSlab>,
  ) { }

  // System Configuration Methods
  async createSystemConfig(createDto: CreateSystemConfigDto): Promise<SystemConfigResponseDto> {
    // Check if key already exists
    const existingConfig = await this.systemConfigRepository.findOne({
      where: { key: createDto.key },
    });

    if (existingConfig) {
      throw new ConflictException('Configuration key already exists');
    }

    // Validate the value based on data type
    this.validateConfigValue(createDto.value, createDto.dataType, createDto.validationRules);

    const config = this.systemConfigRepository.create(createDto);
    const savedConfig = await this.systemConfigRepository.save(config);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Setting ${savedConfig.key} created`);

    return this.mapConfigToResponseDto(savedConfig);
  }

  async findAllSystemConfigs(
    category?: ConfigCategory,
    isActive?: boolean,
  ): Promise<SystemConfigResponseDto[]> {
    const options: FindManyOptions<SystemConfig> = {
      order: { category: 'ASC', key: 'ASC' },
    };

    const where: any = {};
    if (category) where.category = category;
    if (isActive !== undefined) where.isActive = isActive;

    if (Object.keys(where).length > 0) {
      options.where = where;
    }

    const configs = await this.systemConfigRepository.find(options);
    return configs.map(config => this.mapConfigToResponseDto(config));
  }

  async findSystemConfigById(id: number): Promise<SystemConfigResponseDto> {
    const config = await this.systemConfigRepository.findOne({
      where: { id },
    });

    if (!config) {
      throw new NotFoundException('Configuration not found');
    }

    return this.mapConfigToResponseDto(config);
  }

  async findSystemConfigByKey(key: string): Promise<SystemConfigResponseDto> {
    const config = await this.systemConfigRepository.findOne({
      where: { key },
    });

    if (!config) {
      throw new NotFoundException('Configuration not found');
    }

    return this.mapConfigToResponseDto(config);
  }

  async updateSystemConfig(
    id: number,
    updateDto: UpdateSystemConfigDto,
  ): Promise<SystemConfigResponseDto> {
    // ES-764: an update that names no field changed nothing but answered success
    if (!updateDto || Object.values(updateDto).every((v) => v === undefined)) {
      throw new BadRequestException('Send at least one field to change');
    }
    const config = await this.systemConfigRepository.findOne({
      where: { id },
    });

    if (!config) {
      throw new NotFoundException('Configuration not found');
    }

    if (config.isReadonly) {
      throw new BadRequestException('Cannot update read-only configuration');
    }

    // Validate the value if being updated
    if (updateDto.value !== undefined) {
      const dataType = updateDto.dataType || config.dataType;
      const validationRules = updateDto.validationRules || config.validationRules;
      this.validateConfigValue(updateDto.value, dataType, validationRules);
    }

    Object.assign(config, updateDto);
    const updatedConfig = await this.systemConfigRepository.save(config);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Setting ${updatedConfig.key} changed`);

    return this.mapConfigToResponseDto(updatedConfig);
  }

  async deleteSystemConfig(id: number): Promise<{ message: string }> {
    const config = await this.systemConfigRepository.findOne({
      where: { id },
    });

    if (!config) {
      throw new NotFoundException('Configuration not found');
    }

    if (config.isReadonly) {
      throw new BadRequestException('Cannot delete read-only configuration');
    }

    await this.systemConfigRepository.remove(config);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Setting ${config.key} deleted`);
    return { message: 'Configuration deleted successfully' };
  }

  async getConfigValue(key: string): Promise<any> {
    const config = await this.systemConfigRepository.findOne({
      where: { key, isActive: true },
    });

    if (!config) {
      throw new NotFoundException(`Configuration '${key}' not found`);
    }

    return config.getTypedValue();
  }

  async setConfigValue(key: string, value: any): Promise<SystemConfigResponseDto> {
    const config = await this.systemConfigRepository.findOne({
      where: { key },
    });

    if (!config) {
      throw new NotFoundException(`Configuration '${key}' not found`);
    }

    if (config.isReadonly) {
      throw new BadRequestException('Cannot update read-only configuration');
    }

    // Same checks as create / update: type (text is not a number) and the setting's own min / max (ES-293)
    this.validateConfigValue(this.valueToText(value, config.dataType), config.dataType, config.validationRules);
    this.assertRuleLimits(key, value, config.dataType);
    const old = config.value;
    config.setTypedValue(value);
    const updatedConfig = await this.systemConfigRepository.save(config);
    const changes = describeRuleChanges({ [key]: old }, { [key]: updatedConfig.value });
    if (changes.length) AuditLogService.record('CONFIG_CHANGED', 'system', `Setting changed: ${changes[0]}`);

    return this.mapConfigToResponseDto(updatedConfig);
  }

  async getBusinessRules(): Promise<any> {
    const rules = await this.systemConfigRepository.find({
      where: [
        { key: Like('RULE_%'), isActive: true },
        { key: Like('SYS_%'), isActive: true },
      ],
    });

    const result: any = {};
    rules.forEach(rule => {
      result[rule.key] = rule.getTypedValue();
    });
    return result;
  }

  /** Business-rule keys the rules screen reads (see getBusinessRules): only these may be created from a request. */
  private static readonly RULE_KEY = /^(RULE|SYS)_[A-Z0-9_]{1,80}$/;

  async bulkUpdateBusinessRules(rules: Record<string, any>): Promise<void> {
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
      throw new BadRequestException('rules must be an object of rule keys and values');
    }
    const entries = Object.entries(rules);

    const changes: string[] = [];
    // Validate everything first so a bad value never leaves the rules half-updated (ES-293 / ES-356).
    const plan: Array<{ key: string; value: any; config: SystemConfig | null }> = [];
    for (const [key, value] of entries) {
      const config = await this.systemConfigRepository.findOne({ where: { key } });
      if (!config) {
        if (!SystemConfigService.RULE_KEY.test(key)) throw new BadRequestException(`Unknown rule '${key}'`);
        if (value !== null && typeof value === 'object') throw new BadRequestException(`Rule '${key}' needs a plain value`);
      } else if (!config.isReadonly) {
        try {
          this.validateConfigValue(this.valueToText(value, config.dataType), config.dataType, config.validationRules);
          this.assertRuleLimits(key, value, config.dataType);
        } catch (e) {
          if (e instanceof BadRequestException) throw new BadRequestException(`Rule '${key}': ${(e.getResponse() as any)?.message ?? e.message}`);
          throw e;
        }
      }
      plan.push({ key, value, config });
    }

    for (const { key, value, config: existing } of plan) {
      let config = existing;

      if (!config) {
        const dataType =
          typeof value === 'boolean'
            ? ConfigDataType.BOOLEAN
            : value !== '' && !isNaN(Number(value))
              ? ConfigDataType.NUMBER
              : ConfigDataType.STRING;
        config = this.systemConfigRepository.create({
          key,
          name: key.replace(/_/g, ' ').toLowerCase(),
          value: String(value),
          dataType,
          category: ConfigCategory.BUSINESS_RULES,
          isActive: true,
          isReadonly: false,
        });
        await this.systemConfigRepository.save(config);
        changes.push(...describeRuleChanges({}, { [key]: config.value }));
      } else if (!config.isReadonly) {
        const old = config.value;
        config.setTypedValue(value);
        await this.systemConfigRepository.save(config);
        changes.push(...describeRuleChanges({ [key]: old }, { [key]: config.value }));
      }
    }
    // ES-356: who changed which rule, from what to what ('system' becomes the signed-in user of the request)
    if (changes.length) AuditLogService.record('CONFIG_CHANGED', 'system', `Business rules changed: ${changes.join('; ')}`);
  }

  /** ES-356: the common limits of a business rule (a rate is 0 to 100 and so on), next to the rule's own min / max. */
  private assertRuleLimits(key: string, value: any, dataType: ConfigDataType): void {
    if (!key.startsWith('RULE_') || (dataType !== ConfigDataType.NUMBER && dataType !== ConfigDataType.PERCENTAGE)) return;
    const problem = numericRuleProblem(key, value);
    if (problem) throw new BadRequestException(`Value ${problem}`);
  }

  /** ES-305: cross-field checks the DTO decorators cannot express (min above max, end date before start date). */
  private assertRanges(d: { minAmount?: number; maxAmount?: number; minTenure?: number; maxTenure?: number; effectiveFrom?: any; effectiveTo?: any }): void {
    if (d.minAmount != null && d.maxAmount != null && Number(d.minAmount) > Number(d.maxAmount)) {
      throw new BadRequestException('Minimum amount cannot be greater than maximum amount');
    }
    if (d.minTenure != null && d.maxTenure != null && Number(d.minTenure) > Number(d.maxTenure)) {
      throw new BadRequestException('Minimum tenure cannot be greater than maximum tenure');
    }
    if (d.effectiveFrom && d.effectiveTo && new Date(d.effectiveTo) < new Date(d.effectiveFrom)) {
      throw new BadRequestException('Effective-to date cannot be before the effective-from date');
    }
  }

  // Interest Rate Methods
  async createInterestRate(createDto: CreateInterestRateDto): Promise<InterestRateResponseDto> {
    this.assertRanges(createDto);
    const interestRate = this.interestRateRepository.create({
      ...createDto,
      effectiveFrom: new Date(createDto.effectiveFrom),
      effectiveTo: createDto.effectiveTo ? new Date(createDto.effectiveTo) : null,
    });

    const savedRate = await this.interestRateRepository.save(interestRate);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Interest rate ${savedRate.id} created`);
    return savedRate;
  }

  async findAllInterestRates(
    type?: InterestRateType,
    isActive?: boolean,
  ): Promise<InterestRateResponseDto[]> {
    const options: FindManyOptions<InterestRate> = {
      order: { type: 'ASC', effectiveFrom: 'DESC' },
    };

    const where: any = {};
    if (type) where.type = type;
    if (isActive !== undefined) where.isActive = isActive;

    if (Object.keys(where).length > 0) {
      options.where = where;
    }

    return this.interestRateRepository.find(options);
  }

  async findInterestRateById(id: number): Promise<InterestRateResponseDto> {
    const rate = await this.interestRateRepository.findOne({
      where: { id },
    });

    if (!rate) {
      throw new NotFoundException('Interest rate not found');
    }

    return rate;
  }

  async updateInterestRate(
    id: number,
    updateDto: UpdateInterestRateDto,
  ): Promise<InterestRateResponseDto> {
    const rate = await this.interestRateRepository.findOne({
      where: { id },
    });

    if (!rate) {
      throw new NotFoundException('Interest rate not found');
    }

    const updateData: any = { ...updateDto };
    if (updateDto.effectiveFrom) {
      updateData.effectiveFrom = new Date(updateDto.effectiveFrom);
    }
    if (updateDto.effectiveTo) {
      updateData.effectiveTo = new Date(updateDto.effectiveTo);
    }

    this.assertRanges({ ...rate, ...updateData });
    Object.assign(rate, updateData);
    const savedRate = await this.interestRateRepository.save(rate);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Interest rate ${savedRate.id} changed`);
    return savedRate;
  }

  async deleteInterestRate(id: number): Promise<{ message: string }> {
    const rate = await this.interestRateRepository.findOne({
      where: { id },
    });

    if (!rate) {
      throw new NotFoundException('Interest rate not found');
    }

    await this.interestRateRepository.remove(rate);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Interest rate ${id} deleted`);
    return { message: 'Interest rate deleted successfully' };
  }

  async getApplicableInterestRate(
    type: InterestRateType,
    amount: number,
    tenure?: number,
    date: Date = new Date(),
  ): Promise<InterestRateResponseDto | null> {
    const rates = await this.interestRateRepository.find({
      where: { type, isActive: true },
      order: { effectiveFrom: 'DESC' },
    });

    for (const rate of rates) {
      if (rate.isApplicable(amount, tenure, date)) {
        return rate;
      }
    }

    return null;
  }

  // Deposit Slab Methods

  /**
   * Replace ALL slabs of one type atomically (delete + insert in a single transaction). This is what the
   * Deposit/Loan Slab screen's Save calls: the screen holds the complete list for the tab, so saving means
   * "this is now the full set". Every row is validated with the same rules as a single create, and an
   * empty list is allowed (clears the type). Nothing is changed if any row is invalid.
   */
  async replaceDepositSlabs(type: string, rows: unknown): Promise<{ saved: number }> {
    if (!Object.values(DepositSlabType).includes(type as DepositSlabType)) {
      throw new BadRequestException(`type must be one of: ${Object.values(DepositSlabType).join(', ')}`);
    }
    if (!Array.isArray(rows)) {
      throw new BadRequestException('rows must be an array');
    }

    const dtos: CreateDepositSlabDto[] = [];
    for (let i = 0; i < rows.length; i++) {
      const dto = plainToInstance(CreateDepositSlabDto, rows[i] ?? {});
      const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: false });
      if (errors.length > 0) {
        const detail = errors.flatMap(e => Object.values(e.constraints ?? {})).join('; ');
        throw new BadRequestException(`Row ${i + 1}: ${detail}`);
      }
      if (dto.type !== type) {
        throw new BadRequestException(`Row ${i + 1}: type '${dto.type}' does not match '${type}'`);
      }
      if (dto.maxAmount < dto.minAmount) {
        throw new BadRequestException(`Row ${i + 1}: maximum amount is below the minimum amount`);
      }
      if (dto.maxTenure < dto.minTenure) {
        throw new BadRequestException(`Row ${i + 1}: maximum tenure is below the minimum tenure`);
      }
      dtos.push(dto);
    }

    // Two slabs that cover the same amount, the same tenure and the same period would both match one deposit (ES-399).
    const openEnd = new Date('9999-12-31').getTime();
    const span = (d: CreateDepositSlabDto) => [new Date(d.effectiveFrom).getTime(), d.effectiveTo ? new Date(d.effectiveTo).getTime() : openEnd];
    for (let a = 0; a < dtos.length; a++) {
      for (let b = a + 1; b < dtos.length; b++) {
        const x = dtos[a];
        const y = dtos[b];
        const [xf, xt] = span(x);
        const [yf, yt] = span(y);
        if (x.minAmount <= y.maxAmount && y.minAmount <= x.maxAmount
          && x.minTenure <= y.maxTenure && y.minTenure <= x.maxTenure
          && xf <= yt && yf <= xt) {
          throw new BadRequestException(`Rows ${a + 1} and ${b + 1} overlap (same amount, tenure and period). Slabs of one type must not overlap.`);
        }
      }
    }

    await this.depositSlabRepository.manager.transaction(async (manager) => {
      await manager.delete(DepositSlab, { type: type as DepositSlabType });
      for (const dto of dtos) {
        await manager.save(
          manager.create(DepositSlab, {
            ...dto,
            effectiveFrom: new Date(dto.effectiveFrom),
            effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : null,
          }),
        );
      }
    });

    return { saved: dtos.length };
  }

  async createDepositSlab(createDto: CreateDepositSlabDto): Promise<DepositSlabResponseDto> {
    this.assertRanges(createDto);
    const depositSlab = this.depositSlabRepository.create({
      ...createDto,
      effectiveFrom: new Date(createDto.effectiveFrom),
      effectiveTo: createDto.effectiveTo ? new Date(createDto.effectiveTo) : null,
    });

    const savedSlab = await this.depositSlabRepository.save(depositSlab);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Deposit slab ${savedSlab.id} created`);
    return savedSlab;
  }

  async findAllDepositSlabs(
    type?: DepositSlabType,
    isActive?: boolean,
  ): Promise<DepositSlabResponseDto[]> {
    const options: FindManyOptions<DepositSlab> = {
      order: { type: 'ASC', minAmount: 'ASC' },
    };

    const where: any = {};
    if (type) where.type = type;
    if (isActive !== undefined) where.isActive = isActive;

    if (Object.keys(where).length > 0) {
      options.where = where;
    }

    return this.depositSlabRepository.find(options);
  }

  async findDepositSlabById(id: number): Promise<DepositSlabResponseDto> {
    const slab = await this.depositSlabRepository.findOne({
      where: { id },
    });

    if (!slab) {
      throw new NotFoundException('Deposit slab not found');
    }

    return slab;
  }

  async updateDepositSlab(
    id: number,
    updateDto: UpdateDepositSlabDto,
  ): Promise<DepositSlabResponseDto> {
    const slab = await this.depositSlabRepository.findOne({
      where: { id },
    });

    if (!slab) {
      throw new NotFoundException('Deposit slab not found');
    }

    const updateData: any = { ...updateDto };
    if (updateDto.effectiveFrom) {
      updateData.effectiveFrom = new Date(updateDto.effectiveFrom);
    }
    if (updateDto.effectiveTo) {
      updateData.effectiveTo = new Date(updateDto.effectiveTo);
    }

    this.assertRanges({ ...slab, ...updateData });
    Object.assign(slab, updateData);
    const savedSlab = await this.depositSlabRepository.save(slab);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Deposit slab ${savedSlab.id} changed`);
    return savedSlab;
  }

  async deleteDepositSlab(id: number): Promise<{ message: string }> {
    const slab = await this.depositSlabRepository.findOne({
      where: { id },
    });

    if (!slab) {
      throw new NotFoundException('Deposit slab not found');
    }

    await this.depositSlabRepository.remove(slab);
    AuditLogService.record('CONFIG_CHANGED', 'system', `Deposit slab ${id} deleted`);
    return { message: 'Deposit slab deleted successfully' };
  }

  async getApplicableDepositSlab(
    type: DepositSlabType,
    amount: number,
    tenure: number,
    date: Date = new Date(),
  ): Promise<DepositSlabResponseDto | null> {
    const slabs = await this.depositSlabRepository.find({
      where: { type, isActive: true },
      order: { minAmount: 'ASC' },
    });

    for (const slab of slabs) {
      if (slab.isApplicable(amount, tenure, date)) {
        return slab;
      }
    }

    return null;
  }

  // Utility Methods
  async initializeDefaultConfigs(): Promise<void> {
    const defaultConfigs = [
      {
        key: 'default_loan_interest_rate',
        name: 'Default Loan Interest Rate',
        description: 'Default interest rate for loans when no specific rate is configured',
        value: '12.0',
        dataType: ConfigDataType.PERCENTAGE,
        category: ConfigCategory.INTEREST_RATES,
        unit: '%',
      },
      {
        key: 'default_fd_interest_rate',
        name: 'Default FD Interest Rate',
        description: 'Default interest rate for fixed deposits',
        value: '8.0',
        dataType: ConfigDataType.PERCENTAGE,
        category: ConfigCategory.INTEREST_RATES,
        unit: '%',
      },
      {
        key: 'min_loan_amount',
        name: 'Minimum Loan Amount',
        description: 'Minimum amount that can be sanctioned as loan',
        value: '5000',
        dataType: ConfigDataType.NUMBER,
        category: ConfigCategory.LOAN_SETTINGS,
        unit: 'INR',
      },
      {
        key: 'max_loan_amount',
        name: 'Maximum Loan Amount',
        description: 'Maximum amount that can be sanctioned as loan',
        value: '1000000',
        dataType: ConfigDataType.NUMBER,
        category: ConfigCategory.LOAN_SETTINGS,
        unit: 'INR',
      },
      {
        key: 'min_fd_amount',
        name: 'Minimum FD Amount',
        description: 'Minimum amount for fixed deposit',
        value: '1000',
        dataType: ConfigDataType.NUMBER,
        category: ConfigCategory.DEPOSIT_SLABS,
        unit: 'INR',
      },
      {
        key: 'penalty_rate_premature_withdrawal',
        name: 'Penalty Rate for Premature Withdrawal',
        description: 'Penalty rate applied on premature withdrawal of deposits',
        value: '1.0',
        dataType: ConfigDataType.PERCENTAGE,
        category: ConfigCategory.DEPOSIT_SLABS,
        unit: '%',
      },
      // Fund Management Rules
      {
        key: 'RULE_FUND_INT_RATE',
        name: 'Annual Fund Interest Rate',
        description: 'Fixed interest rate on current balance annually',
        value: '7.0',
        dataType: ConfigDataType.PERCENTAGE,
        category: ConfigCategory.BUSINESS_RULES,
        unit: '%',
      },
      {
        key: 'RULE_DIVIDEND_PCT',
        name: 'Dividend Profit Percentage',
        description: 'Dividend profit percentage on current stakes',
        value: '0.0',
        dataType: ConfigDataType.PERCENTAGE,
        category: ConfigCategory.BUSINESS_RULES,
        unit: '%',
      },
      {
        key: 'RULE_GRP_INSURANCE_AMT',
        name: 'Group Insurance Amount',
        description: 'Fixed group insurance deduction amount',
        value: '0',
        dataType: ConfigDataType.NUMBER,
        category: ConfigCategory.BUSINESS_RULES,
        unit: 'INR',
      },
      {
        key: 'RULE_CD_INTEREST_CHART',
        name: 'Monthly Contribution Interest Chart',
        description: 'Chart defining yearly interest for monthly fixed deposits',
        value: '[]',
        dataType: ConfigDataType.JSON,
        category: ConfigCategory.BUSINESS_RULES,
        unit: '',
      },
    ];

    for (const configData of defaultConfigs) {
      const existingConfig = await this.systemConfigRepository.findOne({
        where: { key: configData.key },
      });

      if (!existingConfig) {
        const config = this.systemConfigRepository.create(configData);
        await this.systemConfigRepository.save(config);
      }
    }
  }

  /** A value from a request, as the text that is stored (and validated). */
  private valueToText(value: any, dataType: ConfigDataType): string {
    if (dataType === ConfigDataType.JSON) return typeof value === 'string' ? value : JSON.stringify(value);
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  private validateConfigValue(value: string, dataType: ConfigDataType, validationRules?: string): void {
    switch (dataType) {
      case ConfigDataType.NUMBER:
      case ConfigDataType.PERCENTAGE:
        // Number(), not parseFloat(): "12abc" and "" are not numbers
        const numValue = String(value).trim() === '' ? NaN : Number(value);
        if (isNaN(numValue)) {
          throw new BadRequestException('Invalid number value');
        }
        break;
      case ConfigDataType.BOOLEAN:
        if (value !== 'true' && value !== 'false') {
          throw new BadRequestException('Invalid boolean value');
        }
        break;
      case ConfigDataType.JSON:
        try {
          JSON.parse(value);
        } catch {
          throw new BadRequestException('Invalid JSON value');
        }
        break;
    }

    // Apply validation rules if provided
    if (validationRules) {
      try {
        const rules = JSON.parse(validationRules);
        const typedValue = dataType === ConfigDataType.NUMBER || dataType === ConfigDataType.PERCENTAGE
          ? parseFloat(value)
          : value;

        if (rules.min !== undefined && typedValue < rules.min) {
          throw new BadRequestException(`Value must be at least ${rules.min}`);
        }
        if (rules.max !== undefined && typedValue > rules.max) {
          throw new BadRequestException(`Value must be at most ${rules.max}`);
        }
      } catch (error) {
        if (error instanceof BadRequestException) {
          throw error;
        }
        // Ignore invalid validation rules
      }
    }
  }

  private mapConfigToResponseDto(config: SystemConfig): SystemConfigResponseDto {
    return {
      id: config.id,
      key: config.key,
      name: config.name,
      description: config.description,
      value: config.value,
      typedValue: config.getTypedValue(),
      dataType: config.dataType,
      category: config.category,
      isActive: config.isActive,
      isReadonly: config.isReadonly,
      validationRules: config.validationRules,
      defaultValue: config.defaultValue,
      unit: config.unit,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    };
  }
}
