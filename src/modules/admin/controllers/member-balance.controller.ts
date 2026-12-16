import { ParseIntPipe, Controller, Get, Post, Body, Patch, Param, Delete } from '@nestjs/common';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { MemberBalanceService } from '../services/member-balance.service';
import { UpdateMemberBalanceDto } from '../dto/member-balance.dto';

@ApiTags('Admin - Member Balances')
@Controller('admin/member-balances')
export class MemberBalanceController {
    constructor(private readonly memberBalanceService: MemberBalanceService) { }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get(':memberNo')
    @ApiOperation({ summary: 'Get member balance by Member No' })
    @ApiResponse({ status: 200, description: 'Return the member balance.' })
    @ApiResponse({ status: 404, description: 'Member balance not found.' })
    findOne(@Param('memberNo', ParseIntPipe) memberNo: number) {
        return this.memberBalanceService.findOne(memberNo);
    }

    @RequireMenuAction('MODIFY_MEMBER_BAL') // ES-941
    @Patch(':memberNo')
    @ApiOperation({ summary: 'Update member balance' })
    @ApiResponse({ status: 200, description: 'Member balance updated successfully.' })
    @ApiResponse({ status: 404, description: 'Member balance not found.' })
    update(@Param('memberNo', ParseIntPipe) memberNo: number, @Body() updateDto: UpdateMemberBalanceDto) {
        return this.memberBalanceService.update(memberNo, updateDto);
    }
}
