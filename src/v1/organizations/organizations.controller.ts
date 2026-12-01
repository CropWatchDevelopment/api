import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiSecurity } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { OrganizationsService } from './organizations.service';
import {
  CreateInviteDto,
  CreateLinkRequestDto,
  UpdateMemberDto,
  UpdateOrgDto,
} from './dto/organizations.dtos';
import { Audit } from '../audit/audit.decorator';

@Controller({ path: 'orgs', version: '1' })
@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@UseGuards(JwtAuthGuard)
export class OrganizationsController {
  constructor(private readonly organizationsService: OrganizationsService) {}

  @Get(':orgId')
  @ApiOperation({ summary: "An organization's basics and the caller's role" })
  getOrg(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ) {
    return this.organizationsService.getOrg(user, orgId);
  }

  @Patch(':orgId')
  @Audit('org.rename', { targetType: 'organization', targetParam: 'orgId' })
  @ApiOperation({ summary: 'Rename the organization (owner only)' })
  renameOrg(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: UpdateOrgDto,
  ) {
    return this.organizationsService.renameOrg(user, orgId, dto.name);
  }

  @Post(':orgId/upgrade')
  @Audit('org.upgrade', { targetType: 'organization', targetParam: 'orgId' })
  @ApiOperation({ summary: 'Convert a personal org to a company (owner only)' })
  upgradeOrg(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: UpdateOrgDto,
  ) {
    return this.organizationsService.upgradeOrg(user, orgId, dto.name);
  }

  // --- members -------------------------------------------------------------

  @Get(':orgId/members')
  listMembers(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ) {
    return this.organizationsService.listMembers(user, orgId);
  }

  @Patch(':orgId/members/:userId')
  @Audit('org.member_update', {
    targetType: 'org_member',
    targetParam: 'userId',
  })
  updateMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() dto: UpdateMemberDto,
  ) {
    return this.organizationsService.updateMember(user, orgId, userId, dto);
  }

  @Post(':orgId/members/:userId/suspend')
  @Audit('org.member_suspend', {
    targetType: 'org_member',
    targetParam: 'userId',
  })
  suspendMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ) {
    return this.organizationsService.suspendMember(user, orgId, userId);
  }

  @Post(':orgId/members/:userId/reinstate')
  @Audit('org.member_reinstate', {
    targetType: 'org_member',
    targetParam: 'userId',
  })
  reinstateMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ) {
    return this.organizationsService.reinstateMember(user, orgId, userId);
  }

  @Delete(':orgId/members/:userId')
  @Audit('org.member_remove', {
    targetType: 'org_member',
    targetParam: 'userId',
  })
  @ApiOperation({ summary: 'Remove a member, or leave the organization' })
  removeMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
  ) {
    return this.organizationsService.removeMember(user, orgId, userId);
  }

  // --- invites -------------------------------------------------------------

  @Post(':orgId/invites')
  @Audit('org.invite_create', { targetType: 'org_invite', resultId: 'id' })
  createInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: CreateInviteDto,
  ) {
    return this.organizationsService.createInvite(user, orgId, dto);
  }

  @Get(':orgId/invites')
  listInvites(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ) {
    return this.organizationsService.listInvites(user, orgId);
  }

  @Delete(':orgId/invites/:inviteId')
  @Audit('org.invite_revoke', {
    targetType: 'org_invite',
    targetParam: 'inviteId',
  })
  revokeInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('inviteId', new ParseUUIDPipe()) inviteId: string,
  ) {
    return this.organizationsService.revokeInvite(user, orgId, inviteId);
  }

  @Post(':orgId/invites/:inviteId/resend')
  @Audit('org.invite_resend', {
    targetType: 'org_invite',
    targetParam: 'inviteId',
  })
  resendInvite(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('inviteId', new ParseUUIDPipe()) inviteId: string,
  ) {
    return this.organizationsService.resendInvite(user, orgId, inviteId);
  }

  // --- parent / sub-organizations ------------------------------------------

  @Get(':orgId/children')
  listChildren(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ) {
    return this.organizationsService.listChildren(user, orgId);
  }

  @Post(':orgId/children/requests')
  @Audit('org.link_request_create', {
    targetType: 'organization',
    targetParam: 'orgId',
  })
  createLinkRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Body() dto: CreateLinkRequestDto,
  ) {
    return this.organizationsService.createLinkRequest(user, orgId, dto);
  }

  @Get(':orgId/parent-requests')
  listParentRequests(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
  ) {
    return this.organizationsService.listParentRequests(user, orgId);
  }

  @Post(':orgId/parent-requests/:requestId/accept')
  @Audit('org.link_request_accept', {
    targetType: 'org_link_request',
    targetParam: 'requestId',
  })
  acceptParentRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
  ) {
    return this.organizationsService.decideParentRequest(
      user,
      orgId,
      requestId,
      true,
    );
  }

  @Post(':orgId/parent-requests/:requestId/decline')
  @Audit('org.link_request_decline', {
    targetType: 'org_link_request',
    targetParam: 'requestId',
  })
  declineParentRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
  ) {
    return this.organizationsService.decideParentRequest(
      user,
      orgId,
      requestId,
      false,
    );
  }

  @Delete(':orgId/children/:childId')
  @Audit('org.unlink_child', {
    targetType: 'organization',
    targetParam: 'childId',
  })
  @ApiOperation({ summary: 'Unlink a child org (parent owner or staff)' })
  unlinkChild(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orgId', new ParseUUIDPipe()) orgId: string,
    @Param('childId', new ParseUUIDPipe()) childId: string,
  ) {
    return this.organizationsService.unlinkChild(user, orgId, childId);
  }
}
