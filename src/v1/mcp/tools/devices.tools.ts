import { Injectable, NotFoundException } from '@nestjs/common';
import { Tool, type Context } from '@rekog/mcp-nest';
import { z } from 'zod';
import { DevicesService } from '../../devices/devices.service';
import {
  json,
  minutesSince,
  readOnly,
  withValues,
  type AuthedRequest,
} from './tool-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The database returns at most 1,000 rows; an AI can't use that many anyway. */
const MAX_READINGS = 500;

const page = {
  skip: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('How many devices to skip, for the next page (default 0).'),
  take: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe('How many devices to return at most (default 100, max 1000).'),
  name: z
    .string()
    .optional()
    .describe('Only devices with this text in their name or dev_eui.'),
  group: z
    .string()
    .optional()
    .describe('Only devices with this text in the name of their group.'),
};
const devEui = z
  .string()
  .trim()
  .min(1, 'dev_eui is required')
  .describe('The dev_eui of the device, from list_devices.');
const time = z.string().datetime({ offset: true });

interface DeviceFilter {
  skip?: number;
  take?: number;
  name?: string;
  group?: string;
}

/** An embedded row as PostgREST returns it: an object, or a one-row list. */
function first<T>(embed: T | T[] | null | undefined): T | undefined {
  return (Array.isArray(embed) ? embed[0] : embed) ?? undefined;
}

/**
 * Read-only MCP tools over device data.
 *
 * Each tool delegates to the same DevicesService the REST controllers use, so
 * business logic and access rules are never duplicated here. The answers leave
 * out what an AI has no use for, such as who else can see a device.
 */
@Injectable()
export class DeviceMcpTools {
  constructor(private readonly devicesService: DevicesService) {}

  @Tool({
    name: 'get_latest_readings',
    description:
      'Get the current values of all devices the user can see, in one call. ' +
      'Use this first for questions such as "what is the temperature now?" or ' +
      '"which devices are offline?". Returns the main values of each device, ' +
      'such as temperature_c, humidity, co2 or moisture. last_data_at is when ' +
      'the device last sent data. A device is late or offline when ' +
      'minutes_since_data is higher than expected_within_minutes.',
    parameters: z.object(page),
    annotations: readOnly('Get Latest Readings'),
  })
  async getLatestReadings(
    { skip, take, name, group }: DeviceFilter,
    _context: Context,
    request: AuthedRequest,
  ) {
    try {
      const result = await this.devicesService.findAllLatestData(
        request.user,
        skip ?? 0,
        take ?? 100,
        group,
        name,
      );
      return json({
        ...result,
        data: result.data.map(
          ({ created_at, default_upload_interval, ...device }) => ({
            ...withValues(device),
            last_data_at: created_at,
            minutes_since_data: minutesSince(created_at as string | null),
            expected_within_minutes: default_upload_interval,
          }),
        ),
      });
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      return json({ total: 0, data: [], note: 'No devices found.' });
    }
  }

  @Tool({
    name: 'get_device_readings',
    description:
      'Get the history of one device, newest first, with every value it ' +
      'measured. Without start and end it returns the last 24 hours. Sensors ' +
      'send data about every 10 minutes, so one day is about 144 readings. ' +
      'When more is true, call it again with end set to the created_at of the ' +
      'oldest reading you got (that one is repeated). `alerts` lists the alarms that were on at that reading.',
    parameters: z.object({
      dev_eui: devEui,
      start: time
        .optional()
        .describe(
          'Start of the period, in ISO 8601 with a time zone, such as 2026-01-31T00:00:00+09:00 (default: 24 hours before end).',
        ),
      end: time
        .optional()
        .describe(
          'End of the period, in ISO 8601 with a time zone (default: now).',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_READINGS)
        .optional()
        .describe(
          `How many readings to return at most (default 144, max ${MAX_READINGS}).`,
        ),
    }),
    annotations: readOnly('Get Device Readings'),
  })
  async getDeviceReadings(
    {
      dev_eui,
      start,
      end,
      limit = 144,
    }: { dev_eui: string; start?: string; end?: string; limit?: number },
    _context: Context,
    request: AuthedRequest,
  ) {
    const until = end ? new Date(end) : new Date();
    const from = start ? new Date(start) : new Date(until.getTime() - DAY_MS);
    if (from > until) throw new Error('start must be before end.');

    // One more than asked for, to know whether there are more.
    const rows = await this.devicesService
      .findDataWithinRange(
        request.user,
        dev_eui,
        from.toISOString(),
        until.toISOString(),
        0,
        limit + 1,
      )
      .then((result) => result.data as Record<string, unknown>[])
      .catch((error: unknown) => {
        // The service also uses "not found" for a period without readings.
        if (error instanceof NotFoundException) return [];
        throw explain(error);
      });

    return json({
      dev_eui,
      start: from.toISOString(),
      end: until.toISOString(),
      more: rows.length > limit,
      readings: rows.slice(0, limit).map((row) => {
        const reading = withValues(row);
        delete reading.id;
        delete reading.dev_eui;
        return reading;
      }),
    });
  }

  @Tool({
    name: 'list_devices',
    description:
      'List the devices the user can see, with their name, location, group ' +
      'and dev_eui, and when they last sent data. It has no sensor values: ' +
      'use get_latest_readings for those.',
    parameters: z.object({
      ...page,
      location: z
        .string()
        .optional()
        .describe('Only devices with this text in the name of their location.'),
    }),
    annotations: readOnly('List Devices'),
  })
  async listDevices(
    { skip, take, name, group, location }: DeviceFilter & { location?: string },
    _context: Context,
    request: AuthedRequest,
  ) {
    const result = await this.devicesService.findAll(
      request.user,
      skip ?? 0,
      take ?? 100,
      group,
      name,
      location,
    );
    return json({
      ...result,
      data: result.data.map((device) =>
        withValues({
          dev_eui: device.dev_eui,
          name: device.name,
          location_name: first(device.cw_locations)?.name,
          location_id: device.location_id,
          group: device.group,
          last_data_at: device.last_data_updated_at,
          minutes_since_data: minutesSince(device.last_data_updated_at),
        }),
      ),
    });
  }

  @Tool({
    name: 'get_device',
    description:
      'Get the details of one device: its name, type, location, position, ' +
      'battery change and when it last sent data. It has no sensor values: use ' +
      'get_latest_readings or get_device_readings for those.',
    parameters: z.object({ dev_eui: devEui }),
    annotations: readOnly('Get Device'),
  })
  async getDevice(
    { dev_eui }: { dev_eui: string },
    _context: Context,
    request: AuthedRequest,
  ) {
    const device = await this.devicesService
      .findOne(request.user, dev_eui)
      .catch((error: unknown) => {
        throw explain(error);
      });
    const type = first(device.cw_device_type);
    return json(
      withValues({
        dev_eui: device.dev_eui,
        name: device.name,
        type: type?.name,
        location_name: first(device.cw_locations)?.name,
        location_id: device.location_id,
        group: device.group,
        lat: device.lat,
        long: device.long,
        installed_at: device.installed_at,
        battery_changed_at: device.battery_changed_at,
        last_data_at: device.last_data_updated_at,
        minutes_since_data: minutesSince(device.last_data_updated_at),
        expected_within_minutes:
          device.upload_interval || type?.default_upload_interval,
      }),
    );
  }
}

/**
 * The service answers "Failed to fetch device" for a dev_eui that does not
 * exist or belongs to somebody else. That invites an AI to try again.
 */
function explain(error: unknown): Error {
  const known = error instanceof Error ? error : new Error('Unknown error');
  return known.message === 'Failed to fetch device'
    ? new Error(
        'Could not get this device. Check the dev_eui with list_devices: it may be wrong, or the user may not have access to it.',
      )
    : known;
}
