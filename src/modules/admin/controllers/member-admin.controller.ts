import { Controller, Post, Body, Get, Param, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { MemberAdminService } from '../services/member-admin.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';

@ApiTags('Admin - Member Management')
@Controller('admin/members')
@UseGuards(JwtAuthGuard)
export class MemberAdminController {
    constructor(private readonly service: MemberAdminService) { }

    @Get(':memberNo')
    @ApiOperation({ summary: 'Get member details by ID' })
    async getMember(@Param('memberNo') memberNo: string) {
        return this.service.findInMaster(memberNo);
    }

    @Post('transfer')
    @ApiOperation({ summary: 'Transfer member to a new office' })
    @ApiResponse({ status: 200, description: 'Member transferred successfully' })
    async transferMember(@Body() data: { memberNo: number; newOfficeId: string }) {
        return this.service.updateOffice(data.memberNo, data.newOfficeId);
    }
}
