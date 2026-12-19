import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { BadRequestException, Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { DashboardSummaryService } from '../services/dashboard-summary.service';

/** ES-798: `days` must be a whole number from 1 to 31; anything else is refused instead of being quietly changed. */
export function parseTrendDays(raw?: string): number {
    if (raw === undefined || raw === null || String(raw).trim() === '') return 7;
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) throw new BadRequestException('days must be a whole number from 1 to 31');
    const n = Number(text);
    if (n < 1 || n > 31) throw new BadRequestException('days must be a whole number from 1 to 31');
    return n;
}

@ApiTags('Dashboard Summary')
@Controller('dashboard-summary')
export class DashboardSummaryController {
    constructor(private readonly summary: DashboardSummaryService) { }

    @ApiOperation({ summary: 'Figures for the dashboard widgets (deposits, maturities, applications, members, demand)' })
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
    @Get()
    async getSummary() {
        return this.summary.getSummary();
    }

    @ApiOperation({ summary: 'Cash-In-Hand opening / receipts / payments / closing per day for the last N days (default 7), in one query' })
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
    @Get('cash-trend')
    async getCashTrend(@Query('days') days?: string) {
        return this.summary.getCashTrend(parseTrendDays(days));
    }
}
