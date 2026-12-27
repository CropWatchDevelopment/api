import { ApiProperty } from '@nestjs/swagger';

/** A crop's optimal range; either end may be open. */
export class SoilTargetBandDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 25,
    description: 'Lowest optimal value.',
  })
  min: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 30,
    description: 'Highest optimal value.',
  })
  max: number | null;
}

/** The crop's optimal ranges, null where it has none (or no crop is set). */
export class SoilAnalyticsTargetsDto {
  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Daytime air temperature (°C).',
  })
  dayTemperature: SoilTargetBandDto | null;

  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Night air temperature (°C).',
  })
  nightTemperature: SoilTargetBandDto | null;

  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Light per day (mol/m²).',
  })
  light: SoilTargetBandDto | null;

  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Soil temperature (°C).',
  })
  soilTemperature: SoilTargetBandDto | null;

  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Soil moisture (%).',
  })
  soilMoisture: SoilTargetBandDto | null;

  @ApiProperty({
    type: SoilTargetBandDto,
    nullable: true,
    description: 'Soil pH.',
  })
  soilPh: SoilTargetBandDto | null;
}

/** One figure per measurement for the whole period; null when not measured. */
export class SoilAnalyticsSummaryDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 21.4,
    description: 'Average air temperature while the sun is up (°C).',
  })
  dayTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 12.6,
    description: 'Average air temperature while the sun is down (°C).',
  })
  nightTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 8.8,
    description: 'Day minus night air temperature (°C).',
  })
  dayNightDifference: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 88,
    description: 'Average relative humidity (%).',
  })
  humidity: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 11.9,
    description: 'Hours per day with a relative humidity of 90 % or more.',
  })
  humidHours: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 669,
    description: 'Average CO₂ while the sun is up (ppm).',
  })
  co2: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 10.8,
    description: 'Light per day (mol/m²).',
  })
  light: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.27,
    description: 'Share of the daylight hours inside the crop target (0 to 1).',
  })
  dayTemperatureInTarget: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 17.9,
    description: 'Average soil temperature (°C).',
  })
  soilTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.95,
    description: 'Share of the hours inside the crop target (0 to 1).',
  })
  soilTemperatureInTarget: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 58.5,
    description: 'Average soil moisture (%).',
  })
  soilMoisture: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.4,
    description: 'Share of the hours inside the crop target (0 to 1).',
  })
  soilMoistureInTarget: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.5,
    description:
      'How much the soil moisture moves: the standard deviation of its hourly averages (points).',
  })
  moistureSwing: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.04,
    description: 'Average soil EC (mS/cm).',
  })
  soilEc: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 6.4,
    description: 'Average soil pH.',
  })
  soilPh: number | null;
}

export class SoilAnalyticsDayDto {
  @ApiProperty({ example: '2026-11-21', description: 'Local date.' })
  date: string;

  @ApiProperty({
    example: true,
    description:
      'False for a day with less than 20 hours of data. Such a day has no values and does not count in the summary.',
  })
  complete: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 22.1,
    description: 'Average air temperature while the sun is up (°C).',
  })
  dayTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 12.4,
    description: 'Average air temperature while the sun is down (°C).',
  })
  nightTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 9,
    description: 'Hours with a relative humidity of 90 % or more.',
  })
  humidHours: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 12.1,
    description: 'Light over the day (mol/m²).',
  })
  light: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 18.3,
    description: 'Average soil temperature (°C).',
  })
  soilTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 58.3,
    description: 'Average soil moisture (%).',
  })
  soilMoisture: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 0.04,
    description: 'Average soil EC (mS/cm).',
  })
  soilEc: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 6.4,
    description: 'Average soil pH.',
  })
  soilPh: number | null;
}

/** The average of one clock hour over the period's complete days. */
export class SoilAnalyticsHourDto {
  @ApiProperty({ example: 14, description: 'Local hour, 0 to 23.' })
  hour: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 24.9,
    description: 'Air temperature (°C).',
  })
  airTemperature: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 18.2,
    description: 'Soil temperature (°C).',
  })
  soilTemperature: number | null;
}

/** The crop the sensor is set to. */
export class SoilAnalyticsCropDto {
  @ApiProperty({ example: 2 })
  id: number;

  @ApiProperty({ example: 'Cherry tomato' })
  nameEn: string;

  @ApiProperty({ example: 'ミニトマト' })
  nameJa: string;
}

export class SoilAnalyticsDto {
  @ApiProperty({ example: '0011223344556677' })
  devEui: string;

  @ApiProperty({ example: 'Soil sensor 1' })
  name: string;

  @ApiProperty({ type: String, nullable: true, example: 'House 1' })
  locationName: string | null;

  @ApiProperty({ example: '2026-11-21', description: 'First local date.' })
  from: string;

  @ApiProperty({ example: '2026-12-04', description: 'Last local date.' })
  to: string;

  @ApiProperty({ example: 'Asia/Tokyo' })
  timezone: string;

  @ApiProperty({ type: SoilAnalyticsCropDto, nullable: true })
  crop: SoilAnalyticsCropDto | null;

  @ApiProperty({
    example: 0.99,
    description: 'Share of the hours that have data (0 to 1).',
  })
  coverage: number;

  @ApiProperty({
    example: 0,
    description: 'Days with less than 20 hours of data.',
  })
  gapDays: number;

  @ApiProperty({ type: SoilAnalyticsTargetsDto })
  targets: SoilAnalyticsTargetsDto;

  @ApiProperty({ type: SoilAnalyticsSummaryDto })
  summary: SoilAnalyticsSummaryDto;

  @ApiProperty({ type: SoilAnalyticsDayDto, isArray: true })
  daily: SoilAnalyticsDayDto[];

  @ApiProperty({ type: SoilAnalyticsHourDto, isArray: true })
  hourly: SoilAnalyticsHourDto[];
}
