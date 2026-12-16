import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../../auth/menu-action-map';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiParam } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { UserPermission } from '../../auth/entities/user.entity';
import { SaakhScoreService } from '../services/saakh-score.service';

@ApiTags('Administration')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard, PermissionsGuard)
@Controller('admin')
export class SaakhScoreController {
  constructor(private readonly saakhScoreService: SaakhScoreService) {}

  @RequireMenuAction('SAAKH_SCORE', 'MEMBER_COMPLETE_DETAIL', 'LOAN_APP', 'MEMBER_MASTER') // ES-941
  @Get('saakh-score/:mbno')
  @RequirePermissions(UserPermission.READ_MEMBER)
  @ApiOperation({ summary: 'Calculate Saakh Score (member financial health index 0-10) for a member' })
  @ApiParam({ name: 'mbno', description: 'Member number (mbno)' })
  async getSaakhScore(@Param('mbno') mbno: string) {
    return this.saakhScoreService.calculateSaakhScore(mbno);
  }
}
