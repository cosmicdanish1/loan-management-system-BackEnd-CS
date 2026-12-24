import { Controller, Post, Body, Logger, Req } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { ClientLogsService } from './client-logs.service';
import { AlertBridge } from '../alerts/alert-bridge';
import { clientInfoOf } from '../alerts/client-info';
import { Public } from '../auth/decorators';

class ClientLogEntryDto {
  @IsString()
  @MaxLength(20)
  level: string;

  @IsString()
  @MaxLength(300)
  route: string;

  // ES-912: bounded message size (an unauthenticated sink)
  @IsString()
  @MaxLength(4000)
  message: string;

  @IsString()
  timestamp: string;

  @IsOptional()
  data?: any;
}

class ClientLogBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  hostname: string;

  // ES-912: at most 100 entries per batch
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ClientLogEntryDto)
  entries: ClientLogEntryDto[];
}

@ApiTags('Client Logs')
@Controller('client-logs')
export class ClientLogsController {
  private readonly logger = new Logger(ClientLogsController.name);

  constructor(private readonly clientLogsService: ClientLogsService) {}

  // Public on purpose: the desktop app ships logs before login (and when login itself fails).
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } }) // ES-296: unauthenticated sink, cap per IP
  @ApiOperation({ summary: 'Ingest a batch of client-side (desktop app) log entries' })
  @Post()
  async receiveClientLogs(
    @Body() batch: ClientLogBatchDto,
    @Req() req: Request,
  ): Promise<{ received: number }> {
    // ES-912: the host name becomes a file name, so only a safe character set survives
    const hostname = (String(batch.hostname || req.ip || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)) || 'unknown';
    const entries = Array.isArray(batch.entries) ? batch.entries : [];

    if (entries.length === 0) {
      return { received: 0 };
    }

    this.logger.debug(`Received ${entries.length} log entries from ${hostname}`);
    await this.clientLogsService.writeClientLogs(hostname, entries, (req as any).requestId, req.ip);

    // Desktop-app errors → Telegram (grouped; the alert service never throws).
    try {
      const info = clientInfoOf(req);
      for (const e of entries) {
        if (String(e.level).toLowerCase() !== 'error') continue;
        AlertBridge.get()?.reportClientCrash({
          host: info.host || hostname,
          route: e.route,
          message: e.message,
          version: info.version,
        });
      }
    } catch { /* never break log ingestion */ }

    return { received: entries.length };
  }
}
