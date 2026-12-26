import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiSecurity } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { OrganizationsService } from './organizations.service';
import { Audit } from '../audit/audit.decorator';
import { LimitPerClient } from '../common/guards/user-throttler.guard';

@Controller({ path: 'invites', version: '1' })
export class InvitesController {
  constructor(private readonly organizationsService: OrganizationsService) {}

  /**
   * Public preview of an invite. Unauthenticated by design (the invitee may
   * have no account yet); throttled per client address (LimitPerClient),
   * mirroring the account-removal endpoints. The response masks the invitee
   * email and never confirms whether an account exists.
   */
  @Get(':token')
  @LimitPerClient(10)
  @ApiOperation({ summary: 'Public invite preview (masked, throttled)' })
  previewInvite(@Param('token') token: string) {
    return this.organizationsService.previewInvite(token);
  }

  @Post(':token/accept')
  @Audit('org.invite_accept', { targetType: 'org_invite' })
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiSecurity('apiKey')
  // blockDuration = ttl, as in LimitPerClient.
  @Throttle({ default: { ttl: 60_000, limit: 10, blockDuration: 60_000 } })
  @ApiOperation({
    summary:
      'Accept an invite (logged-in email must match; 409 while the caller holds another full membership or a non-empty personal org)',
  })
  acceptInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('token') token: string,
  ) {
    return this.organizationsService.acceptInvite(user, token);
  }
}
