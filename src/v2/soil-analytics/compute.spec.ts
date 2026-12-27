import type { CropTargetDto } from '../../v1/crops/dto/crop-type.dto';
import {
  computeSoilAnalytics,
  datesBetween,
  type SoilAnalyticsInput,
  type SoilReading,
} from './compute';

const TOKYO = 9 * 3_600_000;

function reading(
  date: string,
  hour: number,
  values: Partial<SoilReading> = {},
): SoilReading {
  return {
    created_at: `${date}T${String(hour).padStart(2, '0')}:20:00+09:00`,
    temperature_c: null,
    moisture: null,
    ec: null,
    ph: null,
    air_temperature_c: null,
    air_humidity: null,
    ppfd: null,
    co2: null,
    ...values,
  };
}

/** One reading an hour, except for the hours in `missing`. */
function day(
  date: string,
  values: (hour: number) => Partial<SoilReading>,
  missing: number[] = [],
): SoilReading[] {
  return Array.from({ length: 24 }, (_, hour) => hour)
    .filter((hour) => !missing.includes(hour))
    .map((hour) => reading(date, hour, values(hour)));
}

function target(
  metric: string,
  period: CropTargetDto['period'],
  optimal_min: number | null,
  optimal_max: number | null,
): CropTargetDto {
  return {
    metric,
    period,
    unit: '',
    min_value: null,
    optimal_min,
    optimal_max,
    max_value: null,
    notes: null,
    sources: [],
  };
}

function compute(input: Partial<SoilAnalyticsInput>) {
  return computeSoilAnalytics({
    readings: [],
    from: '2026-11-21',
    to: '2026-11-21',
    offsetMs: () => TOKYO,
    // Without a location the day is 06:00 to 16:00.
    coordinates: null,
    targets: [],
    ...input,
  });
}

describe('datesBetween', () => {
  it('includes both ends and crosses a month', () => {
    expect(datesBetween('2026-11-29', '2026-12-01')).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
    ]);
  });
});

describe('computeSoilAnalytics', () => {
  it('splits the air temperature into day and night', () => {
    const { daily, summary } = compute({
      readings: day('2026-11-21', (hour) => ({
        air_temperature_c: hour >= 6 && hour < 16 ? 22 : 12,
      })),
    });
    expect(daily[0]).toMatchObject({
      complete: true,
      dayTemperature: 22,
      nightTemperature: 12,
    });
    expect(summary).toMatchObject({
      dayTemperature: 22,
      nightTemperature: 12,
      dayNightDifference: 10,
    });
  });

  it('uses the sun at the location when it is known', () => {
    // Late June in southern Japan: the sun is up from 05:00 to 19:00.
    const values = (hour: number) => ({ air_temperature_c: hour });
    const base = {
      from: '2026-06-21',
      to: '2026-06-21',
      readings: day('2026-06-21', values),
    };
    const located = compute({ ...base, coordinates: { lat: 32, long: 131 } });
    const fallback = compute(base);
    expect(fallback.daily[0].dayTemperature).toBe(10.5);
    expect(located.daily[0].dayTemperature).toBe(11.5);
  });

  it('weighs hours, not readings', () => {
    const extra = Array.from({ length: 30 }, () =>
      reading('2026-11-21', 3, { temperature_c: 30 }),
    );
    const { daily } = compute({
      readings: [
        ...day('2026-11-21', () => ({ temperature_c: 18 }), [3]),
        ...extra,
      ],
    });
    expect(daily[0].soilTemperature).toBe(18.5);
  });

  it('adds up the light of the day and counts humid hours', () => {
    const { daily, summary } = compute({
      readings: day('2026-11-21', (hour) => ({
        ppfd: hour >= 6 && hour < 16 ? 500 : 0,
        air_humidity: hour < 5 ? 90 : 89.9,
      })),
    });
    expect(daily[0].light).toBe(18);
    expect(daily[0].humidHours).toBe(5);
    expect(summary.light).toBe(18);
    expect(summary.humidHours).toBe(5);
  });

  it('gives no light for a day with midday hours missing', () => {
    const { daily } = compute({
      readings: day(
        '2026-11-21',
        () => ({ ppfd: 500, temperature_c: 18 }),
        [11, 12],
      ),
    });
    expect(daily[0]).toMatchObject({
      complete: true,
      light: null,
      soilTemperature: 18,
    });
  });

  it('leaves a day with too little data out of everything', () => {
    const { daily, summary, gapDays, coverage } = compute({
      to: '2026-11-22',
      readings: [
        ...day('2026-11-21', () => ({ temperature_c: 18 })),
        ...day('2026-11-22', () => ({ temperature_c: 30 }), [0, 1, 2, 3, 4]),
      ],
    });
    expect(daily[1]).toMatchObject({ complete: false, soilTemperature: null });
    expect(gapDays).toBe(1);
    expect(coverage).toBeCloseTo(43 / 48, 4);
    expect(summary.soilTemperature).toBe(18);
  });

  it('ignores moisture and EC while the probe reads 0', () => {
    const { daily, summary } = compute({
      to: '2026-11-22',
      readings: [
        ...day('2026-11-21', () => ({ moisture: '40', ec: 0.2 })),
        ...day('2026-11-22', () => ({ moisture: 0, ec: 0, temperature_c: 9 })),
      ],
    });
    expect(daily[1]).toMatchObject({
      complete: true,
      soilMoisture: null,
      soilEc: null,
      soilTemperature: 9,
    });
    expect(summary.soilMoisture).toBe(40);
    expect(summary.soilEc).toBe(0.2);
  });

  it('measures how much the moisture moves', () => {
    const { summary } = compute({
      readings: day('2026-11-21', (hour) => ({ moisture: hour % 2 ? 40 : 50 })),
    });
    expect(summary.soilMoisture).toBe(45);
    expect(summary.moistureSwing).toBe(5);
  });

  it('gives the share of hours inside the crop target', () => {
    const result = compute({
      readings: day('2026-11-21', (hour) => ({
        temperature_c: hour < 6 ? 14 : 18,
        air_temperature_c: hour < 11 ? 20 : 25,
        moisture: 30,
      })),
      targets: [
        target('soil_temperature', 'all', 15, 20),
        target('air_temperature', 'day', 25, null),
        target('air_temperature', 'night', 12, 16),
        target('soil_moisture', 'all', null, null),
      ],
    });
    expect(result.targets).toEqual({
      dayTemperature: { min: 25, max: null },
      nightTemperature: { min: 12, max: 16 },
      light: null,
      soilTemperature: { min: 15, max: 20 },
      soilMoisture: null,
      soilPh: null,
    });
    expect(result.summary.soilTemperatureInTarget).toBe(0.75);
    expect(result.summary.dayTemperatureInTarget).toBe(0.5);
    expect(result.summary.soilMoistureInTarget).toBeNull();
  });

  it('averages each clock hour over the complete days', () => {
    const { hourly } = compute({
      to: '2026-11-22',
      readings: [
        ...day('2026-11-21', (hour) => ({ air_temperature_c: hour })),
        ...day('2026-11-22', (hour) => ({ air_temperature_c: hour + 2 })),
      ],
    });
    expect(hourly).toHaveLength(24);
    expect(hourly[14]).toEqual({
      hour: 14,
      airTemperature: 15,
      soilTemperature: null,
    });
  });

  it('follows a change of the clocks', () => {
    // New York, 1 November 2026: 02:00 daylight time becomes 01:00 again.
    const change = Date.parse('2026-11-01T06:00:00Z');
    const start = Date.parse('2026-11-01T04:00:00Z');
    const { daily, coverage } = compute({
      from: '2026-11-01',
      to: '2026-11-01',
      offsetMs: (at) => (at.getTime() < change ? -4 : -5) * 3_600_000,
      readings: Array.from({ length: 25 }, (_, i) => ({
        ...reading('2026-11-01', 0, { temperature_c: 10 }),
        created_at: new Date(start + i * 3_600_000).toISOString(),
      })),
    });
    expect(daily[0]).toMatchObject({ complete: true, soilTemperature: 10 });
    expect(coverage).toBe(1);
  });

  it('has nothing but gaps without readings', () => {
    const result = compute({
      readings: [
        { ...reading('2026-11-21', 1), created_at: 'not a date' },
        reading('2026-11-21', 2),
        reading('2026-11-21', 3, { ph: 'x', ec: '' }),
      ],
    });
    expect(result.coverage).toBe(0);
    expect(result.gapDays).toBe(1);
    expect(Object.values(result.summary).every((v) => v === null)).toBe(true);
  });
});
