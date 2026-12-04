import { Controller, Get, Post, Delete, Body, Param, Query, ParseIntPipe, UseGuards, Request, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';
import { FinancialYearService } from '../services/financial-year.service';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';

@ApiTags('Financial Year Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard, PermissionsGuard)
@Controller('admin/financial-year')
export class FinancialYearController {
    constructor(private readonly financialYearService: FinancialYearService) { }

    @Get('list')
    @Roles(UserRole.ADMIN, UserRole.MANAGER)
    @ApiOperation({ summary: 'Get all financial years' })
    async getYears() {
        return this.financialYearService.getFinancialYears();
    }

    // yearend starts empty and nothing else could create the first row —
    // see FinancialYearService.createFinancialYear for the full story.
    @RequireMenuAction('FIN_YEAR_CLOSING')
    @Post('create')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Create a financial year (including the genesis year when none exist)' })
    async createYear(@Body() body: { startDate: string; endDate: string }, @Request() req: any) {
        const username = req.user?.username || 'admin';
        return this.financialYearService.createFinancialYear(body.startDate, body.endDate, username);
    }

    // Admin cleanup for a mistakenly-created year — service refuses if closed/archived.
    @RequireMenuAction('FIN_YEAR_CLOSING')
    @Delete(':yearCode')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Delete an un-closed, un-archived financial year' })
    async deleteYear(@Param('yearCode', ParseIntPipe) yearCode: number, @Query('force') force?: string) {
        return this.financialYearService.deleteFinancialYear(yearCode, force === 'true');
    }

    @Get('current')
    @Roles(UserRole.ADMIN, UserRole.MANAGER)
    @ApiOperation({ summary: 'Get current active financial year' })
    async getCurrentYear() {
        return this.financialYearService.getCurrentFinancialYear();
    }

    @RequireMenuAction('FIN_YEAR_TRANSFER')
    @Post('transfer-entries')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Initiate transfer entries for year closing' })
    async initiateTransfer(@Body('yearCode') yearCode: number, @Request() req: any) {
        const username = req.user?.username || 'admin';
        return this.financialYearService.initiateTransfer(yearCode, username);
    }

    @RequireMenuAction('FIN_YEAR_BALANCE_TRANSFER')
    @Post('balance-transfer')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Perform manual balance transfer between accounts' })
    async balanceTransfer(@Body() transferData: any, @Request() req: any) {
        const username = req.user?.username || 'admin';
        return this.financialYearService.performBalanceTransfer(transferData, username);
    }

    @Get('closing-entries/:yearCode')
    @Roles(UserRole.ADMIN, UserRole.MANAGER)
    @ApiOperation({ summary: 'Preview the closing entries archived for a year (from Transfer Entries), before posting P&L Year End' })
    async getClosingEntries(@Param('yearCode', ParseIntPipe) yearCode: number) {
        return this.financialYearService.getClosingEntriesPreview(yearCode);
    }

    @RequireMenuAction('FIN_YEAR_PL_PROCESS')
    @Post('pl-year-end-process')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Initiate P&L Year End Process' })
    async plYearEndProcess(@Body('yearCode') yearCode: any, @Request() req: any) {
        const username = req.user?.username || 'admin';
        // ES-771: closing a year is irreversible, so the caller must name the year (an empty body used to close the current one)
        const code = typeof yearCode === 'string' && /^[0-9]+$/.test(yearCode.trim()) ? Number(yearCode) : yearCode;
        if (!Number.isInteger(code) || code <= 0) {
            throw new BadRequestException('yearCode is required and must be a whole number.');
        }
        return this.financialYearService.performPLYearEndProcess(username, code);
    }

    // BUG FIX 4: New endpoint — formally closes a financial year by stamping closed_at.
    // This is the action that FinancialYearClosing.tsx triggers after the admin confirms.
    @RequireMenuAction('FIN_YEAR_CLOSING')
    @Post('close-year')
    @Roles(UserRole.ADMIN)
    @RequirePermissions(UserPermission.MANAGE_SYSTEM_CONFIG)
    @ApiOperation({ summary: 'Formally close (lock) a financial year' })
    async closeYear(@Body('yearCode') yearCode: number, @Request() req: any) {
        const username = req.user?.username || 'admin';
        return this.financialYearService.closeFinancialYear(yearCode, username);
    }
}
