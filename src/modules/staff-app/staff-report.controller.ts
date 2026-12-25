import { Body, Controller, Get, Header, Param, ParseIntPipe, Post, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { unlink } from 'fs/promises';
import { screenshotUpload } from '../support/controllers/support-query.controller';
import { CreateSupportQueryDto } from '../support/dto/create-support-query.dto';
import { Reporter, SupportQueryService } from '../support/services/support-query.service';
import { assertUploadIsImage, RemoveUploadOnErrorInterceptor } from '../support/upload-cleanup';
import { StaffPage } from './staff-page.decorator';

export class StaffReportDto extends CreateSupportQueryDto {
  /** A phone reports about the app; data correction and database requests stay on the desktop. */
  @IsOptional()
  @IsIn(['BUG', 'QUESTION', 'FEATURE_REQUEST', 'OTHER'])
  queryType?: CreateSupportQueryDto['queryType'];

  @IsUUID()
  clientRef: string;
}

const reporterOf = (req: any): Reporter => ({
  userId: req.user?.id != null ? String(req.user.id) : null,
  username: String(req.user?.username ?? ''),
  role: req.user?.role ?? null,
  isAdmin: false, // on a phone, a person sees only their own reports
});

/** ES-1269: the one thing a staff phone sends: a report to the developers. Also shown in the desktop Support Desk. */
@ApiTags('Staff app')
@ApiBearerAuth()
@Controller('staff-app/reports')
export class StaffReportController {
  constructor(private readonly support: SupportQueryService) {}

  @Post()
  @StaffPage()
  @UseInterceptors(FileInterceptor('screenshot', screenshotUpload), RemoveUploadOnErrorInterceptor)
  @ApiOperation({ summary: 'Report a problem; the same clientRef gives the first ticket back' })
  async create(@Body() dto: StaffReportDto, @UploadedFile() file: Express.Multer.File, @Req() req: any) {
    await assertUploadIsImage(file?.path);
    const { clientRef, ...report } = dto;
    const { query, duplicate } = await this.support.createFromPhone(report, clientRef, reporterOf(req), file?.path);
    if (duplicate && file?.path) await unlink(file.path).catch(() => undefined);
    return { id: query.id, ticketNo: ticketNo(query.id), status: query.status, createdAt: query.createdAt };
  }

  @Get()
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  async mine(@Req() req: any) {
    const rows = await this.support.listFromPhone(reporterOf(req).username!);
    return rows.map((q) => ({
      id: q.id, ticketNo: ticketNo(q.id), subject: q.subject, description: q.description, queryType: q.queryType,
      status: q.status, jiraKey: q.jiraKey, createdAt: q.createdAt,
    }));
  }

  @Get(':id/history')
  @StaffPage()
  @Header('Cache-Control', 'no-store')
  async history(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const moves = await this.support.historyOf(id, reporterOf(req));
    return moves.map((m) => ({ id: m.id, status: m.status, source: m.source, changedAt: m.changedAt }));
  }
}

const ticketNo = (id: number) => `SQ-${String(id).padStart(5, '0')}`;
