import { Body, Controller, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../auth/decorators';
import { SkipLicenseCheck } from '../../license/license.guard';
import { SupportQueryService } from '../services/support-query.service';
import { CreateGuestSupportQueryDto } from '../dto/create-guest-support-query.dto';

/**
 * Support Desk for people who cannot sign in: the login page, and the license screens (not activated / expired).
 * Open on purpose (no JWT, no license check) and so locked down instead: text only, per-IP rate limit,
 * a server-wide hourly cap (see SupportQueryService.createGuest) and a client reference that makes retries safe.
 */
@ApiTags('Support Queries (before login)')
@Controller('support-public')
export class PublicSupportController {
    constructor(private readonly service: SupportQueryService) { }

    @Public()
    @SkipLicenseCheck()
    @Throttle({ default: { limit: 6, ttl: 10 * 60_000 } })
    @ApiOperation({ summary: 'Raise a support query without being signed in (login page / locked license); text only' })
    @Post()
    async create(@Body() dto: CreateGuestSupportQueryDto, @Req() req: any) {
        const { query, duplicate } = await this.service.createGuest(dto, String(req.ip || ''));
        return {
            id: query.id,
            ticketNo: `SQ-${String(query.id).padStart(5, '0')}`,
            status: query.status,
            createdAt: query.createdAt,
            duplicate,
        };
    }
}
