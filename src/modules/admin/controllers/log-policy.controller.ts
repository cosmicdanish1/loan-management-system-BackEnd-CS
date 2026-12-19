import { Body, Controller, Get, Headers, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { User, UserRole } from '../../auth/entities/user.entity';
import { LogPolicyService } from '../services/log-policy.service';

/** ES-1170. Read: any administrator. Unlock: administrator + developer PIN (checked on the server). Save/reset/cleanup: needs the developer token. */
@ApiTags('Log Policy')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard)
@Roles(UserRole.ADMIN)
@Controller('admin/log-policy')
export class LogPolicyController {
  constructor(private readonly service: LogPolicyService) {}

  @ApiOperation({ summary: 'Current log policy, defaults, limits, disk use per log kind, last cleanup' })
  @Get()
  view() {
    return this.service.view();
  }

  @ApiOperation({ summary: 'Check the developer PIN on the server; returns a 15-minute developer token' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('unlock')
  unlock(@Body() body: { pin?: string }, @CurrentUser() user: User) {
    return this.service.unlock(String(body?.pin ?? ''), user.username);
  }

  @ApiOperation({ summary: 'Change the log policy (developer token required)' })
  @Put()
  update(@Body() body: unknown, @Headers('x-developer-token') token: string, @CurrentUser() user: User) {
    this.service.assertDeveloper(token, user.username);
    return this.service.update(body, user.username);
  }

  @ApiOperation({ summary: 'Reset the log policy to the defaults (developer token required)' })
  @Post('reset')
  reset(@Headers('x-developer-token') token: string, @CurrentUser() user: User) {
    this.service.assertDeveloper(token, user.username);
    return this.service.reset(user.username);
  }

  @ApiOperation({ summary: 'Run the log cleanup now (developer token required)' })
  @Post('run-cleanup')
  runCleanup(@Headers('x-developer-token') token: string, @CurrentUser() user: User) {
    this.service.assertDeveloper(token, user.username);
    return this.service.runCleanup(user.username);
  }
}
