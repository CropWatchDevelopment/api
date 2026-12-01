import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiQuery,
  ApiSecurity,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { CommunicationMethodDto } from './dto/communication-method.dto';
import { ReportFormContextDto } from './dto/report-form-context.dto';
import { ReportTemplateDto } from './dto/report-template.dto';
import { ReportTemplateHistoryItemDto } from './dto/report-template-history-item.dto';
import { ReportRegenerationItemDto } from './dto/report-regeneration-item.dto';
import { RequestReportRegenerationDto } from './dto/request-report-regeneration.dto';
import { SaveReportTemplateDto } from './dto/save-report-template.dto';
import { ReportsService } from './reports.service';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { Audit } from '../audit/audit.decorator';

@ApiBearerAuth('bearerAuth')
@ApiSecurity('apiKey')
@Controller({ path: 'reports', version: '1' })
@UseGuards(JwtAuthGuard)
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}
  @ApiOkResponse({
    description: 'Lists every report template visible to the current user.',
    type: ReportTemplateDto,
    isArray: true,
  })
  @ApiQuery({
    name: 'search',
    description: 'Filter templates by name, description, or assigned device.',
    required: false,
  })
  @Get()
  findAll(
    @CurrentUser() user: AuthenticatedUser,
    @Query('search') search?: string,
  ) {
    return this.reportsService.findAll(user, search);
  }
  @ApiOkResponse({
    description:
      'Lists every communication method a report template recipient can use.',
    type: CommunicationMethodDto,
    isArray: true,
  })
  @Get('communication-methods')
  findAllCommunicationMethods() {
    return this.reportsService.findAllCommunicationMethods();
  }
  @ApiOkResponse({
    description:
      'Bundled data needed to render the reports create/edit form: devices (with cw_locations join), locations, communication methods, and optionally a template.',
    type: ReportFormContextDto,
  })
  @ApiQuery({
    name: 'templateId',
    description:
      'When provided, the matching report template is included in the response.',
    required: false,
    type: Number,
  })
  @Get('form-context')
  getFormContext(
    @CurrentUser() user: AuthenticatedUser,
    @Query('templateId') templateId?: string,
  ) {
    const parsed = templateId !== undefined ? Number(templateId) : NaN;
    const id = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    return this.reportsService.getFormContext(user, id);
  }
  @ApiOkResponse({
    description:
      'Returns a signed URL to download a generated report PDF for a device the user can view.',
    schema: {
      type: 'object',
      properties: { url: { type: 'string' } },
    },
  })
  @Get('download/:dev_eui/:reportName')
  @Audit('report.download', { targetType: 'report', targetParam: 'reportName' })
  download(
    @Param('dev_eui') devEui: string,
    @Param('reportName') reportName: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.getDownloadUrl(devEui, reportName, user);
  }
  @ApiOkResponse({
    description:
      "Lists generated report PDFs across the template's assigned devices, newest first.",
    type: ReportTemplateHistoryItemDto,
    isArray: true,
  })
  @Get(':id/history')
  findHistory(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.getHistory(id, user);
  }
  @ApiOkResponse({
    description:
      'Lists queued (pending/processing) regenerations for the template, newest first. Used by the history dialog to badge reports slated for regeneration.',
    type: ReportRegenerationItemDto,
    isArray: true,
  })
  @Get(':id/regenerations')
  findRegenerations(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.getRegenerations(id, user);
  }
  @ApiOkResponse({
    description:
      'Queues regeneration of a generated report PDF after note edits. The CW-Reports cron picks the row up on its next scheduled run; the regenerated PDF is stored next to the original and never emailed.',
    type: ReportRegenerationItemDto,
    isArray: false,
  })
  @ApiBody({ type: RequestReportRegenerationDto })
  @Post(':id/regenerate')
  @Audit('report.regenerate', { targetType: 'report_template' })
  requestRegeneration(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RequestReportRegenerationDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.requestRegeneration(id, body, user);
  }
  @ApiOkResponse({
    description: 'Returns a single report template the user can view.',
    type: ReportTemplateDto,
    isArray: false,
  })
  @Get(':id')
  findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.findOne(id, user);
  }
  @ApiOkResponse({
    description:
      'Creates a report template and assigns it to the listed devices.',
    type: ReportTemplateDto,
    isArray: false,
  })
  @ApiBody({ type: SaveReportTemplateDto })
  @Post()
  @Audit('report_template.create', {
    targetType: 'report_template',
    resultId: 'id',
  })
  create(
    @Body() body: SaveReportTemplateDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.create(body, user);
  }
  @ApiOkResponse({
    description: 'Replaces a report template with the provided configuration.',
    type: ReportTemplateDto,
    isArray: false,
  })
  @ApiBody({ type: SaveReportTemplateDto })
  @Patch(':id')
  @Audit('report_template.update', { targetType: 'report_template' })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SaveReportTemplateDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.update(id, body, user);
  }
  @ApiOkResponse({
    description: 'Deletes a report template the user manages.',
    schema: {
      type: 'object',
      properties: { id: { type: 'number' } },
    },
  })
  @Delete(':id')
  @Audit('report_template.delete', { targetType: 'report_template' })
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.reportsService.remove(id, user);
  }
}
