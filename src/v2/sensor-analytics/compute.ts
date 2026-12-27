import type { CropTargetDto } from '../../v1/crops/dto/crop-type.dto';
import { isDayHour, type Coordinates } from './daylight';
import { FIELDS, type Field, type Source } from './sources';
import type {
  SensorAnalyticsDayDto,
  SensorAnalyticsHourDto,
  SensorAnalyticsSummaryDto,
  SensorAnalyticsTargetsDto,
  TargetBandDto,
} from './dto/sensor-analytics.dto';

/**
 * The numbers behind a comparison of sensors: raw readings become hourly averages,
 * and every figure is made from those hours, so a sensor that sends more often
 * does not weigh more. No I/O here.
 */

/** A day counts when it has at least this many hours with data. */
export const MIN_HOURS_PER_DAY = 20;
/** A measurement counts when it has this share of the hours it is made from. */
const MIN_SHARE = 0.75;
/** For a day's light and hours with rain: a missing hour makes them too low. */
const MIN_SUM_SHARE = 0.9;
/** Relative humidity (%) from which an hour counts as humid. */
export const HUMID_FROM = 90;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** A row of the sensor's table. Numeric columns may arrive as strings. */
export type Reading = Record<string, number | string | null | undefined>;

/** More than all of the air: what a sensor sends when it has an error. */
const MAX_CO2 = 1_000_000;

type Part = 'all' | 'day' | 'night';

interface Day {
  date: string;
  complete: boolean;
  hours: Hour[];
  /** How many hours each part of the day has. */
  size: Record<Part, number>;
}

interface Hour {
  date: string;
  hour: number;
  isDay: boolean;
  /** Each measurement's average, or its total for counts. */
  values: Partial<Record<Field, number>>;
  lowest: Partial<Record<Field, number>>;
  highest: Partial<Record<Field, number>>;
}

export interface SensorAnalyticsInput {
  source: Source;
  readings: Reading[];
  /** Inclusive local dates, YYYY-MM-DD. */
  from: string;
  to: string;
  /** The zone's offset from UTC (ms) at a moment. */
  offsetMs: (instant: Date) => number;
  coordinates: Coordinates | null;
  targets: CropTargetDto[];
}

export interface SensorAnalyticsResult {
  coverage: number;
  gapDays: number;
  targets: SensorAnalyticsTargetsDto;
  summary: SensorAnalyticsSummaryDto;
  daily: SensorAnalyticsDayDto[];
  hourly: SensorAnalyticsHourDto[];
}

/** Every date from `from` to `to`, both included. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += DAY_MS) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  return dates;
}

export function computeSensorAnalytics(
  input: SensorAnalyticsInput,
): SensorAnalyticsResult {
  const targets = pickTargets(input.targets);
  const dates = datesBetween(input.from, input.to);
  const byDate = new Map<string, Hour[]>(dates.map((date) => [date, []]));
  for (const hour of toHours(input)) byDate.get(hour.date)?.push(hour);
  const days = dates.map((date) => toDay(date, byDate.get(date) ?? [], input));
  const covered = sum(days.map((day) => day.hours.length));

  return {
    coverage: round(Math.min(1, covered / (dates.length * 24)), 4) ?? 0,
    gapDays: days.filter((day) => !day.complete).length,
    targets,
    summary: summarize(days, targets),
    daily: days.map(summarizeDay),
    hourly: hourlyProfile(days),
  };
}

function toDay(date: string, hours: Hour[], input: SensorAnalyticsInput): Day {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const offset = input.offsetMs(new Date(midnight));
  const day = Array.from({ length: 24 }, (_, hour) =>
    isDayHour(midnight + hour * HOUR_MS - offset, hour, input.coordinates),
  ).filter(Boolean).length;
  return {
    date,
    complete: hours.length >= MIN_HOURS_PER_DAY,
    hours,
    size: { all: 24, day, night: 24 - day },
  };
}

/** Raw readings to one value per local clock hour. */
function toHours(input: SensorAnalyticsInput): Hour[] {
  const hours = new Map<
    string,
    Hour & { sums: Partial<Record<Field, [sum: number, n: number]>> }
  >();
  // The offset only changes on a full UTC hour, so one look-up per hour does.
  const offsets = new Map<number, number>();

  for (const reading of input.readings) {
    const time = Date.parse(String(reading[input.source.time]));
    if (!Number.isFinite(time)) continue;
    const utcHour = Math.floor(time / HOUR_MS);
    let offset = offsets.get(utcHour);
    if (offset === undefined) {
      offset = input.offsetMs(new Date(utcHour * HOUR_MS));
      offsets.set(utcHour, offset);
    }
    const start = Math.floor((time + offset) / HOUR_MS) * HOUR_MS;
    const local = new Date(start);
    const date = local.toISOString().slice(0, 10);
    const hour = local.getUTCHours();
    const key = `${date} ${hour}`;

    let entry = hours.get(key);
    if (!entry) {
      const isDay = isDayHour(start - offset, hour, input.coordinates);
      entry = {
        date,
        hour,
        isDay,
        values: {},
        lowest: {},
        highest: {},
        sums: {},
      };
      hours.set(key, entry);
    }
    for (const field of FIELDS) {
      const value = readField(reading, field, input.source);
      if (value === null) continue;
      const sum = (entry.sums[field] ??= [0, 0]);
      sum[0] += value;
      sum[1] += 1;
      entry.lowest[field] = Math.min(value, entry.lowest[field] ?? value);
      entry.highest[field] = Math.max(value, entry.highest[field] ?? value);
    }
  }

  const result: Hour[] = [];
  for (const { sums, ...hour } of hours.values()) {
    for (const field of FIELDS) {
      const sum = sums[field];
      if (sum) {
        hour.values[field] = input.source.counts ? sum[0] : sum[0] / sum[1];
      }
    }
    if (Object.keys(hour.values).length > 0) result.push(hour);
  }
  return result;
}

/** A usable number, or null. */
function readField(
  reading: Reading,
  field: Field,
  { columns }: Source,
): number | null {
  const number = (name: Field) => {
    const column = columns[name];
    const raw = column === undefined ? null : reading[column];
    if (raw === null || raw === undefined || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const value = number(field);
  // Moisture of exactly 0 means the probe is not in the soil (or not
  // connected), so neither its moisture nor its EC says anything.
  if (
    (field === 'soilMoisture' || field === 'soilEc') &&
    number('soilMoisture') === 0
  ) {
    return null;
  }
  if (field === 'co2' && value !== null && (value <= 0 || value > MAX_CO2)) {
    return null;
  }
  return value;
}

/**
 * One measurement's hourly averages in a part of the day; empty when the day,
 * or this measurement on it, has too many hours missing.
 */
function measured(
  day: Day,
  field: Field,
  part: Part = 'all',
  minShare = MIN_SHARE,
): number[] {
  if (!day.complete) return [];
  const found = values(
    day.hours.filter(
      (hour) => part === 'all' || hour.isDay === (part === 'day'),
    ),
    field,
  );
  return found.length > 0 && found.length >= day.size[part] * minShare
    ? found
    : [];
}

function humidHours(day: Day): number | null {
  const humidity = measured(day, 'airHumidity');
  return humidity.length === 0
    ? null
    : humidity.filter((value) => value >= HUMID_FROM).length;
}

/** Light over the day (mol/m²): an hour at 1 µmol/m²/s is 0.0036 mol/m². */
function light(day: Day): number | null {
  const hours = measured(day, 'ppfd', 'day', MIN_SUM_SHARE);
  return hours.length === 0 ? null : sum(hours) * 0.0036;
}

/**
 * Hours with rain. Not how much fell: a reading is how hard it rains at that
 * moment (up to 305 mm/h in a burst), so adding them up says nothing.
 */
function rainHours(day: Day): number | null {
  const hours = measured(day, 'rain', 'all', MIN_SUM_SHARE);
  return hours.length === 0 ? null : hours.filter((rate) => rate > 0).length;
}

/** Everything counted on a day. An hour without a row had nothing to count. */
function counted(day: Day, field: Field): number | null {
  const hours = day.complete ? values(day.hours, field) : [];
  return hours.length === 0 ? null : sum(hours);
}

/** The highest single reading of a day. */
function highest(day: Day, field: Field): number | null {
  return measured(day, field).length === 0
    ? null
    : Math.max(...day.hours.map((hour) => hour.highest[field] ?? -Infinity));
}

function lowest(day: Day, field: Field): number | null {
  return measured(day, field).length === 0
    ? null
    : Math.min(...day.hours.map((hour) => hour.lowest[field] ?? Infinity));
}

function summarizeDay(day: Day): SensorAnalyticsDayDto {
  const average = (field: Field, digits: number, part?: Part) =>
    round(mean(measured(day, field, part)), digits);
  return {
    date: day.date,
    complete: day.complete,
    temperature: average('airTemperature', 2),
    dayTemperature: average('airTemperature', 2, 'day'),
    nightTemperature: average('airTemperature', 2, 'night'),
    humidity: average('airHumidity', 1),
    humidHours: humidHours(day),
    co2: average('co2', 0, 'day'),
    co2Night: average('co2', 0, 'night'),
    light: round(light(day), 2),
    illuminance: average('illuminance', 0, 'day'),
    uvMax: round(highest(day, 'uvIndex'), 1),
    rainHours: rainHours(day),
    windSpeed: average('windSpeed', 1),
    pressure: average('pressure', 1),
    soilTemperature: average('soilTemperature', 2),
    soilMoisture: average('soilMoisture', 2),
    soilEc: average('soilEc', 3),
    soilPh: average('soilPh', 2),
    waterLevel: average('waterLevel', 0),
    people: counted(day, 'people'),
    bicycles: counted(day, 'bicycles'),
    motorcycles: counted(day, 'motorcycles'),
    cars: counted(day, 'cars'),
    trucks: counted(day, 'trucks'),
    buses: counted(day, 'buses'),
    trains: counted(day, 'trains'),
  };
}

function summarize(
  days: Day[],
  targets: SensorAnalyticsTargetsDto,
): SensorAnalyticsSummaryDto {
  /** The average of the daily values, so every day weighs the same. */
  const overDays = (value: (day: Day) => number | null) =>
    mean(days.map(value).filter((v): v is number => v !== null));
  const average = (field: Field, part?: Part) =>
    overDays((day) => mean(measured(day, field, part)));
  const hours = (field: Field, part?: Part) =>
    days.flatMap((day) => measured(day, field, part));

  const all = (value: (day: Day) => number | null) =>
    days.map(value).filter((v): v is number => v !== null);
  const top = (field: Field) => {
    const found = all((each) => highest(each, field));
    return found.length === 0 ? null : Math.max(...found);
  };
  const bottom = (field: Field) => {
    const found = all((each) => lowest(each, field));
    return found.length === 0 ? null : Math.min(...found);
  };
  const perDay = (field: Field) =>
    round(
      overDays((each) => counted(each, field)),
      0,
    );

  const day = average('airTemperature', 'day');
  const night = average('airTemperature', 'night');

  return {
    temperature: round(average('airTemperature'), 2),
    temperatureMax: round(top('airTemperature'), 2),
    temperatureMin: round(bottom('airTemperature'), 2),
    dayTemperature: round(day, 2),
    nightTemperature: round(night, 2),
    dayNightDifference:
      day === null || night === null ? null : round(day - night, 2),
    humidity: round(average('airHumidity'), 1),
    humidHours: round(overDays(humidHours), 1),
    co2: round(average('co2', 'day'), 0),
    co2Night: round(average('co2', 'night'), 0),
    co2Max: round(top('co2'), 0),
    light: round(overDays(light), 2),
    illuminance: round(average('illuminance', 'day'), 0),
    uvMax: round(
      overDays((each) => highest(each, 'uvIndex')),
      1,
    ),
    rainHours: round(overDays(rainHours), 1),
    windSpeed: round(average('windSpeed'), 1),
    windMax: round(top('windSpeed'), 1),
    pressure: round(average('pressure'), 1),
    dayTemperatureInTarget: shareInBand(
      hours('airTemperature', 'day'),
      targets.dayTemperature,
    ),
    soilTemperature: round(average('soilTemperature'), 2),
    soilTemperatureInTarget: shareInBand(
      hours('soilTemperature'),
      targets.soilTemperature,
    ),
    soilMoisture: round(average('soilMoisture'), 2),
    soilMoistureInTarget: shareInBand(
      hours('soilMoisture'),
      targets.soilMoisture,
    ),
    moistureSwing: round(standardDeviation(hours('soilMoisture')), 2),
    soilEc: round(average('soilEc'), 3),
    soilPh: round(average('soilPh'), 2),
    waterLevel: round(average('waterLevel'), 0),
    waterLevelMax: round(top('waterLevel'), 0),
    waterLevelMin: round(bottom('waterLevel'), 0),
    people: perDay('people'),
    bicycles: perDay('bicycles'),
    motorcycles: perDay('motorcycles'),
    cars: perDay('cars'),
    trucks: perDay('trucks'),
    buses: perDay('buses'),
    trains: perDay('trains'),
  };
}

/** The average of each clock hour, over the complete days. */
function hourlyProfile(days: Day[]): SensorAnalyticsHourDto[] {
  const hours = days.filter((day) => day.complete).flatMap((day) => day.hours);
  return Array.from({ length: 24 }, (_, hour) => {
    const now = hours.filter((entry) => entry.hour === hour);
    const average = (field: Field, digits: number) =>
      round(mean(values(now, field)), digits);
    return {
      hour,
      airTemperature: average('airTemperature', 2),
      soilTemperature: average('soilTemperature', 2),
      co2: average('co2', 0),
      waterLevel: average('waterLevel', 0),
      people: average('people', 1),
      cars: average('cars', 1),
    };
  });
}

function pickTargets(targets: CropTargetDto[]): SensorAnalyticsTargetsDto {
  const band = (
    metric: string,
    period: 'all' | 'day' | 'night',
  ): TargetBandDto | null => {
    const rows = targets.filter((target) => target.metric === metric);
    const row =
      rows.find((target) => target.period === period) ??
      rows.find((target) => target.period === 'all');
    if (!row || (row.optimal_min === null && row.optimal_max === null)) {
      return null;
    }
    return { min: row.optimal_min, max: row.optimal_max };
  };
  return {
    dayTemperature: band('air_temperature', 'day'),
    nightTemperature: band('air_temperature', 'night'),
    light: band('dli', 'all'),
    soilTemperature: band('soil_temperature', 'all'),
    soilMoisture: band('soil_moisture', 'all'),
    soilPh: band('soil_ph', 'all'),
  };
}

function values(hours: Hour[], field: Field): number[] {
  return hours.flatMap((hour) => {
    const value = hour.values[field];
    return value === undefined ? [] : [value];
  });
}

function sum(numbers: number[]): number {
  return numbers.reduce((total, n) => total + n, 0);
}

function mean(numbers: number[]): number | null {
  return numbers.length === 0 ? null : sum(numbers) / numbers.length;
}

function standardDeviation(numbers: number[]): number | null {
  const average = mean(numbers);
  if (average === null) return null;
  return Math.sqrt(
    sum(numbers.map((n) => (n - average) ** 2)) / numbers.length,
  );
}

/** The share (0 to 1) of the hours inside the band. */
function shareInBand(
  numbers: number[],
  band: TargetBandDto | null,
): number | null {
  if (!band || numbers.length === 0) return null;
  const inside = numbers.filter(
    (n) =>
      (band.min === null || n >= band.min) &&
      (band.max === null || n <= band.max),
  );
  return round(inside.length / numbers.length, 4);
}

function round(value: number | null, digits: number): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
