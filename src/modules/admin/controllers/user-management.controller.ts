import { ParseOptionalBoolPipe, IntRangePipe, ParseIdPipe } from '../../../common/pipes/query-parse.pipes';
import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Req,
  UseGuards,
  ParseIntPipe,
  DefaultValuePipe,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiParam,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../../auth/guards/role.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { AlertBridge } from '../../alerts/alert-bridge';
import { UserRole, UserPermission } from '../../auth/entities/user.entity';
import { UserResponseDto } from '../../auth/dto';
import { UserManagementService } from '../services/user-management.service';
import {
  CreateUserDto,
  UpdateUserDto,
  AdminChangePasswordDto,
  UserActivityDto,
  UserActivityResponseDto,
  RolePermissionsDto,
  UpdateUserRoleDto,
} from '../dto';
import { RequireMenuAction } from '../../auth/guards/menu-right.guard';

/** ES-942: days is a whole number from 1 to 365; it used to fall back to 30 or 1 silently. */
const daysOrThrow = (raw?: string): number => {
  if (raw === undefined || raw === '') return 30;
  if (!/^\d+$/.test(raw.trim())) throw new BadRequestException('days must be a whole number from 1 to 365');
  const n = Number(raw);
  if (n < 1 || n > 365) throw new BadRequestException('days must be a whole number from 1 to 365');
  return n;
};

@ApiTags('User Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RoleGuard, PermissionsGuard)
@Controller('admin/users')
export class UserManagementController {
  constructor(private readonly userManagementService: UserManagementService) { }

  @RequireMenuAction('USER_MANAGEMENT')
  @Post()
  // ES-787: the Create / Modify Users window right is the gate; a fixed role list used to overrule it (the service still
  // refuses to hand out the SYSTEM / ADMINISTRATOR levels to anyone but an administrator).
  @ApiOperation({ summary: 'Create a new user' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'User created successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'Username or email already exists',
  })
  async createUser(@Body() createUserDto: CreateUserDto, @CurrentUser() actor: any): Promise<UserResponseDto> {
    const created = await this.userManagementService.createUser(createUserDto, actor);
    try {
      AlertBridge.get()?.userCreated({ by: actor?.username, username: (created as any).username ?? createUserDto.username, role: (created as any).role ?? (createUserDto as any).role });
    } catch { /* alerting must never affect user admin */ }
    return created;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get()
  @ApiOperation({ summary: 'Get all users with pagination and filtering' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiQuery({ name: 'role', required: false, enum: UserRole, description: 'Filter by role' })
  @ApiQuery({ name: 'isActive', required: false, type: Boolean, description: 'Filter by active status' })
  @ApiQuery({ name: 'username', required: false, type: String, description: 'Filter by username (partial match)' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Users retrieved successfully',
  })
  // 5.4 fix: same DefaultValuePipe+ParseIntPipe fix as day-end/processes —
  // plain JS default parameters don't reliably apply to @Query() here.
  async findAllUsers(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe, new IntRangePipe('page', 1, 1000000)) page: number,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe, new IntRangePipe('limit', 1, 100)) limit: number,
    @Query('role') role?: UserRole,
    @Query('isActive', ParseOptionalBoolPipe) isActive?: boolean | string,
    @Query('username') username?: string,
  ) {
    return this.userManagementService.findAllUsers(page, limit, role, isActive as boolean | undefined, username);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get('roles/permissions')
  @ApiOperation({ summary: 'Get role permissions mapping' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Role permissions retrieved successfully',
    type: [RolePermissionsDto],
  })
  async getRolePermissions(): Promise<RolePermissionsDto[]> {
    return this.userManagementService.getRolePermissions();
  }

  @RequireMenuAction('USER_MANAGEMENT') // ES-786: reading needs the window right too, not only changing
  @Get('activities')
  @Roles(UserRole.ADMIN, UserRole.BRANCH_MANAGER)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Get all user activities' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User activities retrieved successfully',
  })
  // 5.4 fix: same DefaultValuePipe+ParseIntPipe fix as day-end/processes.
  async getAllUserActivities(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe, new IntRangePipe('page', 1, 1000000)) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe, new IntRangePipe('limit', 1, 100)) limit: number,
  ) {
    return this.userManagementService.getAllUserActivities(page, limit);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get(':id/menu-rights')
  @ApiOperation({ summary: "One user's window rights: granted, level defaults and every window (ES-645)" })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  async getUserMenuRights(@Param('id', ParseIdPipe) id: number) {
    return this.userManagementService.getUserMenuRights(id);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Put(':id/menu-rights')
  @ApiOperation({ summary: "Set one user's own window rights (ES-645)" })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  async setUserMenuRights(
    @Param('id', ParseIdPipe) id: number,
    @Body() body: { menuIds: number[] },
    @CurrentUser() actor: any,
  ) {
    const target: any = await this.userManagementService.findUserById(id).catch(() => null);
    const result = await this.userManagementService.setUserMenuRights(id, body?.menuIds, Number(actor?.id ?? actor?.userid));
    try {
      AlertBridge.get()?.userChanged({ by: actor?.username, username: target?.username ?? `#${id}`, changes: ['window rights'] });
    } catch { /* alerting must never affect user admin */ }
    return result;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get(':id')
  @ApiOperation({ summary: 'Get user by ID' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User retrieved successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async findUserById(@Param('id', ParseIdPipe) id: number): Promise<UserResponseDto> {
    return this.userManagementService.findUserById(id);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Put(':id')
  @ApiOperation({ summary: 'Update user information' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User updated successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async updateUser(
    @Param('id', ParseIdPipe) id: number,
    @Body() updateUserDto: UpdateUserDto,
    @CurrentUser() actor: any,
  ): Promise<UserResponseDto> {
    const updated = await this.userManagementService.updateUser(id, updateUserDto, Number(actor?.id ?? actor?.userid));
    try {
      const dto: any = updateUserDto;
      const name = (updated as any).username ?? dto.username ?? `#${id}`;
      const changes = [
        dto.role && `role → ${String(dto.role).toLowerCase()}`,
        dto.isActive !== undefined && (dto.isActive ? 'enabled' : 'disabled'),
        dto.allowPassTransactions !== undefined && `pass transactions ${dto.allowPassTransactions ? 'allowed' : 'blocked'}`,
        dto.permissions && 'permissions',
        (dto.username || dto.email !== undefined || dto.firstName !== undefined || dto.lastName !== undefined) && 'details',
      ].filter(Boolean) as string[];
      AlertBridge.get()?.userChanged({ by: actor?.username, username: name, changes });
      if (dto.password) AlertBridge.get()?.passwordChanged({ by: actor?.username, username: name, self: false });
    } catch { /* alerting must never affect user admin */ }
    return updated;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Delete(':id')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Delete user' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User deleted successfully',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async deleteUser(@Param('id', ParseIdPipe) id: number, @CurrentUser() actor: any): Promise<{ message: string }> {
    // The name is gone once the user is deleted, so read it first.
    const target: any = await this.userManagementService.findUserById(id).catch(() => null);
    const result = await this.userManagementService.deleteUser(id, Number(actor?.id ?? actor?.userid));
    try {
      AlertBridge.get()?.userDeleted({ by: actor?.username, username: target?.username ?? `#${id}` });
    } catch { /* alerting must never affect user admin */ }
    return result;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Put(':id/password')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Change user password (admin)' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Password changed successfully',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async adminChangeUserPassword(
    @Param('id', ParseIdPipe) id: number,
    @Body() adminChangePasswordDto: AdminChangePasswordDto,
    @CurrentUser() actor: any,
  ): Promise<{ message: string }> {
    const target: any = await this.userManagementService.findUserById(id).catch(() => null);
    const result = await this.userManagementService.adminChangeUserPassword(id, adminChangePasswordDto, Number(actor?.id ?? actor?.userid));
    try {
      AlertBridge.get()?.passwordChanged({ by: actor?.username, username: target?.username ?? `#${id}`, self: false });
    } catch { /* alerting must never affect user admin */ }
    return result;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Put(':id/role')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Update user role and permissions' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User role updated successfully',
    type: UserResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async updateUserRole(
    @Param('id', ParseIdPipe) id: number,
    @Body() updateUserRoleDto: UpdateUserRoleDto,
    @CurrentUser() actor: any,
  ): Promise<UserResponseDto> {
    const updated = await this.userManagementService.updateUserRole(id, updateUserRoleDto, Number(actor?.id ?? actor?.userid));
    try {
      AlertBridge.get()?.userChanged({
        by: actor?.username,
        username: (updated as any).username ?? `#${id}`,
        changes: [`role → ${String((updateUserRoleDto as any).role).toLowerCase()}`],
      });
    } catch { /* alerting must never affect user admin */ }
    return updated;
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Post(':id/activities')
  @Roles(UserRole.ADMIN, UserRole.BRANCH_MANAGER)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Log user activity' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'Activity logged successfully',
    type: UserActivityResponseDto,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'User not found',
  })
  async logUserActivity(
    @Param('id', ParseIdPipe) id: number,
    @Body() activityDto: UserActivityDto,
    @Req() req?: any,
  ): Promise<UserActivityResponseDto> {
    // ES-992: the address and browser are what the server saw, not what the body claims
    const seen = { ...activityDto, ipAddress: req?.ip ?? undefined, userAgent: req?.headers?.['user-agent'] ?? undefined };
    return this.userManagementService.logUserActivity(id, seen);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get(':id/activities')
  @Roles(UserRole.ADMIN, UserRole.BRANCH_MANAGER)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Get user activities' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'User activities retrieved successfully',
  })
  // 5.4 fix: same DefaultValuePipe+ParseIntPipe fix as day-end/processes.
  async getUserActivities(
    @Param('id', ParseIdPipe) id: number,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe, new IntRangePipe('page', 1, 1000000)) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe, new IntRangePipe('limit', 1, 100)) limit: number,
  ) {
    return this.userManagementService.getUserActivities(id, page, limit);
  }

  @RequireMenuAction('USER_MANAGEMENT')
  @Get(':id/login-history')
  @Roles(UserRole.ADMIN, UserRole.BRANCH_MANAGER)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Get a user login/logout history (audit trail)' })
  @ApiParam({ name: 'id', type: Number, description: 'User ID' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page' })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Login history retrieved successfully',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'No login records found for user',
  })
  // 5.4 fix: same DefaultValuePipe+ParseIntPipe fix as day-end/processes.
  async getUserLoginHistory(
    @Param('id', ParseIdPipe) id: number,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe, new IntRangePipe('page', 1, 1000000)) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe, new IntRangePipe('limit', 1, 100)) limit: number,
  ) {
    return this.userManagementService.getUserLoginHistory(id, page, limit);
  }

  // ES-793: PUT /admin/users/change-password was declared after PUT :id and could never be reached; the screens use
  // /auth/change-password, so the dead handler is gone.

  @RequireMenuAction('LOGOUT_USER', 'USER_MANAGEMENT')
  @Post('active-sessions/terminate')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Force logout a user session (Admin)' })
  @ApiResponse({ status: 200, description: 'Session terminated' })
  // 4.4 fix: a missing username crashed with 500 "Cannot read properties of
  // undefined (reading 'trim')" inside the service — confirmed live.
  async forceLogout(@Body('username') username: string): Promise<{ message: string }> {
    if (!username) {
      throw new BadRequestException('username is required');
    }
    if (typeof username !== 'string') {
      throw new BadRequestException('username must be a text'); // ES-958: a number or object reached username.trim() and answered 500
    }
    return this.userManagementService.forceLogoutUser(username);
  }

  @Get('active-sessions/live')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Every enabled user as a card, live ones first (Logout User, Live users)' })
  async getLiveUsers() {
    return this.userManagementService.getLiveUsers();
  }

  @Get('active-sessions/analytics')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Sign-in analytics over the last N days (Logout User, Analytics)' })
  async getSessionAnalytics(@Query('days') days?: string) {
    return this.userManagementService.getSessionAnalytics(daysOrThrow(days));
  }

  @Get('active-sessions/matrix')
  @Roles(UserRole.ADMIN)
  @RequirePermissions(UserPermission.MANAGE_USERS)
  @ApiOperation({ summary: 'Get all active user sessions' })
  @ApiResponse({ status: 200, description: 'Active sessions retrieved' })
  async getActiveSessions(): Promise<any[]> {
    return this.userManagementService.getActiveSessions();
  }
}
