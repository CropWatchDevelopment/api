import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { AuthenticatedUser } from '../../v1/auth/authenticated-user';
import { type AccessService, Action } from '../../v1/common/authz';
import { TimezoneFormatterService } from '../../v1/common/timezone-formatter.service';
import type { CropsService } from '../../v1/crops/crops.service';
import { SensorAnalyticsService } from './sensor-analytics.service';

const USER = { sub: 'user-1' } as unknown as AuthenticatedUser;
const EUI = '0011223344556677';
const QUERY = {
  from: '2026-11-21',
  to: '2026-11-27',
  timezone: 'Asia/Tokyo',
};
const DEVICE = {
  dev_eui: EUI,
  name: 'Soil 1',
  crop_type_id: 2,
  cw_device_type: { data_table_v2: 'cw_soil_data' },
  cw_locations: [{ name: 'House 1', lat: 32, long: 131 }],
};

type Result = { data: unknown; error: unknown };

function setup({
  device = { data: DEVICE, error: null },
  readings = { data: [], error: null },
}: { device?: Result; readings?: Result } = {}) {
  const windows: [string, string][] = [];
  const reads: { table: string; columns: string; order: string[] }[] = [];
  const from = jest.fn((table: string): unknown => {
    if (table === 'cw_devices') {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue(device),
      };
    }
    let start = '';
    const read = { table, columns: '', order: [] as string[] };
    reads.push(read);
    const builder: Record<string, jest.Mock> = {
      select: jest.fn((columns: string): unknown => {
        read.columns = columns;
        return builder;
      }),
      eq: jest.fn().mockReturnThis(),
      gte: jest.fn((_: string, value: string): unknown => {
        start = value;
        return builder;
      }),
      lt: jest.fn((_: string, value: string): unknown => {
        windows.push([start, value]);
        return builder;
      }),
      order: jest.fn((column: string): unknown => {
        read.order.push(column);
        return builder;
      }),
      range: jest.fn().mockResolvedValue(readings),
    };
    return builder;
  });
  const access = { assertDeviceAccess: jest.fn().mockResolvedValue({}) };
  const crops = {
    findOne: jest.fn().mockResolvedValue({
      id: 2,
      name_en: 'Cherry tomato',
      name_ja: 'ミニトマト',
      targets: [],
    }),
  };
  const service = new SensorAnalyticsService(
    { getClient: () => ({ from }) } as unknown as SupabaseService,
    access as unknown as AccessService,
    new TimezoneFormatterService(),
    crops as unknown as CropsService,
  );
  return { service, from, access, crops, windows, reads };
}

describe('SensorAnalyticsService', () => {
  it('describes the sensor and reads its period in local days', async () => {
    const { service, access, windows } = setup();
    const result = await service.getAnalytics(USER, ` ${EUI} `, QUERY);

    expect(access.assertDeviceAccess).toHaveBeenCalledWith(
      USER,
      EUI,
      Action.DataRead,
    );
    expect(result).toMatchObject({
      devEui: EUI,
      name: 'Soil 1',
      locationName: 'House 1',
      crop: { id: 2, nameEn: 'Cherry tomato', nameJa: 'ミニトマト' },
      ...QUERY,
    });
    expect(result.daily).toHaveLength(7);
    // Midnight in Tokyo, without a gap or an overlap between the queries.
    expect(windows).toEqual([
      ['2026-11-20T15:00:00.000Z', '2026-11-26T15:00:00.000Z'],
      ['2026-11-26T15:00:00.000Z', '2026-11-27T15:00:00.000Z'],
    ]);
  });

  it('works without a crop, a location or a name', async () => {
    const { service, crops } = setup({
      device: {
        data: { ...DEVICE, name: null, crop_type_id: null, cw_locations: null },
        error: null,
      },
    });
    await expect(service.getAnalytics(USER, EUI, QUERY)).resolves.toMatchObject(
      { name: EUI, crop: null, locationName: null },
    );
    expect(crops.findOne).not.toHaveBeenCalled();
  });

  it('reads nothing when the caller may not see the sensor', async () => {
    const { service, access, from } = setup();
    access.assertDeviceAccess.mockRejectedValue(new NotFoundException());
    await expect(service.getAnalytics(USER, EUI, QUERY)).rejects.toThrow(
      NotFoundException,
    );
    expect(from).not.toHaveBeenCalled();
  });

  it.each([
    ['an impossible date', { from: '2026-02-30' }],
    ['a month that does not exist', { to: '2026-13-01' }],
    ['a reversed period', { from: '2026-11-28' }],
    ['more than 31 days', { from: '2026-10-27' }],
    ['an unknown time zone', { timezone: 'Mars/Base' }],
  ])('refuses %s', async (_name, change) => {
    const { service, access } = setup();
    await expect(
      service.getAnalytics(USER, EUI, { ...QUERY, ...change }),
    ).rejects.toThrow(BadRequestException);
    expect(access.assertDeviceAccess).not.toHaveBeenCalled();
  });

  it('accepts exactly 31 days', async () => {
    const { service } = setup();
    const result = await service.getAnalytics(USER, EUI, {
      ...QUERY,
      from: '2026-10-28',
    });
    expect(result.daily).toHaveLength(31);
  });

  it.each([
    ['cw_air_data', 'humidity', ['created_at']],
    ['cw_soil_data', 'moisture', ['created_at']],
    ['cw_water_data', 'deapth_cm', ['created_at']],
    ['cw_traffic2', 'people_count', ['traffic_hour', 'line_number']],
  ])('reads %s', async (table, column, order) => {
    const { service, reads } = setup({
      device: {
        data: { ...DEVICE, cw_device_type: { data_table_v2: table } },
        error: null,
      },
    });
    await service.getAnalytics(USER, EUI, QUERY);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toMatchObject({ table, order });
    expect(reads[0].columns).toContain(column);
  });

  it.each([{ data_table_v2: 'cw_relay_data' }, null])(
    'refuses a device without measurements',
    async (cw_device_type) => {
      const { service } = setup({
        device: { data: { ...DEVICE, cw_device_type }, error: null },
      });
      await expect(service.getAnalytics(USER, EUI, QUERY)).rejects.toThrow(
        BadRequestException,
      );
    },
  );

  it('reports a sensor that is gone and database errors', async () => {
    await expect(
      setup({ device: { data: null, error: null } }).service.getAnalytics(
        USER,
        EUI,
        QUERY,
      ),
    ).rejects.toThrow(NotFoundException);
    await expect(
      setup({ device: { data: null, error: {} } }).service.getAnalytics(
        USER,
        EUI,
        QUERY,
      ),
    ).rejects.toThrow(InternalServerErrorException);
    await expect(
      setup({ readings: { data: null, error: {} } }).service.getAnalytics(
        USER,
        EUI,
        QUERY,
      ),
    ).rejects.toThrow(InternalServerErrorException);
  });
});
