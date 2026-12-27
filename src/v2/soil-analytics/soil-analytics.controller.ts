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
import { SoilAnalyticsQueryDto } from './dto/soil-analytics-query.dto';
import { SoilAnalyticsDto } from './dto/soil-analytics.dto';
import { SoilAnalyticsService } from './soil-analytics.service';

@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@Controller({ path: 'soil', version: '2' })
@UseGuards(JwtAuthGuard)
export class SoilAnalyticsController {
  constructor(private readonly soilAnalytics: SoilAnalyticsService) {}

  @Get(':dev_eui/analytics')
  @ApiOperation({
    summary: 'A soil sensor over a period',
    description:
      "Averages, daily values and the average day of one soil sensor over up to 31 days, with the crop's targets. Ask once per sensor and period to compare two of them.",
  })
  @ApiParam({ name: 'dev_eui', description: 'Device dev_eui' })
  @ApiOkResponse({ type: SoilAnalyticsDto })
  @ApiBadRequestResponse({
    description:
      'Invalid dates or time zone, more than 31 days, or not a soil sensor.',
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
    @Query() query: SoilAnalyticsQueryDto,
  ): Promise<SoilAnalyticsDto> {
    return this.soilAnalytics.getAnalytics(user, devEui, query);
  }
}
