import {
  Controller,
  Get,
  Header,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiSecurity,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthenticatedUser } from '../../v1/auth/authenticated-user';
import { CurrentUser } from '../../v1/auth/current-user.decorator';
import { JwtAuthGuard } from '../../v1/auth/guards/jwt.auth.guard';
import { ErrorResponseDto } from '../../v1/common/dto/error-response.dto';
import { SensorAnalyticsQueryDto } from './dto/sensor-analytics-query.dto';
import { SensorAnalyticsDto } from './dto/sensor-analytics.dto';
import { SensorAnalyticsService } from './sensor-analytics.service';

@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@Controller({ path: 'devices', version: '2' })
@UseGuards(JwtAuthGuard)
export class SensorAnalyticsController {
  constructor(private readonly sensorAnalytics: SensorAnalyticsService) {}

  @Get(':dev_eui/analytics')
  @ApiOperation({
    summary: 'A sensor over a period',
    description:
      "Averages, daily values and the average day of one sensor over up to 31 days, with the crop's targets. Works for air, CO₂, weather, soil and water level sensors and for people and vehicle counters; what a sensor does not measure is null. Ask once per sensor and period to compare two of them.",
  })
  @ApiParam({ name: 'dev_eui', description: 'Device dev_eui' })
  @ApiOkResponse({ type: SensorAnalyticsDto })
  @ApiBadRequestResponse({
    description:
      'Invalid dates or time zone, more than 31 days, or a device without measurements (a relay).',
    type: ErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'No such sensor, or not visible to the caller.',
    type: ErrorResponseDto,
  })
  @Header('Cache-Control', 'private, max-age=300')
  @Header('Vary', 'Authorization')
  getAnalytics(
    @Param('dev_eui') devEui: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: SensorAnalyticsQueryDto,
  ): Promise<SensorAnalyticsDto> {
    return this.sensorAnalytics.getAnalytics(user, devEui, query);
  }
}
