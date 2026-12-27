import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import type { AuthenticatedUser } from '../../v1/auth/authenticated-user';
import { AccessService, Action } from '../../v1/common/authz';
import {
  type PostgrestPage,
  selectAllPages,
} from '../../v1/common/postgrest-pages.helper';
import { TimezoneFormatterService } from '../../v1/common/timezone-formatter.service';
import { CropsService } from '../../v1/crops/crops.service';
import { computeSensorAnalytics, datesBetween, type Reading } from './compute';
import { toCoordinates } from './daylight';
import { SOURCES, type Source } from './sources';
import type { SensorAnalyticsQueryDto } from './dto/sensor-analytics-query.dto';
import type { SensorAnalyticsDto } from './dto/sensor-analytics.dto';

/** The raw readings are read on each request, so the period stays short. */
export const MAX_DAYS = 31;
/** Days per query: at one reading every 10 minutes this fits in one page. */
const DAYS_PER_QUERY = 6;

type One<T> = T | T[] | null;
interface DeviceRecord {
  dev_eui: string;
  name: string | null;
  crop_type_id: number | null;
  cw_device_type: One<{ data_table_v2: string | null }>;
  cw_locations: One<{
    name: string | null;
    lat: number | null;
    long: number | null;
  }>;
}

const first = <T>(value: One<T> | undefined): T | null =>
  (Array.isArray(value) ? value[0] : value) ?? null;

/** Averages, daily values and the average day of one sensor. */
@Injectable()
export class SensorAnalyticsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly access: AccessService,
    private readonly timezones: TimezoneFormatterService,
    private readonly crops: CropsService,
  ) {}

  async getAnalytics(
    user: AuthenticatedUser,
    rawDevEui: string,
    { from, to, timezone }: SensorAnalyticsQueryDto,
  ): Promise<SensorAnalyticsDto> {
    const devEui = rawDevEui.trim();
    this.timezones.assertValidTimeZone(timezone);
    const dates = this.assertPeriod(from, to);

    await this.access.assertDeviceAccess(user, devEui, Action.DataRead);
    const device = await this.findDevice(devEui);
    const table = first(device.cw_device_type)?.data_table_v2 ?? '';
    const source = SOURCES[table];
    if (!source) {
      throw new BadRequestException(
        'This device has no measurements to average',
      );
    }

    const [readings, crop] = await Promise.all([
      this.findReadings(table, source, devEui, dates, timezone),
      device.crop_type_id === null
        ? null
        : this.crops.findOne(device.crop_type_id),
    ]);
    const location = first(device.cw_locations);

    return {
      devEui,
      name: device.name ?? devEui,
      locationName: location?.name ?? null,
      from,
      to,
      timezone,
      crop: crop && {
        id: crop.id,
        nameEn: crop.name_en,
        nameJa: crop.name_ja,
      },
      ...computeSensorAnalytics({
        source,
        readings,
        from,
        to,
        offsetMs: (instant) =>
          this.timezones.getTimezoneOffsetMs(instant, timezone),
        coordinates: toCoordinates(location?.lat, location?.long),
        targets: crop?.targets ?? [],
      }),
    };
  }

  /** The period's dates; 400 for an impossible, reversed or too long one. */
  private assertPeriod(from: string, to: string): string[] {
    for (const [name, date] of [
      ['from', from],
      ['to', to],
    ]) {
      const time = Date.parse(`${date}T00:00:00Z`);
      if (
        Number.isNaN(time) ||
        new Date(time).toISOString().slice(0, 10) !== date
      ) {
        throw new BadRequestException(`${name} is not a valid date`);
      }
    }
    if (from > to) {
      throw new BadRequestException('from must not be after to');
    }
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days > MAX_DAYS) {
      throw new BadRequestException(
        `The period can be at most ${MAX_DAYS} days`,
      );
    }
    return datesBetween(from, to);
  }

  private async findDevice(devEui: string): Promise<DeviceRecord> {
    const { data, error } = (await this.supabase
      .getClient()
      .from('cw_devices')
      .select(
        'dev_eui, name, crop_type_id, cw_device_type(data_table_v2), cw_locations(name, lat, long)',
      )
      .eq('dev_eui', devEui)
      .maybeSingle()) as { data: DeviceRecord | null; error: unknown };
    if (error) {
      throw new InternalServerErrorException('Failed to fetch the sensor');
    }
    if (!data) throw new NotFoundException('Device not found');
    return data;
  }

  /** The period's readings, a few days per query and all queries at once. */
  private async findReadings(
    table: string,
    { time, thenBy, columns }: Source,
    devEui: string,
    dates: string[],
    timezone: string,
  ): Promise<Reading[]> {
    const starts = dates.filter((_, i) => i % DAYS_PER_QUERY === 0);
    const end = new Date(Date.parse(dates[dates.length - 1]) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    const bounds = [...starts, end].map((date) => {
      const [year, month, day] = date.split('-').map(Number);
      return this.timezones
        .localMidnightToUtc(year, month, day, timezone)
        .toISOString();
    });

    const select = [time, ...Object.values(columns)].join(', ');

    const parts = await Promise.all(
      starts.map((_, i) =>
        selectAllPages<Reading>((fromRow, toRow) => {
          const query = this.supabase
            .getClient()
            .from(table as 'cw_soil_data')
            .select(select)
            .eq('dev_eui', devEui)
            .gte(time, bounds[i])
            .lt(time, bounds[i + 1])
            .order(time, { ascending: true });
          return (thenBy
            ? query.order(thenBy, { ascending: true })
            : query
          ).range(fromRow, toRow) as unknown as PromiseLike<
            PostgrestPage<Reading>
          >;
        }, 'Failed to fetch the readings'),
      ),
    );
    return parts.flat();
  }
}
