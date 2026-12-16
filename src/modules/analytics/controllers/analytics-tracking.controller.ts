import { Controller, Post, Get, Put, Body, Query, UseGuards, Request, InternalServerErrorException, Logger } from '@nestjs/common';
import { AnalyticsTrackingService } from '../services/analytics-tracking.service';
import { TrackSessionDto, EndSessionDto } from '../dto/track-session.dto';
import { TrackPageVisitDto, EndPageVisitDto } from '../dto/track-page-visit.dto';
import { TrackFeatureUsageDto } from '../dto/track-feature-usage.dto';
import { TrackErrorDto, ResolveErrorDto } from '../dto/track-error.dto';
import { UpdateAnalyticsConfigDto, AnalyticsSettingsDto } from '../dto/analytics-config.dto';
import { UserAnalyticsQueryDto, BulkUserAnalyticsDto } from '../dto/user-analytics.dto';
import { RoleGuard } from '../../auth/guards/role.guard';
import { Public } from '../../auth/decorators/public.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/entities/user.entity';

// Tracking posts (session / page / feature / error) come from every signed-in user's app, so any role may send them,
// and every app reads /analytics/config to know whether tracking is on. Reading other people's analytics and changing
// the analytics settings are administrator work: the methods below carry ADMIN_ONLY.
const ADMIN_ONLY = [UseGuards(RoleGuard), Roles(UserRole.ADMIN)];
const adminOnly = (): MethodDecorator => (target, key, descriptor) => {
  for (const d of ADMIN_ONLY) (d as MethodDecorator)(target, key, descriptor);
};

@Controller('analytics')
export class AnalyticsTrackingController {
  private readonly logger = new Logger(AnalyticsTrackingController.name);

  constructor(private readonly analyticsService: AnalyticsTrackingService) {}

  // Session tracking endpoints
  @Post('session/start')
  async startSession(@Body() dto: TrackSessionDto, @Request() req?: any) {
    try {
      // ES-916: identity comes from the signed-in token, not from the body
      const result = await this.analyticsService.trackSession(dto, req?.user);
      return {
        success: result.success,
        session_id: result.session_id,
        message: result.success ? 'Session started successfully' : 'Session tracking disabled',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`startSession: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to start session tracking',
      };
    }
  }

  @Post('track/session')
  async trackSession(@Body() dto: TrackSessionDto, @Request() req?: any) {
    return this.startSession(dto, req);
  }

  // ES-878: the browser sends this with navigator.sendBeacon when the page closes, and a beacon cannot carry the token
  @Public()
  @Post('session/end')
  async endSession(@Body() dto: EndSessionDto, @Request() req?: any) {
    await this.analyticsService.assertOwnsSession(dto.session_id, req?.user?.username);
    try {
      const result = await this.analyticsService.endSession(dto);
      return {
        success: result.success,
        message: result.success ? 'Session ended successfully' : 'Session tracking disabled',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`endSession: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to end session tracking',
      };
    }
  }

  // Page visit tracking endpoints
  @Post('page/visit')
  async trackPageVisit(@Body() dto: TrackPageVisitDto, @Request() req?: any) {
    await this.analyticsService.assertOwnsSession(dto.session_id, req?.user?.username);
    try {
      const result = await this.analyticsService.trackPageVisit(dto);
      return {
        success: result.success,
        visit_id: result.visit_id,
        message: result.success ? 'Page visit tracked successfully' : 'Page tracking disabled',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`trackPageVisit: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to track page visit',
      };
    }
  }

  @Public() // ES-878 (sendBeacon, no token)
  @Post('page/end')
  async endPageVisit(@Body() dto: EndPageVisitDto, @Request() req?: any) {
    await this.analyticsService.assertOwnsSession(dto.session_id, req?.user?.username);
    try {
      const result = await this.analyticsService.endPageVisit(dto);
      return {
        success: result.success,
        message: result.success ? 'Page visit ended successfully' : 'Page tracking disabled',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`endPageVisit: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to end page visit',
      };
    }
  }

  // Feature usage tracking endpoint
  @Post('feature/usage')
  async trackFeatureUsage(@Body() dto: TrackFeatureUsageDto, @Request() req?: any) {
    await this.analyticsService.assertOwnsSession(dto.session_id, req?.user?.username);
    try {
      const result = await this.analyticsService.trackFeatureUsage(dto);
      return {
        success: result.success,
        usage_id: result.usage_id,
        message: result.success ? 'Feature usage tracked successfully' : 'Feature tracking disabled',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`trackFeatureUsage: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to track feature usage',
      };
    }
  }

  // Error tracking endpoints
  @Post('error/track')
  async trackError(@Body() dto: TrackErrorDto, @Request() req?: any) {
    await this.analyticsService.assertOwnsSession(dto.session_id, req?.user?.username);
    try {
      const result = await this.analyticsService.trackError(dto);
      return {
        success: result.success,
        error_id: result.error_id,
        message: result.success ? 'Error tracked successfully' : 'Error tracking failed',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`trackError: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to track error',
      };
    }
  }

  @Post('track/error')
  async trackErrorAlias(@Body() dto: TrackErrorDto, @Request() req?: any) {
    return this.trackError(dto, req);
  }

  @adminOnly()
  @Post('error/resolve')
  async resolveError(@Body() dto: ResolveErrorDto) {
    try {
      const result = await this.analyticsService.resolveError(dto);
      return {
        success: result.success,
        message: result.success ? 'Error resolved successfully' : 'Failed to resolve error',
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`resolveError: ${error?.message}`);
      throw new InternalServerErrorException('Failed to resolve error');
    }
  }

  // Configuration endpoints
  @Get('config')
  async getAnalyticsConfig() {
    try {
      const config = await this.analyticsService.getAnalyticsConfig();
      return {
        success: true,
        data: config,
        message: 'Analytics configuration retrieved successfully',
      };
    } catch (error) {
      // tracking posts must never break the app, so they still answer 200; the raw error text is no longer sent back
      this.logger.warn(`getAnalyticsConfig: ${error?.message}`);
      return {
        success: false,
        message: 'Failed to get analytics configuration',
      };
    }
  }

  @adminOnly()
  @Put('config')
  async updateAnalyticsConfig(@Body() dto: UpdateAnalyticsConfigDto) {
    try {
      const result = await this.analyticsService.updateAnalyticsConfig(dto);
      return {
        success: result.success,
        message: result.success ? 'Configuration updated successfully' : 'Failed to update configuration',
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`updateAnalyticsConfig: ${error?.message}`);
      throw new InternalServerErrorException('Failed to update analytics configuration');
    }
  }

  @adminOnly()
  @Put('settings')
  async updateAnalyticsSettings(@Body() settings: AnalyticsSettingsDto, @Request() req: any) {
    try {
      const updatedBy = req.user?.username || 'system';
      const result = await this.analyticsService.updateAnalyticsSettings(settings, updatedBy);
      return {
        success: result.success,
        message: result.success ? 'Settings updated successfully' : 'Failed to update settings',
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`updateAnalyticsSettings: ${error?.message}`);
      throw new InternalServerErrorException('Failed to update analytics settings');
    }
  }

  // Status endpoint
  @adminOnly()
  @Get('status')
  async getAnalyticsStatus() {
    try {
      const status = await this.analyticsService.getAnalyticsStatus();
      return {
        success: true,
        data: status,
        message: 'Analytics status retrieved successfully',
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`getAnalyticsStatus: ${error?.message}`);
      throw new InternalServerErrorException('Failed to get analytics status');
    }
  }

  // Health check endpoint
  @Get('health')
  async healthCheck() {
    return {
      success: true,
      message: 'Analytics service is running',
      timestamp: new Date().toISOString(),
    };
  }

  // User-specific analytics endpoints
  @adminOnly()
  @Get('user')
  async getUserAnalytics(@Query() query: UserAnalyticsQueryDto) {
    try {
      const result = await this.analyticsService.getUserAnalytics(query);
      return {
        success: result.success,
        data: result.data,
        message: result.message,
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`getUserAnalytics: ${error?.message}`);
      throw new InternalServerErrorException('Failed to get user analytics');
    }
  }

  @adminOnly()
  @Get('users')
  async getAllUsersAnalytics(@Query() query: BulkUserAnalyticsDto) {
    try {
      const result = await this.analyticsService.getAllUsersAnalytics(query);
      return {
        success: result.success,
        data: result.data,
        total: result.total,
        message: result.message,
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`getAllUsersAnalytics: ${error?.message}`);
      throw new InternalServerErrorException('Failed to get all users analytics');
    }
  }

  // Export user analytics data
  @adminOnly()
  @Get('user/export')
  async exportUserAnalytics(@Query() query: UserAnalyticsQueryDto) {
    try {
      const result = await this.analyticsService.getUserAnalytics({
        ...query,
        data_type: 'all',
        limit: 10000, // Large limit for export
      });

      if (!result.success) {
        return result;
      }

      // Format data for export
      const exportData = {
        export_info: {
          generated_at: new Date().toISOString(),
          user_info: result.data.user_info,
          date_range: {
            start_date: query.start_date,
            end_date: query.end_date,
          },
        },
        summary: result.data.summary,
        detailed_data: {
          sessions: result.data.sessions || [],
          page_visits: result.data.page_visits || [],
          feature_usage: result.data.feature_usage || [],
          errors: result.data.errors || [],
        },
      };

      return {
        success: true,
        data: exportData,
        message: 'User analytics exported successfully',
        export_format: 'json',
      };
    } catch (error) {
      // ES-942: a failure is an error answer (HTTP 500), not a 200 with success:false; the raw message (it can hold SQL text) stays in the log
      this.logger.error(`exportUserAnalytics: ${error?.message}`);
      throw new InternalServerErrorException('Failed to export user analytics');
    }
  }
}