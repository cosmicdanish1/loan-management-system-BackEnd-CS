import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { Controller, Get, Post, Body, Query, Request, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { ShortRecoveryService } from './services-v2/short-recovery.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

@ApiTags('Transaction - Short Recovery')
@Controller('transactions/short-recovery')
@UseGuards(JwtAuthGuard)
export class ShortRecoveryController {
    constructor(private readonly shortRecoveryService: ShortRecoveryService) { }

    @RequireMenuAction('MODIFY_SHORT_RECOVERY') // ES-1005
    @Get()
    @ApiOperation({ summary: 'Get all short recoveries' })
    findAll(@Query('month') month: string, @Query('year') year: string, @Query('wing') wing: string) {
        return this.shortRecoveryService.findAll(month, year, wing);
    }

    @RequireMenuAction('MODIFY_SHORT_RECOVERY') // ES-464
    @Post('adjust')
    @ApiOperation({ summary: 'Adjust a short recovery' })
    adjust(@Body() body: { demandId: string, reason: string, amount: number }, @Request() req?: any) {
        // ES-875: the audit row carries the signed-in user
        return this.shortRecoveryService.adjust(body?.demandId, body?.reason as string, Number(body?.amount), req?.user?.username);
    }
}
