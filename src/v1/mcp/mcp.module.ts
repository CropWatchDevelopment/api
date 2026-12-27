import { Module } from '@nestjs/common';
import { McpModule, McpTransportType } from '@rekog/mcp-nest';
import { AuthModule } from '../auth/auth.module';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { DevicesModule } from '../devices/devices.module';
import { RulesModule } from '../rules/rules.module';
import { AlarmMcpTools } from './tools/alarms.tools';
import { DeviceMcpTools } from './tools/devices.tools';

/**
 * Exposes the CropWatch API over the Model Context Protocol (MCP) so MCP clients
 * (Claude Desktop/Code, Cursor, etc.) can call it as tools.
 *
 * - Transport: Streamable HTTP at `/v1/mcp`, without sessions (the library's
 *   default), so any instance on Vercel can answer any request.
 * - Auth: reuses the existing Passport JWT guard. `allowUnauthenticatedAccess`
 *   is left at its default (false), so every tool requires a valid Supabase
 *   bearer token, exactly like the REST controllers.
 *
 * To add more tools: create another `@Injectable()` provider with `@Tool()`
 * methods that delegate to the relevant domain service, import that service's
 * module here, and list the provider in `providers`.
 */
@Module({
  imports: [
    // AuthModule registers the Supabase JWT strategy that populates
    // `request.user`, and exports JwtAuthGuard.
    AuthModule,
    // DevicesModule exports DevicesService, which the device tools delegate to.
    DevicesModule,
    // RulesModule exports RulesService, for the alarms.
    RulesModule,
    McpModule.forRoot({
      name: 'cropwatch-api',
      version: '1.1.0',
      instructions:
        'CropWatch monitors farms, greenhouses and cold storage with sensors. ' +
        'These tools only read, and only show what the signed-in user may see. ' +
        'Start with get_latest_readings: one call returns the current values of all devices. ' +
        'Use get_device_readings for the history of one device, and list_active_alarms for alarms that are on now. ' +
        'Times are in UTC: convert them to the time zone of the user. ' +
        'Always say how old a reading is when minutes_since_data is higher than expected_within_minutes, because the device is then late or offline. ' +
        'Sensors send data about every 10 minutes, so use an answer again for 10 minutes, and do not call tools in a loop to wait for new data. ' +
        'Before you write a program that uses the API, read https://api.cropwatch.io/plan.',
      transport: McpTransportType.STREAMABLE_HTTP,
      // Reuse the same JWT guard as the REST API; runs on every MCP request.
      guards: [JwtAuthGuard],
    }),
  ],
  // JwtAuthGuard is dependency-free and relies on the globally-registered 'jwt'
  // strategy (from AuthModule); listing it here guarantees MCP-Nest can resolve it.
  providers: [JwtAuthGuard, DeviceMcpTools, AlarmMcpTools],
})
export class CropwatchMcpModule {}
