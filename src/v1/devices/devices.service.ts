import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { PostgrestError } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import type { TableRow, TableUpdate } from '../types/supabase';
import { LocationsService } from '../locations/locations.service';
import { PaymentsService } from '../payments/payments.service';
import { sanitizeOrFilterTerm } from '../common/postgrest-filter.helper';
import { hideStaffAuthorsInRows } from '../common/staff-redaction.helper';
import { naturalSort } from '../common/natural-sort';
import {
  TRIGGER_LAG_MS,
  attachReadingAlerts,
  type TriggerLogEntry,
} from './reading-alerts';
import { CreateDeviceDto } from './dto/create-device.dto';
import { PermissionLevel } from '../common/permission-levels';
import {
  AccessService,
  Action,
  DEVICE_OWNER_MATCH_EMBED,
  LOCATION_OWNER_MATCH_EMBED,
  applyDeviceReadScope,
  applyLocationManageScope,
  assertCanGrant,
  decide,
} from '../common/authz';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { GroupsService } from '../groups/groups.service';
import {
  DEVICE_GROUP_EMBED,
  DEVICE_GROUP_INNER_EMBED,
  DEVICE_GROUP_NAME,
  DEVICE_LOCATION_GROUP_NAME,
  deviceLocationEmbed,
  groupName,
  withDeviceGroup,
  type DeviceWithGroup,
  type GroupEmbed,
} from '../groups/group-columns';

type DeviceRow = TableRow<'cw_devices'>;
type DeviceOwnerRow = TableRow<'cw_device_owners'>;
type DeviceTypeRow = TableRow<'cw_device_type'>;
type LocationRow = TableRow<'cw_locations'>;
type LocationOwnerRow = TableRow<'cw_location_owners'>;

type LocationJoin = Pick<LocationRow, 'location_id' | 'name'>;

/** Device row plus the relations embedded by the select strings below. */
type DeviceRecord = DeviceRow & {
  /** Not present in the generated cw_devices Row type; read defensively by findLatestData. */
  created_at?: string | null;
  cw_device_owners?: DeviceOwnerRow[];
  cw_locations?: LocationJoin | LocationJoin[] | null;
  cw_device_type?: DeviceTypeRow | DeviceTypeRow[] | null;
  /** The group's name (DEVICE_GROUP_EMBED); responses carry it as `group`. */
  device_group?: GroupEmbed;
};

/** A device as the API returns it (`group` = the group's name). */
type DeviceResponse = DeviceWithGroup<DeviceRecord>;

/** One gateway's latest reading of a device (cw_device_gateway). */
type DeviceGatewaySignal = Pick<
  TableRow<'cw_device_gateway'>,
  'rssi' | 'snr' | 'last_update'
>;

/** A location's device plus every gateway reading of it. */
type LocationDeviceRecord = DeviceResponse & {
  gateway_signals: DeviceGatewaySignal[];
};

type LatestDeviceTypeJoin = Pick<
  DeviceTypeRow,
  | 'name'
  | 'default_upload_interval'
  | 'primary_data_v2'
  | 'secondary_data_v2'
  | 'data_table_v2'
>;

/** Columns selected by findAllLatestData. */
type LatestDeviceRecord = Pick<
  DeviceRow,
  'dev_eui' | 'name' | 'location_id' | 'last_data_updated_at'
> & {
  device_group?: GroupEmbed;
  cw_device_type: LatestDeviceTypeJoin | LatestDeviceTypeJoin[] | null;
  cw_locations: LocationJoin | LocationJoin[] | null;
};

/** Row from a per-device-type data table (cw_air_data, ...) — columns vary by table. */
type SensorDataRow = Record<string, unknown>;

type SingleResult<T> = { data: T | null; error: PostgrestError | null };
type ListResult<T> = {
  data: T[] | null;
  count?: number | null;
  error: PostgrestError | null;
};

/**
 * Rows deleted per purge_device_data_batch call (one table at a time). Each
 * call must finish well inside PostgREST's 8s statement_timeout. A live
 * sensor's readings are interleaved with every other device's, so each row
 * sits on its own page: production measured ~0.6 ms/row (10k rows = 6.2s on
 * 2026-10-10), so 2.5k rows (~1.5s) keeps a 5x margin. Total time is
 * unchanged — the cost is per row, not per call.
 */
const DELETE_DEVICE_BATCH_SIZE = 2500;
/**
 * Stop purging and report `complete: false` after this long, so one request
 * stays under the shortest Vercel function limit; the app re-calls until done.
 */
const DELETE_DEVICE_TIME_BUDGET_MS = 6_000;

export interface DeleteDeviceResult {
  dev_eui: string;
  /** false: data purge paused on the time budget; call again to continue. */
  complete: boolean;
  /** Sensor-data rows removed by the batched purge in this call. */
  purgedRows: number;
  /** Per-table counts from delete_device (only when complete). */
  deleted?: Record<string, number>;
}

export interface PagedDevicesResponse<T> {
  total?: number;
  skip: number;
  take: number;
  data: T[];
}

@Injectable()
export class DevicesService {
  private readonly logger = new Logger(DevicesService.name);

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly locationsService: LocationsService,
    private readonly paymentsService: PaymentsService,
    private readonly accessService: AccessService,
    private readonly groupsService: GroupsService,
  ) {}

  async findAll(
    user: AuthenticatedUser,
    skip: number = 0,
    take?: number,
    searchGroup?: string,
    searchName?: string,
    searchLocation?: string,
  ): Promise<PagedDevicesResponse<DeviceResponse>> {
    const client = this.supabaseService.getClient();

    // An inner group embed when filtering by group, so devices without a
    // matching group drop out instead of losing their group.
    let devicesQuery = client.from('cw_devices').select(
      `
    *,
    ${DEVICE_OWNER_MATCH_EMBED},
    ${searchGroup ? DEVICE_GROUP_INNER_EMBED : DEVICE_GROUP_EMBED},
    cw_device_owners(*),
    cw_locations${searchLocation ? '!inner' : ''}(name, location_id),
    device_licenses(id)
  `,
      { count: 'exact' },
    );

    devicesQuery = applyDeviceReadScope(
      devicesQuery,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    if (searchGroup) {
      devicesQuery = devicesQuery.ilike(DEVICE_GROUP_NAME, `%${searchGroup}%`);
    }
    if (searchName) {
      const safeName = sanitizeOrFilterTerm(searchName);
      devicesQuery = devicesQuery.or(
        `name.ilike.%${safeName}%,dev_eui.ilike.%${safeName}%`,
      );
    }
    if (searchLocation) {
      devicesQuery = devicesQuery.ilike(
        'cw_locations.name',
        `%${searchLocation}%`,
      );
    }

    devicesQuery = devicesQuery.order('name', { ascending: true });

    if (typeof take === 'number' && take > 0) {
      devicesQuery = devicesQuery.range(skip, skip + take - 1).limit(take);
    }

    const { data, count, error } = await devicesQuery;

    if (error) {
      throw new InternalServerErrorException('Failed to fetch devices');
    }

    const rows = ((data ?? []) as DeviceRecord[]).map(withDeviceGroup);
    const responseTake =
      typeof take === 'number' ? take : (count ?? rows.length);

    return {
      total: count ?? 0,
      skip,
      take: responseTake,
      data: rows,
    };
  }

  async findOne(
    user: AuthenticatedUser,
    devEui: string,
  ): Promise<DeviceResponse & { can_write_notes: boolean }> {
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }

    let query = client
      .from('cw_devices')
      .select(
        `
    *,
    ${DEVICE_OWNER_MATCH_EMBED},
    ${DEVICE_GROUP_EMBED},
    cw_device_owners(*),
    cw_locations(name, location_id),
    cw_device_type(*)
  `,
      )
      .eq('dev_eui', normalizedDevEui);

    query = applyDeviceReadScope(
      query,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data, error } = (await query
      .order('name', { ascending: true })
      .single()) as SingleResult<DeviceRecord>;

    if (error) {
      throw new InternalServerErrorException('Failed to fetch device');
    }

    if (!data) {
      throw new NotFoundException('Device not found');
    }

    // The same NoteWrite decision the notes endpoints enforce, so the app
    // only offers adding notes where it works.
    const access = await this.accessService.getDeviceAccess(
      user,
      normalizedDevEui,
    );
    return {
      ...withDeviceGroup(data),
      can_write_notes: access.canRead && decide(access, Action.NoteWrite),
    };
  }

  public async findAllStatus(
    user: AuthenticatedUser,
  ): Promise<{ online: number; offline: number }> {
    const client = this.supabaseService.getClient();

    let query = client
      .from('cw_devices')
      .select(
        `${DEVICE_OWNER_MATCH_EMBED}, last_data_updated_at, upload_interval, cw_device_type(default_upload_interval)`,
      );

    query = applyDeviceReadScope(
      query,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data: devices, error: devicesError } = await query.order('name', {
      ascending: true,
    });

    if (devicesError) {
      throw new InternalServerErrorException('Failed to fetch devices');
    }

    if (!devices || devices.length === 0) {
      throw new NotFoundException('No devices found');
    }

    const now = new Date();

    let onlineCount = 0;
    let offlineCount = 0;

    devices.forEach((device) => {
      const lastUpdated = new Date(device.last_data_updated_at);
      const minutesSinceLastUpdate =
        (now.getTime() - lastUpdated.getTime()) / (1000 * 60);
      const deviceType = Array.isArray(device.cw_device_type)
        ? device.cw_device_type[0]
        : device.cw_device_type;
      if (
        minutesSinceLastUpdate <=
        (device.upload_interval
          ? device.upload_interval
          : (deviceType?.default_upload_interval as number))
      ) {
        onlineCount++;
      } else {
        offlineCount++;
      }
    });

    return { online: onlineCount, offline: offlineCount };
  }

  public async findAllDeviceGroups(
    user: AuthenticatedUser,
  ): Promise<{ group: string | null; count: number }[]> {
    const client = this.supabaseService.getClient();

    let query = client
      .from('cw_devices')
      .select(`${DEVICE_OWNER_MATCH_EMBED}, ${DEVICE_GROUP_INNER_EMBED}`);

    query = applyDeviceReadScope(
      query,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data: groups, error } = await query;

    if (error) {
      throw new InternalServerErrorException('Failed to fetch device groups');
    }

    if (!groups || groups.length === 0) {
      throw new NotFoundException('No device groups found');
    }

    const groupRows = groups as { device_group?: GroupEmbed }[];
    const groupCounts = groupRows.reduce(
      (acc, item) => {
        const group = groupName(item.device_group);
        const existing = acc.find((g) => g.group === group);
        if (existing) {
          existing.count++;
        } else {
          acc.push({ group, count: 1 });
        }
        return acc;
      },
      [] as { group: string | null; count: number }[],
    );

    return groupCounts;
  }

  public async findAllDeviceTypes(): Promise<DeviceTypeRow[]> {
    const client = this.supabaseService.getClient();

    const { data: types, error } = await client
      .from('cw_device_type')
      .select('*');

    if (error) {
      throw new InternalServerErrorException('Failed to fetch device types');
    }

    if (!types || types.length === 0) {
      throw new NotFoundException('No device types found');
    }

    return types as DeviceTypeRow[];
  }

  public async findData(
    user: AuthenticatedUser,
    devEui: string,
    skip: number = 0,
    take: number = 144,
  ): Promise<PagedDevicesResponse<SensorDataRow>> {
    this.logger.log(
      `findData called: devEui=${devEui}, skip=${skip}, take=${take}`,
    );
    const client = this.supabaseService.getClient();
    const userId = user.sub;
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      this.logger.warn('findData: dev_eui is empty or missing');
      throw new BadRequestException('dev_eui is required');
    }

    this.logger.debug(
      `findData: fetching device for devEui=${normalizedDevEui}, userId=${userId}`,
    );
    let deviceQuery = client
      .from('cw_devices')
      .select(
        `
    *,
    ${DEVICE_OWNER_MATCH_EMBED},
    cw_device_owners(*)
  `,
      )
      .eq('dev_eui', normalizedDevEui);

    deviceQuery = applyDeviceReadScope(
      deviceQuery,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data: device, error: deviceError } =
      (await deviceQuery.single()) as SingleResult<DeviceRecord>;

    if (deviceError) {
      this.logger.error(
        `findData: failed to fetch device devEui=${normalizedDevEui}`,
        deviceError.message,
      );
      throw new InternalServerErrorException('Failed to fetch device');
    }

    if (!device) {
      this.logger.warn(
        `findData: device not found for devEui=${normalizedDevEui}`,
      );
      throw new NotFoundException('Device not found');
    }

    this.logger.debug(
      `findData: fetching device type id=${device.type} for devEui=${normalizedDevEui}`,
    );
    const { data: deviceType, error: deviceTypeError } = (await client
      .from('cw_device_type')
      .select('*')
      .eq('id', device.type)
      .maybeSingle()) as SingleResult<DeviceTypeRow>;

    if (deviceTypeError) {
      this.logger.error(
        `findData: failed to fetch device type id=${device.type}`,
        deviceTypeError.message,
      );
      throw new InternalServerErrorException('Failed to fetch device type');
    }

    if (!deviceType) {
      this.logger.warn(`findData: device type not found for id=${device.type}`);
      throw new NotFoundException('Device type not found');
    }

    const dataTable = deviceType.data_table_v2;
    const allowedTables = [
      'cw_air_data',
      'cw_soil_data',
      'cw_water_data',
      'cw_power_data',
      'cw_traffic2',
      'cw_relay_data',
    ];
    if (!allowedTables.includes(dataTable)) {
      this.logger.warn(
        `findData: unexpected data table "${dataTable}" for devEui=${normalizedDevEui}`,
      );
    }

    const getAnnotations =
      dataTable === 'cw_air_data' ? '*, cw_air_annotations(*)' : '*';
    this.logger.debug(
      `findData: querying table=${dataTable}, select=${getAnnotations}, range=${skip}-${skip + take - 1}`,
    );
    const { data: latestData, error: dataError } = (await client
      .from(dataTable)
      .select(`${getAnnotations}`)
      .eq('dev_eui', normalizedDevEui)
      .order('created_at', { ascending: false })
      .range(skip, skip + take - 1)
      .limit(take)) as ListResult<SensorDataRow>;

    if (dataError) {
      this.logger.error(
        `findData: failed to fetch data from table=${dataTable} for devEui=${normalizedDevEui}`,
        dataError.message,
      );
      throw new InternalServerErrorException('Failed to fetch Data');
    }

    if (!latestData || latestData.length === 0) {
      this.logger.warn(
        `findData: no data rows found in table=${dataTable} for devEui=${normalizedDevEui}`,
      );
      throw new NotFoundException('Data not found');
    }

    // this.logger.debug(`findData: total count=${count} in table=${dataTable}`);
    this.logger.log(
      `findData: returning ${latestData.length} rows for devEui=${normalizedDevEui}`,
    );
    return {
      skip,
      take,
      data: hideStaffAuthorsInRows(
        await this.withReadingAlerts(dataTable, normalizedDevEui, latestData),
        user.isStaff,
      ),
    };
  }

  public async findDataWithinRange(
    user: AuthenticatedUser,
    devEui: string,
    start: Date | string = new Date(
      Date.now() - 24 * 60 * 60 * 1000,
    ).toISOString(),
    end: Date | string = new Date().toISOString(),
    skip: number = 0,
    take: number = 144,
  ): Promise<PagedDevicesResponse<SensorDataRow>> {
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }

    let deviceQuery = client
      .from('cw_devices')
      .select(`*, ${DEVICE_OWNER_MATCH_EMBED}, cw_device_owners(*)`)
      .eq('dev_eui', normalizedDevEui);

    deviceQuery = applyDeviceReadScope(
      deviceQuery,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data: device, error: deviceError } =
      (await deviceQuery.single()) as SingleResult<DeviceRecord>;

    if (deviceError) {
      this.logger.error(
        `Failed to fetch device ${normalizedDevEui}`,
        deviceError.message,
      );
      throw new InternalServerErrorException('Failed to fetch device');
    }

    if (!device) {
      throw new NotFoundException('Device not found');
    }

    const { data: deviceType, error: deviceTypeError } = (await client
      .from('cw_device_type')
      .select('*')
      .eq('id', device.type)
      .maybeSingle()) as SingleResult<DeviceTypeRow>;

    if (deviceTypeError) {
      throw new InternalServerErrorException('Failed to fetch device type');
    }

    if (!deviceType) {
      throw new NotFoundException('Device type not found');
    }

    const startDate = new Date(start).toISOString();
    const endDate = new Date(end).toISOString();

    // Air rows carry their annotations, same as findData: the report
    // note-editing page reads notes from this endpoint's rows.
    const withAnnotations =
      deviceType.data_table_v2 === 'cw_air_data'
        ? '*, cw_air_annotations(*)'
        : '*';

    const { data: latestData, error: dataError } = (await client
      .from(deviceType.data_table_v2)
      .select(withAnnotations)
      .eq('dev_eui', normalizedDevEui)
      .gte('created_at', startDate)
      .lte('created_at', endDate)
      .order('created_at', { ascending: false })
      .range(skip, skip + take - 1)) as ListResult<SensorDataRow>;

    if (dataError) {
      throw new InternalServerErrorException('Failed to fetch Data');
    }

    if (!latestData || latestData.length === 0) {
      throw new NotFoundException('Data not found');
    }

    return {
      skip,
      take,
      data: hideStaffAuthorsInRows(
        await this.withReadingAlerts(
          deviceType.data_table_v2,
          normalizedDevEui,
          latestData,
        ),
        user.isStaff,
      ),
    };
  }

  /**
   * One page of readings, each with the rule alarms the device was in at
   * that reading (`alerts`), from the alert service's trigger log.
   */
  private async withReadingAlerts(
    dataTable: string,
    devEui: string,
    rows: SensorDataRow[],
  ) {
    const times = rows
      .map((row) => Date.parse(String(row.created_at)))
      .filter(Number.isFinite);
    if (times.length === 0) return attachReadingAlerts(rows, [], new Map());
    const oldest = new Date(Math.min(...times)).toISOString();
    const newest = Math.max(...times);

    const client = this.supabaseService.getClient();
    // Alarms still open, or cleared no earlier than the oldest reading, that
    // began by the newest one (allowing for the trigger's processing lag).
    const { data, error } = (await client
      .from('cw_rule_trigger_log')
      .select('template_id, triggered_at, reset_at')
      .eq('dev_eui', devEui)
      .lte('triggered_at', new Date(newest + TRIGGER_LAG_MS).toISOString())
      .or(
        `reset_at.is.null,reset_at.gte."${oldest}"`,
      )) as ListResult<TriggerLogEntry>;
    if (error) {
      throw new InternalServerErrorException('Failed to fetch alerts');
    }
    const triggers = data ?? [];
    if (triggers.length === 0) return attachReadingAlerts(rows, [], new Map());

    const templateIds = [...new Set(triggers.map((t) => t.template_id))];
    const stampedAfterNewest = triggers.some(
      (t) => Date.parse(t.triggered_at) > newest,
    );
    const [templatesResult, nextResult] = await Promise.all([
      client.from('cw_rule_templates').select('id, name').in('id', templateIds),
      // A trigger stamped after the newest row may belong to the next
      // reading, which is not on this page.
      stampedAfterNewest
        ? client
            .from(dataTable)
            .select('created_at')
            .eq('dev_eui', devEui)
            .gt('created_at', new Date(newest).toISOString())
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (templatesResult.error || nextResult.error) {
      throw new InternalServerErrorException('Failed to fetch alerts');
    }

    const ruleNames = new Map(
      ((templatesResult.data ?? []) as { id: number; name: string }[]).map(
        (template) => [template.id, template.name],
      ),
    );
    const next = nextResult.data as { created_at?: string } | null;
    return attachReadingAlerts(
      rows,
      triggers,
      ruleNames,
      next?.created_at ?? null,
    );
  }

  public async findAllLatestData(
    user: AuthenticatedUser,
    skip: number = 0,
    take: number = 10,
    searchGroup?: string,
    searchName?: string,
    searchLocation?: string,
    locationGroup?: string,
  ): Promise<PagedDevicesResponse<Record<string, unknown>>> {
    const client = this.supabaseService.getClient();
    const hasLocationFilter =
      typeof searchLocation === 'string' && searchLocation.trim().length > 0;
    const locationIdFilter = hasLocationFilter
      ? Number(searchLocation)
      : undefined;
    const dataLocationSelect = deviceLocationEmbed('location_id, name', {
      inner: hasLocationFilter,
      groupFilter: Boolean(locationGroup),
    });
    const deviceGroupSelect = searchGroup
      ? DEVICE_GROUP_INNER_EMBED
      : DEVICE_GROUP_EMBED;

    let devicesQuery = client
      .from('cw_devices')
      .select(
        `dev_eui, name, location_id, last_data_updated_at, ${deviceGroupSelect}, cw_device_type(name, default_upload_interval, primary_data_v2, secondary_data_v2, data_table_v2), ${dataLocationSelect}, ${DEVICE_OWNER_MATCH_EMBED}`,
        { count: 'exact' },
      );

    devicesQuery = applyDeviceReadScope(
      devicesQuery,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    if (searchGroup) {
      devicesQuery = devicesQuery.ilike(DEVICE_GROUP_NAME, `%${searchGroup}%`);
    }
    if (searchName) {
      const safeName = sanitizeOrFilterTerm(searchName);
      devicesQuery = devicesQuery.or(
        `name.ilike.%${safeName}%,dev_eui.ilike.%${safeName}%`,
      );
    }
    if (hasLocationFilter && Number.isFinite(locationIdFilter)) {
      devicesQuery = devicesQuery.eq(
        'cw_locations.location_id',
        locationIdFilter,
      );
    }
    if (locationGroup) {
      // Both embeds are inner here (deviceLocationEmbed groupFilter), so
      // devices outside the group drop out.
      devicesQuery = devicesQuery.eq(DEVICE_LOCATION_GROUP_NAME, locationGroup);
    }

    const {
      data: device,
      count,
      error: deviceError,
    } = await devicesQuery
      .order('name', { ascending: false })
      .range(skip, skip + take - 1);

    if (deviceError) {
      throw new InternalServerErrorException('Failed to fetch device');
    }

    if (!device) {
      throw new NotFoundException('Device not found');
    }
    if (device.length === 0) {
      throw new NotFoundException('No devices found');
    }

    // The select string is built at runtime, so supabase-js cannot type it.
    const deviceRows = device as unknown as LatestDeviceRecord[];
    const devicesWithLatestData = (
      await Promise.all(
        deviceRows.map(async (d) => {
          const deviceType = Array.isArray(d.cw_device_type)
            ? d.cw_device_type[0]
            : d.cw_device_type;
          if (!deviceType) {
            this.logger.warn(
              `Skipping device ${d.dev_eui} because its device type is missing`,
            );
            return null;
          }

          const location = Array.isArray(d.cw_locations)
            ? d.cw_locations[0]
            : d.cw_locations;

          const latestFields = new Set([
            'created_at',
            deviceType.primary_data_v2,
            deviceType.secondary_data_v2,
          ]);

          if (deviceType.data_table_v2 === 'cw_air_data') {
            latestFields.add('humidity');
          }

          // sometimes the SET has empty values, we need to clean them
          const latestFieldsCleaned = new Set(
            [...latestFields].filter((v) => v !== ''),
          );

          const { data: latestData, error: dataError } = await client
            .from(deviceType.data_table_v2)
            .select(Array.from(latestFieldsCleaned).join(', '))
            .eq('dev_eui', d.dev_eui)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (dataError) {
            this.logger.warn(
              `Skipping device ${d.dev_eui} because its latest data query failed: ${dataError.message}`,
            );
            return null;
          }
          if (!latestData) {
            this.logger.debug(
              `Skipping device ${d.dev_eui} because it has no latest primary data`,
            );
            return null;
          }

          const latestRow = latestData as unknown as Record<string, unknown> & {
            created_at: string;
            humidity?: number | null;
          };

          const primaryField = deviceType.primary_data_v2;
          const secondaryField = deviceType.secondary_data_v2;
          return {
            dev_eui: d.dev_eui,
            name: d.name,
            device_type: deviceType.name,
            location_name: location?.name ?? 'n/a',
            location_id: d.location_id,
            group: groupName(d.device_group),
            created_at: d.last_data_updated_at,
            default_upload_interval: deviceType.default_upload_interval,
            [primaryField]: latestRow[primaryField],
            [secondaryField]: latestRow[secondaryField],
            // if humidity, add it here
            humidity: latestRow.humidity,
          };
        }),
      )
    ).filter(
      (deviceRow): deviceRow is NonNullable<typeof deviceRow> =>
        deviceRow !== null,
    );

    return {
      total: count ?? 0,
      skip,
      take,
      data: devicesWithLatestData,
    };
  }

  public async findAllDevicesInLocation(
    user: AuthenticatedUser,
    locationId: number,
    /** Sort language: the request's Accept-Language (see naturalSort). */
    locale?: string,
  ): Promise<LocationDeviceRecord[]> {
    const client = this.supabaseService.getClient();

    let query = client
      .from('cw_devices')
      .select(`*, ${DEVICE_OWNER_MATCH_EMBED}, ${DEVICE_GROUP_EMBED}`)
      .eq('location_id', locationId);

    query = applyDeviceReadScope(
      query,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    // dev_eui order makes equal names come out the same way every time.
    const { data: devices, error: devicesError } = await query.order(
      'dev_eui',
      { ascending: true },
    );

    if (devicesError) {
      throw new InternalServerErrorException('Failed to fetch devices');
    }

    if (!devices || devices.length === 0) {
      throw new NotFoundException('No devices found for this location');
    }

    const rows = naturalSort(
      (devices as DeviceRecord[]).map(withDeviceGroup),
      (d) => d.name,
      { locale },
    );
    const signals = await this.findGatewaySignals(
      rows.map((device) => device.dev_eui),
    );
    return rows.map((device) => ({
      ...device,
      gateway_signals: signals.get(device.dev_eui) ?? [],
    }));
  }

  /**
   * Every gateway's latest reading of each device, in one query per 100
   * devices. Gateway identity is left out, so no gateway visibility check is
   * needed: the readings alone are what GatewayService.findByDevice already
   * returns for gateways the caller cannot see.
   */
  private async findGatewaySignals(
    devEuis: string[],
  ): Promise<Map<string, DeviceGatewaySignal[]>> {
    const client = this.supabaseService.getClient();
    const byDevice = new Map<string, DeviceGatewaySignal[]>();

    for (let i = 0; i < devEuis.length; i += 100) {
      const { data, error } = (await client
        .from('cw_device_gateway')
        .select('dev_eui, rssi, snr, last_update')
        .in('dev_eui', devEuis.slice(i, i + 100))) as {
        data: (DeviceGatewaySignal & { dev_eui: string })[] | null;
        error: PostgrestError | null;
      };
      if (error) {
        throw new InternalServerErrorException(
          'Failed to fetch device gateway signals',
        );
      }
      for (const { dev_eui, ...signal } of data ?? []) {
        const list = byDevice.get(dev_eui);
        if (list) list.push(signal);
        else byDevice.set(dev_eui, [signal]);
      }
    }
    return byDevice;
  }

  public async findLatestData(
    user: AuthenticatedUser,
    devEui: string,
    primaryAndSecondaryOnly = false,
  ) {
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }

    let deviceQuery = client
      .from('cw_devices')
      .select(`*, ${DEVICE_OWNER_MATCH_EMBED}`)
      .eq('dev_eui', normalizedDevEui);

    deviceQuery = applyDeviceReadScope(
      deviceQuery,
      user,
      await this.accessService.getReadableOrgIds(user),
    );

    const { data: device, error: deviceError } =
      (await deviceQuery.single()) as SingleResult<DeviceRecord>;

    if (deviceError) {
      throw new InternalServerErrorException('Failed to fetch device');
    }

    if (!device) {
      throw new NotFoundException('Device not found');
    }

    const { data: deviceType, error: deviceTypeError } = (await client
      .from('cw_device_type')
      .select('*')
      .eq('id', device.type)
      .maybeSingle()) as SingleResult<DeviceTypeRow>;

    if (deviceTypeError) {
      throw new InternalServerErrorException('Failed to fetch device type');
    }

    if (!deviceType) {
      throw new NotFoundException('Device type not found');
    }

    const { data: latestData, error: dataError } = (await client
      .from(deviceType.data_table_v2)
      .select('*')
      .eq('dev_eui', normalizedDevEui)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()) as SingleResult<SensorDataRow>;

    if (dataError) {
      throw new InternalServerErrorException('Failed to fetch latest data');
    }

    if (!latestData) {
      throw new NotFoundException('Latest data not found');
    }

    if (primaryAndSecondaryOnly) {
      const primaryField = deviceType.primary_data_v2;
      const secondaryField = deviceType.secondary_data_v2;
      if (!primaryField && !secondaryField) {
        throw new NotFoundException(
          'Primary or secondary data field not defined for this device type',
        );
      }
      return {
        dev_eui: normalizedDevEui,
        device_type: deviceType.name,
        created_at: device.last_data_updated_at ?? device.created_at,
        lastUpdated: device.last_data_updated_at,
        upload_interval:
          device.upload_interval ?? deviceType.default_upload_interval,
        location_id: device.location_id,
        [primaryField]: latestData[primaryField],
        [secondaryField]: latestData[secondaryField],
        // humidity: latestData.humidity,
      };
    }

    return latestData;
  }

  public async createDevice(
    user: AuthenticatedUser,
    devEui: string,
    device: CreateDeviceDto,
  ) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;
    const isGlobalUser = user.isStaff;
    // DevEUIs are stored as 16 upper-case hex characters; a different spelling
    // of the same EUI must not become a second device.
    const normalizedDevEui = (devEui ?? '')
      .replace(/[\s:-]/g, '')
      .toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(normalizedDevEui)) {
      throw new BadRequestException(
        'dev_eui must be 16 hexadecimal characters',
      );
    }

    // Adding a device to a location is a location-manage action: the
    // location's implicit owner, Admins, and Managers may do it. (Previously
    // this required the literal owner, locking location Admins out.)
    // 404 when the location is invisible, 403 when below Manager.
    if (!device.location_id) {
      throw new BadRequestException('location_id is required');
    }
    const locationAccess = await this.accessService.assertLocationAccess(
      user,
      device.location_id,
      Action.LocationDeviceCreate,
    );

    // A device CropWatch reserved for another organization (key inventory)
    // cannot be claimed here either — same rule as guided setup.
    if (!isGlobalUser) {
      const { data: reservation, error: reservationError } = (await client
        .from('cw_device_inventory')
        .select('org_id')
        .eq('dev_eui', normalizedDevEui)
        .maybeSingle()) as {
        data: { org_id: string | null } | null;
        error: { code?: string } | null;
      };
      if (reservationError) {
        throw new InternalServerErrorException('Failed to check the device');
      }
      if (reservation?.org_id && reservation.org_id !== locationAccess.orgId) {
        throw new ConflictException(
          'This device is registered to another CropWatch account.',
        );
      }
    }

    // Creating a device consumes an unassigned license seat (the TTI device
    // quota paywall). CropWatch staff are exempt, mirroring the location gate,
    // but a staff-supplied license_id is still validated and consumed.
    const licenseId = device.license_id ?? null;
    if (!isGlobalUser && !licenseId) {
      throw new ForbiddenException(
        'An available device license is required to create a device.',
      );
    }
    if (licenseId) {
      await this.paymentsService.assertLicenseAvailable(user, licenseId);
    }

    // create the device
    const { data: createdDeviceData, error: createDeviceError } = (await client
      .from('cw_devices')
      .insert({
        dev_eui: normalizedDevEui,
        name: device.name,
        type: device.type,
        upload_interval: device.upload_interval,
        location_id: device.location_id,
        user_id: userId,
      })
      .select(`*, ${DEVICE_GROUP_EMBED}`)
      .single()) as SingleResult<DeviceRecord>;

    if (createDeviceError) {
      // Surface the causes a user can fix; everything else stays a logged 500.
      if (createDeviceError.code === '23505') {
        throw new ConflictException(
          `A device with DevEUI ${normalizedDevEui} is already registered.`,
        );
      }
      if (createDeviceError.code === '23503') {
        throw new BadRequestException(
          'The selected device type or location does not exist.',
        );
      }
      this.logger.error(
        `createDevice ${normalizedDevEui}: ${createDeviceError.code} ${createDeviceError.message}`,
      );
      throw new InternalServerErrorException('Failed to create device');
    }
    if (!createdDeviceData) {
      throw new InternalServerErrorException('Failed to create device');
    }

    /*
     * Organizations model (PR-B): new devices no longer receive per-user
     * Disabled fan-out rows. Access now resolves as: device override row,
     * else the caller's LOCATION grant default — so everyone granted the
     * location sees a new device at their location default immediately.
     * (Before, every new device started Disabled for every shared user.)
     */

    // Consume the seat immediately so the new device cannot exist unlicensed.
    // If that fails, remove the device again so a retry is not blocked by a
    // half-created, unlicensed device holding the DevEUI.
    if (licenseId) {
      try {
        await this.paymentsService.assignLicense(
          user,
          licenseId,
          normalizedDevEui,
        );
      } catch (error) {
        const { error: rollbackError } = await client
          .from('cw_devices')
          .delete()
          .eq('dev_eui', normalizedDevEui);
        if (rollbackError) {
          this.logger.error(
            `createDevice ${normalizedDevEui}: license assignment failed and rollback failed: ${rollbackError.message}`,
          );
        }
        throw error;
      }
    }

    return withDeviceGroup(createdDeviceData);
  }

  async replaceDevice(
    user: AuthenticatedUser,
    devEui: string,
    newDevice: CreateDeviceDto,
  ) {
    // Ensure user has access to the device they want to replace
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }

    // Replacing is an Admin-tier action on BOTH devices: the one being
    // replaced and the replacement. (Previously the replacement was checked
    // by re-querying the old eui, so no authorization ran against it.)
    await this.accessService.assertDeviceAccess(
      user,
      normalizedDevEui,
      Action.DeviceReplace,
    );

    const normalizedNewDevEui = newDevice.dev_eui?.trim();
    if (!normalizedNewDevEui) {
      throw new BadRequestException('Replacement dev_eui is required');
    }
    await this.accessService.assertDeviceAccess(
      user,
      normalizedNewDevEui,
      Action.DeviceReplace,
    );

    // We have access to both devices, let's now update the existing device with the new device.
    const { data: updatedDeviceData, error: updateDeviceError } = (await client
      .from('cw_devices')
      .update({
        dev_eui: newDevice.dev_eui,
        name: newDevice.name,
        type: newDevice.type,
        upload_interval: newDevice.upload_interval,
        location_id: newDevice.location_id,
      })
      .eq('dev_eui', normalizedDevEui)
      .select(`*, ${DEVICE_GROUP_EMBED}`)
      .single()) as SingleResult<DeviceRecord>;

    if (updateDeviceError) {
      throw new InternalServerErrorException('Failed to update device');
    }

    if (!updatedDeviceData) {
      throw new NotFoundException('Device not found');
    }

    return withDeviceGroup(updatedDeviceData);
  }

  async updatePermissionLevel(
    user: AuthenticatedUser,
    devEui: string,
    targetUserEmail: string,
    permissionLevel: number,
  ) {
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }
    if (!targetUserEmail) {
      throw new BadRequestException('targetUserEmail is required');
    }
    if (!permissionLevel) {
      throw new BadRequestException('permissionLevel is required');
    }

    // Changing device permissions is an Admin-tier action:
    // 404 when the device is invisible, 403 when below Admin.
    const access = await this.accessService.assertDeviceAccess(
      user,
      normalizedDevEui,
      Action.DeviceGrant,
    );

    // Get the user we plan to update permission for
    const { data: targetUser, error: targetUserError } = await client
      .from('profiles')
      .select('id')
      .eq('email', targetUserEmail)
      .maybeSingle();

    if (targetUserError) {
      throw new InternalServerErrorException('Failed to fetch user data');
    }
    if (!targetUser) {
      throw new NotFoundException('User with the provided email not found');
    }

    // Grant ceiling: no touching the implicit owner's access, no changing
    // your own level, and no granting a level stronger than your own.
    const { data: targetRow, error: targetRowError } = (await client
      .from('cw_device_owners')
      .select('permission_level')
      .eq('dev_eui', normalizedDevEui)
      .eq('user_id', targetUser.id)
      .maybeSingle()) as SingleResult<Pick<DeviceOwnerRow, 'permission_level'>>;
    if (targetRowError) {
      throw new InternalServerErrorException(
        'Failed to fetch device permissions',
      );
    }

    assertCanGrant({
      actor: {
        isStaff: user.isStaff,
        isOwner: access.isOwner,
        level: access.level,
      },
      target: {
        isResourceOwner:
          access.ownerId != null && targetUser.id === access.ownerId,
        isSelf: targetUser.id === user.sub,
        currentLevel: targetRow?.permission_level ?? null,
      },
      newLevel: permissionLevel,
    });

    // do the thing
    const { data, error } = (await client
      .from('cw_device_owners')
      .update({ permission_level: permissionLevel })
      .eq('dev_eui', normalizedDevEui)
      .eq('user_id', targetUser.id)
      .select('*')) as ListResult<DeviceOwnerRow>;

    if (!data || error) {
      throw new BadRequestException(
        'You do not have permission to update this device',
      );
    }

    return data;
  }

  async updateDevice(
    user: AuthenticatedUser,
    devEui: string,
    name: string,
    group: string | null,
    location_id: number,
    /** A crop id (soil sensors only), null to clear it, undefined to leave it as is. */
    cropTypeId?: number | null,
  ) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }
    if (!name) {
      throw new BadRequestException('Device name is required');
    }
    if (!group) {
      group = null; // allow empty group, but not null/undefined
    }
    if (!location_id) {
      throw new BadRequestException('Device location is required');
    }

    // Editing a device is a Manager-tier action:
    // 404 when the device is invisible, 403 when below Manager.
    const access = await this.accessService.assertDeviceAccess(
      user,
      normalizedDevEui,
      Action.DeviceEdit,
    );

    const isMovingLocation = Number(access.locationId) !== Number(location_id);

    // Moving a device hands it over to the destination location:
    //  * the destination location's owner becomes the device owner,
    //  * the mover becomes a device Admin,
    //  * every other member of the destination location starts Disabled,
    //  * all permissions from the previous location are removed.
    let destinationOwnerId: string | null = null;
    let destinationOrgId: string | null = null;
    let destinationMemberIds: string[] = [];

    if (isMovingLocation) {
      // Adding a device to a location is a location-manage action, so the
      // mover needs owner/Admin/Manager rights on the destination too.
      let destinationQuery = client
        .from('cw_locations')
        .select(
          `location_id, owner_id, org_id, ${LOCATION_OWNER_MATCH_EMBED}, cw_location_owners(user_id)`,
        )
        .eq('location_id', location_id);

      destinationQuery = applyLocationManageScope(
        destinationQuery,
        user,
        undefined,
        await this.accessService.getManagedOrgIds(user),
      );

      const { data: destination, error: destinationError } =
        (await destinationQuery.maybeSingle()) as SingleResult<
          Pick<LocationRow, 'location_id' | 'owner_id' | 'org_id'> & {
            cw_location_owners: Pick<LocationOwnerRow, 'user_id'>[] | null;
          }
        >;

      if (destinationError) {
        throw new InternalServerErrorException(
          'Failed to verify the destination location',
        );
      }
      if (!destination) {
        throw new ForbiddenException(
          'You do not have permission to move this device to that location',
        );
      }

      destinationOwnerId = destination.owner_id ?? null;
      destinationOrgId = destination.org_id ?? null;
      destinationMemberIds = (destination.cw_location_owners ?? [])
        .map((member: { user_id: string | null }) => member.user_id)
        .filter((memberId: string | null): memberId is string =>
          Boolean(memberId),
        );
    }

    if (cropTypeId !== undefined && cropTypeId !== null) {
      await this.assertCropAssignable(client, normalizedDevEui, cropTypeId);
    }
    // Every check passed: the group arrives as a name and the row stores its
    // id, looked up in the org the device will be in. That is its location's
    // org (org_fill_device_org sets it from location_id on every save), or
    // its current org when the location has none. Resolved last, so a refused
    // save adds no group.
    const locationOrgId = isMovingLocation
      ? destinationOrgId
      : await this.findLocationOrgId(client, location_id);
    const updatePayload: TableUpdate<'cw_devices'> = {
      name,
      group_id: await this.groupsService.resolveForWrite(
        'device',
        user,
        group,
        locationOrgId ?? access.orgId,
      ),
      location_id,
    };
    if (cropTypeId !== undefined) {
      updatePayload.crop_type_id = cropTypeId;
    }
    if (isMovingLocation && destinationOwnerId) {
      // Device ownership follows the location owner.
      updatePayload.user_id = destinationOwnerId;
    }

    const { data, error } = (await client
      .from('cw_devices')
      .update(updatePayload)
      .eq('dev_eui', devEui)
      .select(`*, ${DEVICE_GROUP_EMBED}`)) as ListResult<DeviceRecord>;

    if (!data || error) {
      throw new BadRequestException('Failed to update device');
    }

    if (isMovingLocation) {
      await this.resetDevicePermissionsForMove(
        client,
        normalizedDevEui,
        userId,
        destinationOwnerId,
        destinationMemberIds,
      );
    }

    return data.map(withDeviceGroup);
  }

  /**
   * Permanently deletes a device and all of its data (owner-only).
   *
   * Sensor data is purged first in batches (purge_device_data_batch) so no
   * single statement runs into PostgREST's 8s timeout, then delete_device
   * frees the device's licenses and removes the device row in one
   * transaction (supabase/updates/028_delete_device.sql).
   *
   * A very large device may not finish purging within the time budget; the
   * device row is then left in place and `complete: false` is returned so
   * the caller can call again to continue where it stopped.
   */
  async deleteDevice(
    user: AuthenticatedUser,
    devEui: string,
  ): Promise<DeleteDeviceResult> {
    const client = this.supabaseService.getClient();
    const normalizedDevEui = devEui?.trim();
    if (!normalizedDevEui) {
      throw new BadRequestException('dev_eui is required');
    }

    // Deleting is owner-only: 404 when the device is invisible, 403 otherwise.
    await this.accessService.assertDeviceAccess(
      user,
      normalizedDevEui,
      Action.DeviceDelete,
    );

    const startedAt = Date.now();
    let purgedRows = 0;
    for (;;) {
      if (Date.now() - startedAt > DELETE_DEVICE_TIME_BUDGET_MS) {
        this.logger.warn(
          `deleteDevice ${normalizedDevEui}: purge paused after ${purgedRows} rows (time budget)`,
        );
        return { dev_eui: normalizedDevEui, complete: false, purgedRows };
      }
      const { data, error } = (await client.rpc('purge_device_data_batch', {
        p_dev_eui: normalizedDevEui,
        p_batch_size: DELETE_DEVICE_BATCH_SIZE,
      })) as SingleResult<number>;
      if (error) {
        this.logger.error(
          `deleteDevice ${normalizedDevEui}: purge failed: ${error.message}`,
        );
        throw new InternalServerErrorException('Failed to delete device data');
      }
      if (!data) {
        break;
      }
      purgedRows += data;
    }

    const { data, error } = (await client.rpc('delete_device', {
      p_dev_eui: normalizedDevEui,
    })) as SingleResult<{ deleted?: Record<string, number> }>;
    if (error) {
      if (error.message?.includes('DEVICE_NOT_FOUND')) {
        throw new NotFoundException('Device not found');
      }
      this.logger.error(
        `deleteDevice ${normalizedDevEui}: delete failed: ${error.message}`,
      );
      throw new InternalServerErrorException('Failed to delete device');
    }

    this.logger.log(
      `deleteDevice ${normalizedDevEui} by ${user.sub}: purged ${purgedRows} rows, ${JSON.stringify(data?.deleted ?? {})}`,
    );
    return {
      dev_eui: normalizedDevEui,
      complete: true,
      purgedRows,
      deleted: data?.deleted ?? {},
    };
  }

  /**
   * A crop goes only on a soil sensor (a cw_soil_data device type), and only
   * a crop on offer in the picker (cw_crop_types.is_active).
   */
  private async assertCropAssignable(
    client: ReturnType<SupabaseService['getClient']>,
    devEui: string,
    cropTypeId: number,
  ): Promise<void> {
    const [deviceResult, cropResult] = await Promise.all([
      client
        .from('cw_devices')
        .select('cw_device_type(data_table_v2)')
        .eq('dev_eui', devEui)
        .maybeSingle(),
      client
        .from('cw_crop_types')
        .select('id')
        .eq('id', cropTypeId)
        .eq('is_active', true)
        .maybeSingle(),
    ]);

    if (deviceResult.error || cropResult.error) {
      throw new InternalServerErrorException('Failed to verify the crop type');
    }
    const embedded = (
      deviceResult.data as {
        cw_device_type?:
          | { data_table_v2?: string | null }
          | { data_table_v2?: string | null }[]
          | null;
      } | null
    )?.cw_device_type;
    const deviceType = Array.isArray(embedded) ? embedded[0] : embedded;
    if (deviceType?.data_table_v2 !== 'cw_soil_data') {
      throw new BadRequestException('Only soil sensors can have a crop');
    }
    if (!cropResult.data) {
      throw new BadRequestException('Unknown crop type');
    }
  }

  /**
   * After a device moves to a new location: wipe every permission row from
   * the previous location, grant the mover Admin, and give every other
   * member of the destination location a Disabled row (so the device shows
   * up as opt-in, mirroring createDevice). The destination owner gets no row
   * — ownership via cw_devices.user_id is implicit and outranks all levels.
   */
  /** The org of a location (null when it has none or does not exist). */
  private async findLocationOrgId(
    client: ReturnType<SupabaseService['getClient']>,
    locationId: number,
  ): Promise<string | null> {
    const { data, error } = (await client
      .from('cw_locations')
      .select('org_id')
      .eq('location_id', locationId)
      .maybeSingle()) as SingleResult<Pick<LocationRow, 'org_id'>>;
    if (error) {
      throw new InternalServerErrorException(
        'Failed to read the device location',
      );
    }
    return data?.org_id ?? null;
  }

  private async resetDevicePermissionsForMove(
    client: ReturnType<SupabaseService['getClient']>,
    devEui: string,
    moverId: string,
    destinationOwnerId: string | null,
    destinationMemberIds: string[],
  ): Promise<void> {
    const { error: deleteError } = await client
      .from('cw_device_owners')
      .delete()
      .eq('dev_eui', devEui);

    if (deleteError) {
      throw new InternalServerErrorException(
        'Failed to remove device permissions from the previous location',
      );
    }

    const levelByUserId = new Map<string, number>();
    for (const memberId of destinationMemberIds) {
      if (memberId === destinationOwnerId) continue;
      levelByUserId.set(memberId, PermissionLevel.DISABLED);
    }
    if (moverId && moverId !== destinationOwnerId) {
      levelByUserId.set(moverId, PermissionLevel.ADMIN);
    }

    if (levelByUserId.size === 0) {
      return;
    }

    const { error: insertError } = await client.from('cw_device_owners').insert(
      Array.from(levelByUserId, ([user_id, permission_level]) => ({
        dev_eui: devEui,
        user_id,
        permission_level,
      })),
    );

    if (insertError) {
      throw new InternalServerErrorException(
        'Failed to grant device permissions for the new location',
      );
    }
  }
}
