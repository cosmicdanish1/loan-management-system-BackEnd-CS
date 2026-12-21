import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { UserLevelMaster, MenuMaster, UserLevelDefaultRights } from '../../auth/entities';
import { UpdateDefaultRightsDto } from '../dto/role-management.dto';
import { AuditLogService } from '../../../common/logging/audit.service';
import { MENU_ACTION_MAP, RENAMED_MENUS } from '../../auth/menu-action-map';

@Injectable()
export class RoleManagementService {
  private readonly logger = new Logger('RoleManagementService');
    constructor(
        @InjectRepository(UserLevelMaster)
        private userLevelRepository: Repository<UserLevelMaster>,
        @InjectRepository(MenuMaster)
        private menuRepository: Repository<MenuMaster>,
        @InjectRepository(UserLevelDefaultRights)
        private defaultRightsRepository: Repository<UserLevelDefaultRights>,
        private dataSource: DataSource,
    ) { }

    async onModuleInit() {
        await this.seedStandardData();
        await this.seedMenuActionRows();
    }

    /**
     * Windows added after the legacy menu list (Report Pro, Report Head Order, Member Status, Group Insurance,
     * Notification Centre, ...) exist in menu-action-map.ts but had no `menumaster` row, so they could not be granted
     * or taken away on Configure UserLevel Default Rights (ES-105). Insert any missing row; existing rows are untouched.
     */
    private async seedMenuActionRows(): Promise<void> {
        try {
            for (const m of MENU_ACTION_MAP) {
                await this.dataSource.query(
                    `INSERT INTO menumaster (menuid, menuname, menudesc, visibleflag)
                     SELECT $1, $2, $3, 'Y' WHERE NOT EXISTS (SELECT 1 FROM menumaster WHERE menuid = $1)`,
                    [m.menuid, m.action, m.title],
                );
            }
            // Renamed windows: update the existing row, but only while it still holds the old text.
            for (const r of RENAMED_MENUS) {
                await this.dataSource.query(
                    `UPDATE menumaster SET menudesc = $3 WHERE menuid = $1 AND menudesc = $2`,
                    [r.menuid, r.from, r.to],
                );
            }
        } catch (e) {
            // never block start-up because of the rights matrix
            this.logger.warn(`menumaster seed from menu-action-map skipped: ${(e as Error).message}`);
        }
    }

    private async seedStandardData() {
        try {
            // 1. Seed User Levels if missing
            const standardLevels = [
                { id: 1, name: 'SYSTEM' },
                { id: 2, name: 'ADMINISTRATOR' },
                { id: 3, name: 'BRANCH MANAGER' },
                { id: 4, name: 'OFFICER' },
                { id: 5, name: 'PASSING OFFICER' },
                { id: 6, name: 'CLERK' },
                { id: 7, name: 'AUDITOR' },
                { id: 8, name: 'CASHIER' },
                { id: 9, name: 'DATA OPERATOR' },
                { id: 10, name: 'USER' },
            ];

            for (const level of standardLevels) {
                let existing = await this.userLevelRepository.findOne({ where: { userlevelid: level.id } });
                if (!existing) {
                    existing = await this.userLevelRepository.findOne({ where: { userlevel: level.name } });
                }

                if (!existing) {
                    const newLevel = this.userLevelRepository.create({
                        userlevelid: level.id,
                        userlevel: level.name,
                    });
                    await this.userLevelRepository.save(newLevel);
                }
            }

            // 2. Seed Menus (Windows) if missing
            const standardMenus = [
                { id: 1, name: 'Cash Book', desc: '1.2' },
                { id: 2, name: 'Day Book', desc: '1.3' },
                { id: 3, name: 'Day Book [SB]', desc: '1.4' },
                { id: 4, name: 'Consolidation of Daily A/c', desc: '1.5' },
                { id: 5, name: 'Financial Year Closing', desc: '2' },
                { id: 6, name: 'General Ledger', desc: '3' },
                { id: 7, name: 'Member Ledger Report', desc: '4' },
                { id: 8, name: 'Print Vouchers', desc: '5' },
                { id: 9, name: 'Receipt / Payment Voucher', desc: '5.1' },
                { id: 10, name: 'Journal / Transfer Voucher', desc: '5.2' },
                { id: 11, name: 'Wing / Office List', desc: '6' },
                { id: 12, name: 'Cash Book Monthly', desc: '7' },
                { id: 13, name: 'Detail Ledger', desc: '8' },
                { id: 14, name: 'Bank Detail Ledger', desc: '9' },
                { id: 15, name: 'Wing Offices', desc: '10' },
                { id: 16, name: 'P&L / Balance Sheet', desc: '11' },
                { id: 17, name: 'FD Statement', desc: '12' },
                { id: 18, name: 'Member Statement', desc: '13' },
                { id: 19, name: 'About', desc: '14' },
                { id: 20, name: 'Backup Database', desc: '15' },
                { id: 21, name: 'Calculator', desc: '16' },
                { id: 22, name: 'Change Loan Surety', desc: '17' },
                { id: 23, name: 'Change Member Office', desc: '18' },
                { id: 24, name: 'Change Password', desc: '19' },
                { id: 25, name: 'Configure User Level Default Rights', desc: '20' },
                { id: 26, name: 'Create / Modify Users', desc: '21' },
                { id: 27, name: 'Day End', desc: '22' },
                { id: 28, name: 'Demand Print Order', desc: '23' },
                { id: 29, name: 'Deposit / Loan Slab', desc: '24' },
                { id: 30, name: 'Dividend Payment', desc: '25' },
                { id: 31, name: 'Member Master', desc: '59' },
                { id: 32, name: 'Loan Application', desc: '54' },
                { id: 33, name: 'Loan Scrutiny / Sanction', desc: '56' },
                { id: 34, name: 'Loan Payment', desc: '55' },
                { id: 35, name: 'Receipt', desc: '69' },
                { id: 36, name: 'Saving A/c Opening', desc: '71' },
                { id: 37, name: 'RD A/c Opening', desc: '68' },
                { id: 38, name: 'Fixed Deposit Entry', desc: '28' },
                { id: 39, name: 'FD Withdrawal / Interest', desc: '27' },
                { id: 40, name: 'Member Balance', desc: '58' },
                { id: 41, name: 'Surety Register', desc: '78' },
                { id: 42, name: 'Deposit Due Date Register', desc: '79' },
                { id: 43, name: 'Voucher Payment', desc: '75' },
                { id: 44, name: 'Pass Transactions', desc: '65' },
                { id: 45, name: 'Journal / Transfer Entry', desc: '53' },
            ];

            for (const menu of standardMenus) {
                const existing = await this.menuRepository.findOne({ where: { menuid: menu.id } });
                if (!existing) {
                    const newMenu = this.menuRepository.create({
                        menuid: menu.id,
                        menuname: menu.name,
                        menudesc: menu.desc,
                        visibleflag: 'Y'
                    });
                    await this.menuRepository.save(newMenu);
                }
            }

            this.logger.log('Role Management standard data seeded successfully.');
        } catch (err) {
            this.logger.error(`Failed to seed Role Management data: ${err.message}`, err.stack);
        }
    }

    async findAllUserLevels(): Promise<UserLevelMaster[]> {
        return this.userLevelRepository.find({
            order: { userlevelid: 'ASC' }
        });
    }

    /** ES-961: the "Create new level" button of Configure UserLevel Default Rights (no rights yet; set them with Save). */
    async createUserLevel(roleName: unknown) {
        const name = String(roleName ?? '').trim();
        if (!name) throw new BadRequestException('Level name is required.');
        if (name.length > 30) throw new BadRequestException('Level name can be at most 30 characters.');
        if (!/^[A-Za-z0-9 _-]+$/.test(name)) throw new BadRequestException('Level name can contain only letters, digits, space, underscore and hyphen.');
        const norm = name.replace(/_/g, ' ').toUpperCase();
        const created = await this.dataSource.transaction(async (manager) => {
            await manager.query(`SELECT pg_advisory_xact_lock(hashtext('userlevelmaster.id'))`);
            const all = await manager.find(UserLevelMaster);
            if (all.some((l) => String(l.userlevel).replace(/_/g, ' ').toUpperCase() === norm)) {
                throw new ConflictException('A user level with this name already exists.');
            }
            const nextId = all.length ? Math.max(...all.map((l) => Number(l.userlevelid))) + 1 : 0;
            return manager.save(UserLevelMaster, manager.create(UserLevelMaster, { userlevelid: nextId, userlevel: name.toUpperCase() }));
        });
        AuditLogService.record('ROLE_CREATED', 'system', `User level ${name.toUpperCase()} created`);
        return created;
    }

    async findAllMenus() {
        return this.menuRepository.find({
            order: { menuid: 'ASC' }
        });
    }

    async getDefaultRights(userLevelId: number) {
        if (userLevelId > 32767 || userLevelId < -32768) return []; // ES-961: beyond the smallint column no level can exist
        const rights = await this.defaultRightsRepository.find({
            where: { userlevelid: userLevelId },
        });
        return rights.map(r => r.menuid);
    }

    async updateDefaultRights(updateDto: UpdateDefaultRightsDto) {
        const { userlevelid } = updateDto;
        // ES-961: a missing / non-numeric level is a 400, not a database error
        if (!Number.isInteger(userlevelid) || userlevelid < 0) throw new BadRequestException('userlevelid must be a whole number');
        // A missing or malformed list is a client mistake (400), not a crash; duplicates are stored once (ES-302)
        if (!Array.isArray(updateDto.menuIds) || updateDto.menuIds.some((m) => !Number.isInteger(m) || m < 0)) {
            throw new BadRequestException('menuIds must be a list of menu ids');
        }
        const menuIds = [...new Set(updateDto.menuIds)];
        // ES-961: userlevelid is a smallint; a number beyond it (99999) made the lookup fail as a "Database Error", but it is just an unknown level
        if (userlevelid > 32767) throw new NotFoundException(`User level with ID ${userlevelid} not found`);

        // Check if user level exists
        const userLevel = await this.userLevelRepository.findOne({
            where: { userlevelid }
        });
        if (!userLevel) {
            throw new NotFoundException(`User level with ID ${userlevelid} not found`);
        }

        // ES-1168: every id must be a real menu (a typo used to replace the whole level with a row that points at nothing),
        // and the administrator level can never be emptied by one call.
        if (menuIds.length > 0) {
            const known = await this.menuRepository.find({ select: ['menuid'] as any });
            const knownIds = new Set(known.map((m: any) => Number(m.menuid)));
            const unknown = menuIds.filter((m) => !knownIds.has(Number(m)));
            if (unknown.length > 0) throw new BadRequestException(`Unknown menu id(s): ${unknown.join(', ')}. Nothing was changed.`);
        } else if (String(userLevel.userlevel ?? '').trim().toUpperCase().startsWith('ADMIN')) {
            throw new BadRequestException('The administrator level cannot be left without any default rights. Nothing was changed.');
        }

        await this.dataSource.transaction(async (manager) => {
            await manager.delete(UserLevelDefaultRights, { userlevelid });

            if (menuIds.length > 0) {
                const newRights = menuIds.map(menuid =>
                    manager.create(UserLevelDefaultRights, { userlevelid, menuid })
                );
                await manager.save(UserLevelDefaultRights, newRights);
            }
        });

        return {
            message: 'Default rights updated successfully',
            userlevelid,
            count: menuIds.length
        };
    }
}
