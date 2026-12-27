import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { StaffGuard } from '../auth/guards/staff.guard';
import { AdminUsersService, type AdminUser } from './admin-users.service';

/** The Users tab of the web app's Admin page, for CropWatch staff only. */
@Controller({ path: 'admin/users', version: '1' })
@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@UseGuards(JwtAuthGuard, StaffGuard)
export class AdminUsersController {
  constructor(private readonly adminUsersService: AdminUsersService) {}

  @Get()
  @ApiOperation({
    summary:
      'Every account: last activity, last login, creation date, ban and requests per day (staff)',
  })
  listUsers(): Promise<AdminUser[]> {
    return this.adminUsersService.listUsers();
  }
}
