import { Injectable } from '@nestjs/common';
import { Tool, type Context } from '@rekog/mcp-nest';
import { z } from 'zod';
import { RulesService } from '../../rules/rules.service';
import {
  json,
  minutesSince,
  readOnly,
  withValues,
  type AuthedRequest,
} from './tool-helpers';

/** Read-only MCP tool over the alarms of the rules (see DeviceMcpTools). */
@Injectable()
export class AlarmMcpTools {
  constructor(private readonly rulesService: RulesService) {}

  @Tool({
    name: 'list_active_alarms',
    description:
      'List the alarms that are on now, for the devices the user can see: the ' +
      'rule, its limits, the device and since when. Use it for questions such ' +
      'as "is anything wrong?". An alarm turns off when the value reaches ' +
      'reset_value again. A device that is offline does not show up here: use ' +
      'get_latest_readings for that.',
    parameters: z.object({}),
    annotations: readOnly('List Active Alarms'),
  })
  async listActiveAlarms(
    _arguments: object,
    _context: Context,
    request: AuthedRequest,
  ) {
    const rules = await this.rulesService.findAllTriggered(request.user);
    const alarms = rules.flatMap((rule) =>
      rule.assignments.map((assignment) =>
        withValues({
          rule: rule.name,
          rule_paused: !rule.isActive || !assignment.isActive || null,
          limits: rule.criteria.map((criterion) => ({
            value: criterion.subject,
            operator: criterion.operator,
            limit: criterion.triggerValue,
            reset_value: criterion.resetValue,
          })),
          dev_eui: assignment.devEui,
          device_name: assignment.deviceName,
          location_name: assignment.locationName,
          since: assignment.state?.lastTriggeredAt,
          minutes_on: minutesSince(assignment.state?.lastTriggeredAt),
        }),
      ),
    );
    return json({ total: alarms.length, alarms });
  }
}
