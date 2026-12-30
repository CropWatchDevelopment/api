import {
  Controller,
  Get,
  Headers,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiSecurity,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { DashboardService } from './dashboard.service';
import { DashboardQuery } from './dashboard.types';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/authenticated-user';

@Controller({ path: 'dashboard', version: '1' })
@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('devices')
  @ApiOperation({
    summary:
      'Paginated list of devices the user can see, with latest primary/secondary readings',
  })
  @ApiQuery({ name: 'skip', required: false })
  @ApiQuery({ name: 'take', required: false })
  @ApiQuery({ name: 'group', required: false })
  @ApiQuery({ name: 'name', required: false })
  @ApiQuery({ name: 'location', required: false })
  @ApiQuery({ name: 'locationGroup', required: false })
  @ApiHeader({
    name: 'accept-language',
    required: false,
    description:
      'Sort language for names: English (en…), Spanish (es…), Vietnamese (vi…) or Japanese (default).',
  })
  async getDevices(
    @CurrentUser() user: AuthenticatedUser,
    @Query() q: Record<string, string | undefined>,
    @Headers('accept-language') acceptLanguage?: string,
  ) {
    const query: DashboardQuery = {
      skip: q.skip ? Number(q.skip) : undefined,
      take: q.take ? Number(q.take) : undefined,
      group: q.group?.trim() || undefined,
      name: q.name?.trim() || undefined,
      location: q.location?.trim() || undefined,
      locationGroup: q.locationGroup?.trim() || undefined,
      locale: acceptLanguage,
    };
    return this.dashboardService.getDevices(user, query);
  }

  @Get('locations')
  @ApiOperation({
    summary:
      'Paginated list of locations the user can see, each with its devices and latest readings',
  })
  @ApiQuery({ name: 'skip', required: false })
  @ApiQuery({ name: 'take', required: false })
  @ApiQuery({ name: 'group', required: false })
  @ApiQuery({ name: 'name', required: false })
  @ApiQuery({ name: 'location', required: false })
  @ApiQuery({ name: 'locationGroup', required: false })
  @ApiHeader({
    name: 'accept-language',
    required: false,
    description:
      'Sort language for names: English (en…), Spanish (es…), Vietnamese (vi…) or Japanese (default).',
  })
  async getLocations(
    @CurrentUser() user: AuthenticatedUser,
    @Query() q: Record<string, string | undefined>,
    @Headers('accept-language') acceptLanguage?: string,
  ) {
    const query: DashboardQuery = {
      skip: q.skip ? Number(q.skip) : undefined,
      take: q.take ? Number(q.take) : undefined,
      group: q.group?.trim() || undefined,
      name: q.name?.trim() || undefined,
      location: q.location?.trim() || undefined,
      locationGroup: q.locationGroup?.trim() || undefined,
      locale: acceptLanguage,
    };
    return this.dashboardService.getLocations(user, query);
  }

  @Get('devices/:dev_eui/latest')
  @ApiOperation({
    summary:
      'Latest full data row for a single device (all columns from its data_table_v2)',
  })
  @ApiParam({ name: 'dev_eui', required: true })
  async getLatest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('dev_eui') devEui: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const row = await this.dashboardService.getLatest(user, devEui);
    if (row === null) {
      res.status(204);
      return;
    }
    return row;
  }
}
