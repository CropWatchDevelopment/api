import type { CropTargetDto } from '../../v1/crops/dto/crop-type.dto';
import { isDayHour, type Coordinates } from './daylight';
import type {
  SoilAnalyticsDayDto,
  SoilAnalyticsHourDto,
  SoilAnalyticsSummaryDto,
  SoilAnalyticsTargetsDto,
  SoilTargetBandDto,
} from './dto/soil-analytics.dto';

/**
 * The numbers behind a soil comparison: raw readings become hourly averages,
 * and every figure is made from those hours, so a sensor that sends more often
 * does not weigh more. No I/O here.
 */

/** A day counts when it has at least this many hours with data. */
export const MIN_HOURS_PER_DAY = 20;
/** A measurement counts when it has this share of the hours it is made from. */
const MIN_SHARE = 0.75;
/** Light is a sum, so a missing hour makes it too low: only a few may miss. */
const MIN_LIGHT_SHARE = 0.9;
/** Relative humidity (%) from which an hour counts as humid. */
export const HUMID_FROM = 90;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface SoilReading {
  created_at: string;
  temperature_c: number | string | null;
  moisture: number | string | null;
  ec: number | string | null;
  ph: number | string | null;
  air_temperature_c: number | string | null;
  air_humidity: number | string | null;
  ppfd: number | string | null;
  co2: number | string | null;
}

const FIELDS = [
  'temperature_c',
  'moisture',
  'ec',
  'ph',
  'air_temperature_c',
  'air_humidity',
  'ppfd',
  'co2',
] as const;
type Field = (typeof FIELDS)[number];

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
  values: Partial<Record<Field, number>>;
}

export interface SoilAnalyticsInput {
  readings: SoilReading[];
  /** Inclusive local dates, YYYY-MM-DD. */
  from: string;
  to: string;
  /** The zone's offset from UTC (ms) at a moment. */
  offsetMs: (instant: Date) => number;
  coordinates: Coordinates | null;
  targets: CropTargetDto[];
}

export interface SoilAnalyticsResult {
  coverage: number;
  gapDays: number;
  targets: SoilAnalyticsTargetsDto;
  summary: SoilAnalyticsSummaryDto;
  daily: SoilAnalyticsDayDto[];
  hourly: SoilAnalyticsHourDto[];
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

export function computeSoilAnalytics(
  input: SoilAnalyticsInput,
): SoilAnalyticsResult {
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

function toDay(date: string, hours: Hour[], input: SoilAnalyticsInput): Day {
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

/** Raw readings to one average per local clock hour. */
function toHours(input: SoilAnalyticsInput): Hour[] {
  const hours = new Map<
    string,
    Hour & { sums: Partial<Record<Field, [sum: number, n: number]>> }
  >();
  // The offset only changes on a full UTC hour, so one look-up per hour does.
  const offsets = new Map<number, number>();

  for (const reading of input.readings) {
    const time = Date.parse(reading.created_at);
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
      entry = { date, hour, isDay, values: {}, sums: {} };
      hours.set(key, entry);
    }
    for (const field of FIELDS) {
      const value = readField(reading, field);
      if (value === null) continue;
      const sum = (entry.sums[field] ??= [0, 0]);
      sum[0] += value;
      sum[1] += 1;
    }
  }

  const result: Hour[] = [];
  for (const { sums, ...hour } of hours.values()) {
    for (const field of FIELDS) {
      const sum = sums[field];
      if (sum) hour.values[field] = sum[0] / sum[1];
    }
    if (Object.keys(hour.values).length > 0) result.push(hour);
  }
  return result;
}

/** A usable number, or null. Numeric columns may arrive as strings. */
function readField(reading: SoilReading, field: Field): number | null {
  const raw = reading[field];
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  // Moisture of exactly 0 means the probe is not in the soil (or not
  // connected), so neither its moisture nor its EC says anything.
  if (
    (field === 'moisture' || field === 'ec') &&
    reading.moisture !== null &&
    Number(reading.moisture) === 0
  ) {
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
  const humidity = measured(day, 'air_humidity');
  return humidity.length === 0
    ? null
    : humidity.filter((value) => value >= HUMID_FROM).length;
}

/** Light over the day (mol/m²): an hour at 1 µmol/m²/s is 0.0036 mol/m². */
function light(day: Day): number | null {
  const hours = measured(day, 'ppfd', 'day', MIN_LIGHT_SHARE);
  return hours.length === 0 ? null : sum(hours) * 0.0036;
}

function summarizeDay(day: Day): SoilAnalyticsDayDto {
  const average = (field: Field, digits: number, part?: Part) =>
    round(mean(measured(day, field, part)), digits);
  return {
    date: day.date,
    complete: day.complete,
    dayTemperature: average('air_temperature_c', 2, 'day'),
    nightTemperature: average('air_temperature_c', 2, 'night'),
    humidHours: humidHours(day),
    light: round(light(day), 2),
    soilTemperature: average('temperature_c', 2),
    soilMoisture: average('moisture', 2),
    soilEc: average('ec', 3),
    soilPh: average('ph', 2),
  };
}

function summarize(
  days: Day[],
  targets: SoilAnalyticsTargetsDto,
): SoilAnalyticsSummaryDto {
  /** The average of the daily values, so every day weighs the same. */
  const overDays = (value: (day: Day) => number | null) =>
    mean(days.map(value).filter((v): v is number => v !== null));
  const average = (field: Field, part?: Part) =>
    overDays((day) => mean(measured(day, field, part)));
  const hours = (field: Field, part?: Part) =>
    days.flatMap((day) => measured(day, field, part));

  const day = average('air_temperature_c', 'day');
  const night = average('air_temperature_c', 'night');

  return {
    dayTemperature: round(day, 2),
    nightTemperature: round(night, 2),
    dayNightDifference:
      day === null || night === null ? null : round(day - night, 2),
    humidity: round(average('air_humidity'), 1),
    humidHours: round(overDays(humidHours), 1),
    co2: round(average('co2', 'day'), 0),
    light: round(overDays(light), 2),
    dayTemperatureInTarget: shareInBand(
      hours('air_temperature_c', 'day'),
      targets.dayTemperature,
    ),
    soilTemperature: round(average('temperature_c'), 2),
    soilTemperatureInTarget: shareInBand(
      hours('temperature_c'),
      targets.soilTemperature,
    ),
    soilMoisture: round(average('moisture'), 2),
    soilMoistureInTarget: shareInBand(hours('moisture'), targets.soilMoisture),
    moistureSwing: round(standardDeviation(hours('moisture')), 2),
    soilEc: round(average('ec'), 3),
    soilPh: round(average('ph'), 2),
  };
}

/** The average of each clock hour, over the complete days. */
function hourlyProfile(days: Day[]): SoilAnalyticsHourDto[] {
  const hours = days.filter((day) => day.complete).flatMap((day) => day.hours);
  return Array.from({ length: 24 }, (_, hour) => {
    const now = hours.filter((entry) => entry.hour === hour);
    return {
      hour,
      airTemperature: round(mean(values(now, 'air_temperature_c')), 2),
      soilTemperature: round(mean(values(now, 'temperature_c')), 2),
    };
  });
}

function pickTargets(targets: CropTargetDto[]): SoilAnalyticsTargetsDto {
  const band = (
    metric: string,
    period: 'all' | 'day' | 'night',
  ): SoilTargetBandDto | null => {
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
  band: SoilTargetBandDto | null,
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
