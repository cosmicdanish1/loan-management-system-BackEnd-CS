import { Controller, Get, Post, Body, Param, Patch, Delete, UseGuards, Req } from '@nestjs/common';
import { SbEnabledGuard } from '../../shared/utils/sb-feature';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { SbAccountService } from '../services/sb-account.service';
import { CreateSbAccountDto, UpdateSbAccountDto } from '../dto/sb-account.dto';

@ApiTags('Admin - SB Account')
@Controller('admin/sb-accounts')
@UseGuards(SbEnabledGuard)
export class SbAccountController {
    constructor(private readonly sbAccountService: SbAccountService) { }

    @Post()
    @ApiOperation({ summary: 'Create a new SB Account' })
    @ApiResponse({ status: 201, description: 'The SB Account has been successfully created.' })
    create(@Body() createDto: CreateSbAccountDto, @Req() req: any) {
        return this.sbAccountService.create(createDto, req?.user?.username);
    }

    @Get()
    @ApiOperation({ summary: 'Get all SB Accounts' })
    @ApiResponse({ status: 200, description: 'Return all SB Accounts.' })
    findAll() {
        return this.sbAccountService.findAll();
    }

    @Get('next-number')
    @ApiOperation({ summary: 'Get next auto-generated SB account number (MAX + 1)' })
    getNextAccountNumber() {
        return this.sbAccountService.getNextAccountNumber();
    }

    @Get(':id')
    @ApiOperation({ summary: 'Get an SB Account by ID' })
    @ApiResponse({ status: 200, description: 'Return the SB Account.' })
    findOne(@Param('id') id: string) {
        return this.sbAccountService.findOne(id);
    }

    @Patch(':id')
    @ApiOperation({ summary: 'Update an SB Account' })
    @ApiResponse({ status: 200, description: 'The SB Account has been successfully updated.' })
    update(@Param('id') id: string, @Body() updateDto: UpdateSbAccountDto) {
        return this.sbAccountService.update(id, updateDto);
    }

    @Delete(':id')
    @ApiOperation({ summary: 'Delete an SB Account' })
    @ApiResponse({ status: 200, description: 'The SB Account has been successfully deleted.' })
    remove(@Param('id') id: string) {
        return this.sbAccountService.remove(id);
    }
}
