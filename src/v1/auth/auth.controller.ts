import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from './guards/jwt.auth.guard';
import { CurrentUser } from './current-user.decorator';
import type { AuthenticatedUser } from './authenticated-user';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { LoginResponseDto } from './dto/login-response.dto';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { UpdateEmailDto } from './dto/update-email.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { AcceptLegalDto } from './dto/accept-legal.dto';
import { Audit } from '../audit/audit.decorator';

@Controller({ path: 'auth', version: '1' })
@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiOkResponse({
    description: 'Authenticated user returned successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
    example: {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Unauthorized',
    },
  })
  protected(@CurrentUser() user: AuthenticatedUser) {
    return user;
  }

  @Get('user-profile')
  @UseGuards(JwtAuthGuard)
  @ApiOkResponse({
    description: 'Authenticated user profile returned successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
    example: {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Unauthorized',
    },
  })
  async getUserProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getUserProfile(user);
  }

  @Patch('user-profile')
  @Audit('profile.update', { targetType: 'profile' })
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Update the authenticated user profile' })
  @ApiOkResponse({
    description: 'User profile updated successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiBadRequestResponse({
    description: 'Invalid profile payload.',
    type: ErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiConflictResponse({
    description: 'Username is already taken by another user.',
    type: ErrorResponseDto,
    example: {
      statusCode: 409,
      error: 'Conflict',
      message: 'Username is already taken',
    },
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to update user profile.',
    type: ErrorResponseDto,
  })
  async updateUserProfile(
    @Body() body: UpdateUserProfileDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.updateUserProfile(body, user);
  }

  @Patch('email')
  @Audit('profile.email_change', { targetType: 'profile' })
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Start a verified email change for the authenticated user',
  })
  @ApiOkResponse({
    description: 'Confirmation email sent; the change applies once confirmed.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiBadRequestResponse({
    description: 'Invalid or unavailable email address.',
    type: ErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiForbiddenResponse({
    description:
      'CropWatch (cropwatch.io / cropwatch.co.jp) accounts cannot change their email.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to start email change.',
    type: ErrorResponseDto,
  })
  async updateEmail(
    @Body() body: UpdateEmailDto,
    @CurrentUser() user: AuthenticatedUser,
    @Headers('authorization') authHeader?: string,
  ) {
    return this.authService.updateEmail(authHeader, body.email, user);
  }

  @Get('preferences')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Get the authenticated user preferences (creates on first access)',
  })
  @ApiOkResponse({
    description: 'User preferences returned successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to read preferences.',
    type: ErrorResponseDto,
  })
  async getPreferences(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getPreferences(user);
  }

  @Patch('preferences')
  @Audit('profile.preferences_update', { targetType: 'profile' })
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Update the authenticated user preferences' })
  @ApiOkResponse({
    description: 'User preferences updated successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiBadRequestResponse({
    description: 'Invalid preferences payload.',
    type: ErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to update preferences.',
    type: ErrorResponseDto,
  })
  async updatePreferences(
    @Body() body: UpdatePreferencesDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.updatePreferences(body, user);
  }

  @Get('legal-status')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Which legal documents (ToS/EULA/privacy) the user still has to accept',
  })
  @ApiOkResponse({
    description: 'Per-document acceptance status returned successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to read legal status.',
    type: ErrorResponseDto,
  })
  async getLegalStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getLegalStatus(user);
  }

  @Post('legal-acceptance')
  @Audit('legal.accept')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Record acceptance of the current version of the given legal documents',
  })
  @ApiOkResponse({
    description: 'Acceptance recorded; fresh legal status returned.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiBadRequestResponse({
    description: 'Invalid or unknown document kind.',
    type: ErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to record legal acceptance.',
    type: ErrorResponseDto,
  })
  async acceptLegal(
    @Body() body: AcceptLegalDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.authService.acceptLegal(body, user);
  }

  @Get('whats-new')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Whether the user should see the "What\'s New" dialog',
  })
  @ApiOkResponse({
    description: 'Announcement release status returned successfully.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to read whats-new status.',
    type: ErrorResponseDto,
  })
  async getWhatsNewStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getWhatsNewStatus(user);
  }

  @Post('whats-new/seen')
  @Audit('whats_new.seen')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary: 'Mark the current "What\'s New" release as seen by the user',
  })
  @ApiOkResponse({
    description: 'Seen state recorded; fresh status returned.',
    schema: { type: 'object', additionalProperties: true },
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to record whats-new seen state.',
    type: ErrorResponseDto,
  })
  async markWhatsNewSeen(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.markWhatsNewSeen(user);
  }

  @Throttle({ default: { limit: 2, ttl: 60000 } })
  @Post('login')
  @Audit('auth.login')
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiOkResponse({
    description: 'Login successful. Returns access token and user data.',
    type: LoginResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid login payload.',
    type: ErrorResponseDto,
    example: {
      statusCode: 400,
      error: 'Bad Request',
      message: 'Validation failed',
    },
  })
  @ApiUnauthorizedResponse({
    description: 'Invalid email or password.',
    type: ErrorResponseDto,
    example: {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid email or password',
    },
  })
  @ApiInternalServerErrorResponse({
    description: 'Failed to login.',
    type: ErrorResponseDto,
    example: {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'Failed to login',
    },
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        email: { type: 'string', example: 'user@example.com' },
        password: { type: 'string', example: 'StrongPassword123!' },
      },
      required: ['email', 'password'],
    },
  })
  async login(@Body() body: { email: string; password: string }) {
    return this.authService.loginWithPassword(body.email, body.password);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(204)
  @Audit('auth.logout')
  @ApiOperation({
    summary: 'Sign out this session (other devices stay signed in)',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing or invalid bearer token.',
    type: ErrorResponseDto,
  })
  async logout(@Headers('authorization') authHeader?: string): Promise<void> {
    await this.authService.logout(authHeader);
  }
}
