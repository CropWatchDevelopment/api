import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AccountRemovalService,
  type AccountRemovalChallenge,
} from './account-removal.service';
import { RequestAccountRemovalDto } from './dto/request-account-removal.dto';
import { Audit } from '../audit/audit.decorator';
import { LimitPerClient } from '../common/guards/user-throttler.guard';

// Public, unauthenticated endpoints, so these tight limits count per client
// address (LimitPerClient): the browser's own, also when the web app's server
// makes the call for it.
@ApiTags('account-removal')
@Controller({ path: 'account-removal', version: '1' })
export class AccountRemovalController {
  constructor(private readonly accountRemovalService: AccountRemovalService) {}

  @LimitPerClient(10)
  @Get('challenge')
  @ApiOperation({
    summary: 'Issue a human-verification math challenge (public)',
  })
  getChallenge(): AccountRemovalChallenge {
    return this.accountRemovalService.createChallenge();
  }

  @LimitPerClient(3)
  @Post('request')
  @Audit('account.removal_request')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Submit an account removal request (public; emails the operators)',
  })
  async submitRequest(
    @Body() body: RequestAccountRemovalDto,
  ): Promise<{ requested: boolean }> {
    this.accountRemovalService.verifyChallenge(body.answer, body.token);
    await this.accountRemovalService.sendRemovalRequest(
      body.email,
      body.message,
    );
    return { requested: true };
  }
}
