import {
  InternalServerErrorException,
  NotFoundException,
  type INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AddressInfo } from 'net';
import { AuthModule } from '../auth/auth.module';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { SupabaseStrategy } from '../auth/strategies/supabase.strategy';
import { DevicesModule } from '../devices/devices.module';
import { DevicesService } from '../devices/devices.service';
import { RulesModule } from '../rules/rules.module';
import { RulesService } from '../rules/rules.service';
import { CropwatchMcpModule } from './mcp.module';
import { Module } from '@nestjs/common';

const SECRET = 'test-secret';
const URL_ = 'https://proj.supabase.co';
const USER = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const config = {
  get: (key: string) =>
    ({
      PRIVATE_SUPABASE_JWT_SECRET: SECRET,
      PRIVATE_SUPABASE_URL: URL_,
    })[key],
};

const devices = {
  findAll: jest.fn(),
  findOne: jest.fn(),
  findAllLatestData: jest.fn(),
  findDataWithinRange: jest.fn(),
};
const rules = { findAllTriggered: jest.fn() };

@Module({
  imports: [PassportModule],
  providers: [
    { provide: ConfigService, useValue: config },
    SupabaseStrategy,
    JwtAuthGuard,
  ],
  exports: [JwtAuthGuard],
})
class FakeAuthModule {}

@Module({
  providers: [{ provide: DevicesService, useValue: devices }],
  exports: [DevicesService],
})
class FakeDevicesModule {}

@Module({
  providers: [{ provide: RulesService, useValue: rules }],
  exports: [RulesService],
})
class FakeRulesModule {}

/** Talks to the real MCP server, the way an AI does. */
describe('MCP server', () => {
  let app: INestApplication;
  let address: URL;
  let client: Client;

  const token = new JwtService().sign(
    { sub: USER },
    {
      secret: SECRET,
      issuer: `${URL_}/auth/v1`,
      audience: 'authenticated',
      expiresIn: '1h',
    },
  );
  const connect = async (authorization?: string) => {
    const connected = new Client({ name: 'test', version: '1' });
    await connected.connect(
      new StreamableHTTPClientTransport(address, {
        requestInit: { headers: authorization ? { authorization } : {} },
      }),
    );
    return connected;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [{ text }] = result.content as { text: string }[];
    return { isError: result.isError === true, text };
  };
  const answer = async (name: string, args?: Record<string, unknown>) => {
    const { isError, text } = await call(name, args);
    expect(isError).toBe(false);
    return JSON.parse(text) as Record<string, unknown>;
  };
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [CropwatchMcpModule],
    })
      .overrideModule(AuthModule)
      .useModule(FakeAuthModule)
      .overrideModule(DevicesModule)
      .useModule(FakeDevicesModule)
      .overrideModule(RulesModule)
      .useModule(FakeRulesModule)
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    const { port } = (
      app.getHttpServer() as { address(): AddressInfo }
    ).address();
    address = new URL(`http://127.0.0.1:${port}/mcp`);
    client = await connect(`Bearer ${token}`);
  });
  beforeEach(() => jest.resetAllMocks());
  afterAll(async () => {
    await client?.close();
    await app?.close();
  });

  it('refuses a caller without a valid login', async () => {
    await expect(connect()).rejects.toThrow('Unauthorized');
    await expect(connect('Bearer made-up')).rejects.toThrow('Unauthorized');
  });

  it('offers tools that only read, and asks for 10 minutes and the plan', async () => {
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_device',
      'get_device_readings',
      'get_latest_readings',
      'list_active_alarms',
      'list_devices',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    expect(client.getInstructions()).toContain('10 minutes');
    expect(client.getInstructions()).toContain('https://api.cropwatch.io/plan');
  });

  it('returns the latest values of all devices with their age', async () => {
    const at = minutesAgo(25);
    devices.findAllLatestData.mockResolvedValue({
      total: 1,
      skip: 0,
      take: 100,
      data: [
        {
          dev_eui: 'D1',
          name: 'North',
          group: null,
          created_at: at,
          default_upload_interval: 15,
          temperature_c: 0,
          humidity: 61,
        },
      ],
    });

    await expect(answer('get_latest_readings')).resolves.toEqual({
      total: 1,
      skip: 0,
      take: 100,
      data: [
        {
          dev_eui: 'D1',
          name: 'North',
          temperature_c: 0,
          humidity: 61,
          last_data_at: at,
          minutes_since_data: 25,
          expected_within_minutes: 15,
        },
      ],
    });
    expect(devices.findAllLatestData).toHaveBeenCalledWith(
      expect.objectContaining({ sub: USER, isStaff: false }),
      0,
      100,
      undefined,
      undefined,
    );
  });

  it('says so when the user has no devices', async () => {
    devices.findAllLatestData.mockRejectedValue(
      new NotFoundException('No devices found'),
    );
    await expect(answer('get_latest_readings')).resolves.toMatchObject({
      total: 0,
      data: [],
    });
  });

  it('returns the history of a device, and whether there is more', async () => {
    const row = (id: number) => ({
      id,
      dev_eui: 'D1',
      created_at: minutesAgo(id * 10),
      temperature_c: id,
      co2: null,
      alerts: [],
    });
    devices.findDataWithinRange.mockResolvedValue({
      data: [row(1), row(2), row(3)],
    });

    const result = await answer('get_device_readings', {
      dev_eui: ' D1 ',
      end: '2026-01-31T09:00:00+09:00',
      limit: 2,
    });

    expect(devices.findDataWithinRange).toHaveBeenCalledWith(
      expect.objectContaining({ sub: USER }),
      'D1',
      '2026-01-30T00:00:00.000Z',
      '2026-01-31T00:00:00.000Z',
      0,
      3,
    );
    expect(result.more).toBe(true);
    expect(result.readings).toEqual([
      { created_at: expect.any(String) as string, temperature_c: 1 },
      { created_at: expect.any(String) as string, temperature_c: 2 },
    ]);
  });

  it('returns an empty history for a period without readings', async () => {
    devices.findDataWithinRange.mockRejectedValue(
      new NotFoundException('Data not found'),
    );
    await expect(
      answer('get_device_readings', { dev_eui: 'D1' }),
    ).resolves.toMatchObject({ more: false, readings: [] });
  });

  it.each([
    [{ dev_eui: 'D1', start: 'yesterday' }, 'Invalid parameters'],
    [{ dev_eui: 'D1', limit: 501 }, 'Invalid parameters'],
    [
      {
        dev_eui: 'D1',
        start: '2026-02-01T00:00:00Z',
        end: '2026-01-01T00:00:00Z',
      },
      'start must be before end',
    ],
  ])('refuses %j', async (args, message) => {
    const result = await call('get_device_readings', args);
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain(message);
    expect(devices.findDataWithinRange).not.toHaveBeenCalled();
  });

  it('lists devices without the other people who can see them', async () => {
    const at = minutesAgo(3);
    devices.findAll.mockResolvedValue({
      total: 1,
      skip: 0,
      take: 100,
      data: [
        {
          dev_eui: 'D1',
          name: 'North',
          group: 'Air',
          location_id: 5,
          cw_locations: { name: 'Farm', location_id: 5 },
          cw_device_owners: [{ user_id: 'somebody-else' }],
          last_data_updated_at: at,
        },
      ],
    });

    const result = await answer('list_devices', { location: 'farm' });

    expect(devices.findAll).toHaveBeenCalledWith(
      expect.anything(),
      0,
      100,
      undefined,
      undefined,
      'farm',
    );
    expect(result.data).toEqual([
      {
        dev_eui: 'D1',
        name: 'North',
        location_name: 'Farm',
        location_id: 5,
        group: 'Air',
        last_data_at: at,
        minutes_since_data: 3,
      },
    ]);
  });

  it('returns the details of a device', async () => {
    devices.findOne.mockResolvedValue({
      dev_eui: 'D1',
      name: 'North',
      upload_interval: null,
      cw_device_type: { name: 'Air sensor', default_upload_interval: 15 },
      cw_device_owners: [{ user_id: 'somebody-else' }],
      last_data_updated_at: null,
    });
    await expect(answer('get_device', { dev_eui: 'D1' })).resolves.toEqual({
      dev_eui: 'D1',
      name: 'North',
      type: 'Air sensor',
      expected_within_minutes: 15,
    });
  });

  it('helps an AI that uses a wrong dev_eui', async () => {
    devices.findOne.mockRejectedValue(
      new InternalServerErrorException('Failed to fetch device'),
    );
    const result = await call('get_device', { dev_eui: 'nope' });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain('list_devices');
  });

  it('lists the alarms that are on now', async () => {
    const since = minutesAgo(40);
    rules.findAllTriggered.mockResolvedValue([
      {
        name: 'Too hot',
        isActive: true,
        criteria: [
          {
            subject: 'temperature_c',
            operator: '>',
            triggerValue: 30,
            resetValue: 28,
          },
        ],
        actions: [{ recipient: 'somebody@example.com' }],
        assignments: [
          {
            devEui: 'D1',
            deviceName: 'North',
            locationName: null,
            isActive: true,
            state: { isTriggered: true, lastTriggeredAt: since },
          },
        ],
      },
    ]);

    await expect(answer('list_active_alarms')).resolves.toEqual({
      total: 1,
      alarms: [
        {
          rule: 'Too hot',
          limits: [
            {
              value: 'temperature_c',
              operator: '>',
              limit: 30,
              reset_value: 28,
            },
          ],
          dev_eui: 'D1',
          device_name: 'North',
          since,
          minutes_on: 40,
        },
      ],
    });
  });
});
