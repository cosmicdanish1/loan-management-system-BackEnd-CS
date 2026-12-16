import { BadRequestException, Controller, Post, Body, Get, Param, UseGuards } from '@nestjs/common';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { MemberAdminService } from '../services/member-admin.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

@ApiTags('Admin - Member Management')
@Controller('admin/members')
@UseGuards(JwtAuthGuard)
export class MemberAdminController {
    constructor(private readonly service: MemberAdminService) { }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get(':memberNo')
    @ApiOperation({ summary: 'Get member details by ID' })
    async getMember(@Param('memberNo') memberNo: string) {
        return this.service.findInMaster(memberNo);
    }

    @RequireMenuAction('CHANGE_MEMBER_OFFICE') // ES-941
    @Post('transfer')
    @ApiOperation({ summary: 'Transfer member to a new office' })
    @ApiResponse({ status: 200, description: 'Member transferred successfully' })
    async transferMember(@Body() data: { memberNo: number; newOfficeId: string }) {
        // ES-1022: a plain field message instead of the generic "Database Error"
        if (!/^\d{1,12}$/.test(String(data?.memberNo ?? '').trim())) throw new BadRequestException('memberNo must be a number');
        if (!/^\d{1,9}$/.test(String(data?.newOfficeId ?? '').trim())) throw new BadRequestException('newOfficeId must be a number');
        return this.service.updateOffice(Number(data.memberNo), String(data.newOfficeId).trim());
    }
}
