import { ApiProperty } from '@nestjs/swagger';

/** A number that is null when the sensor does not measure it. */
const Figure = (example: number, description: string) =>
  ApiProperty({ type: Number, nullable: true, example, description });

/** A crop's optimal range; either end may be open. */
export class TargetBandDto {
  @Figure(25, 'Lowest optimal value.')
  min: number | null;

  @Figure(30, 'Highest optimal value.')
  max: number | null;
}

/** The crop's optimal ranges, null where it has none (or no crop is set). */
export class SensorAnalyticsTargetsDto {
  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Daytime air temperature (°C).',
  })
  dayTemperature: TargetBandDto | null;

  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Night air temperature (°C).',
  })
  nightTemperature: TargetBandDto | null;

  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Light per day (mol/m²).',
  })
  light: TargetBandDto | null;

  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Soil temperature (°C).',
  })
  soilTemperature: TargetBandDto | null;

  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Soil moisture (%).',
  })
  soilMoisture: TargetBandDto | null;

  @ApiProperty({
    type: TargetBandDto,
    nullable: true,
    description: 'Soil pH.',
  })
  soilPh: TargetBandDto | null;
}

/** One figure per measurement for the whole period; null when not measured. */
export class SensorAnalyticsSummaryDto {
  @Figure(16.2, 'Average air temperature (°C).')
  temperature: number | null;

  @Figure(27.9, 'Highest air temperature (°C).')
  temperatureMax: number | null;

  @Figure(8.1, 'Lowest air temperature (°C).')
  temperatureMin: number | null;

  @Figure(21.4, 'Average air temperature while the sun is up (°C).')
  dayTemperature: number | null;

  @Figure(12.6, 'Average air temperature while the sun is down (°C).')
  nightTemperature: number | null;

  @Figure(8.8, 'Day minus night air temperature (°C).')
  dayNightDifference: number | null;

  @Figure(88, 'Average relative humidity (%).')
  humidity: number | null;

  @Figure(11.9, 'Hours per day with a relative humidity of 90 % or more.')
  humidHours: number | null;

  @Figure(669, 'Average CO₂ while the sun is up (ppm).')
  co2: number | null;

  @Figure(812, 'Average CO₂ while the sun is down (ppm).')
  co2Night: number | null;

  @Figure(1430, 'Highest CO₂ (ppm).')
  co2Max: number | null;

  @Figure(10.8, 'Light per day (mol/m²).')
  light: number | null;

  @Figure(18200, 'Average light while the sun is up (lux).')
  illuminance: number | null;

  @Figure(3.7, 'Highest UV index of the day, averaged over the days.')
  uvMax: number | null;

  @Figure(3.5, 'Hours with rain per day.')
  rainHours: number | null;

  @Figure(1.8, 'Average wind speed (m/s).')
  windSpeed: number | null;

  @Figure(6.3, 'Highest wind speed (m/s).')
  windMax: number | null;

  @Figure(1013.4, 'Average air pressure (hPa).')
  pressure: number | null;

  @Figure(0.27, 'Share of the daylight hours inside the crop target (0 to 1).')
  dayTemperatureInTarget: number | null;

  @Figure(17.9, 'Average soil temperature (°C).')
  soilTemperature: number | null;

  @Figure(0.95, 'Share of the hours inside the crop target (0 to 1).')
  soilTemperatureInTarget: number | null;

  @Figure(58.5, 'Average soil moisture (%).')
  soilMoisture: number | null;

  @Figure(0.4, 'Share of the hours inside the crop target (0 to 1).')
  soilMoistureInTarget: number | null;

  @Figure(
    0.5,
    'How much the soil moisture moves: the standard deviation of its hourly averages (points).',
  )
  moistureSwing: number | null;

  @Figure(0.04, 'Average soil EC (mS/cm).')
  soilEc: number | null;

  @Figure(6.4, 'Average soil pH.')
  soilPh: number | null;

  @Figure(388, 'Average water level (mm).')
  waterLevel: number | null;

  @Figure(400, 'Highest water level (mm).')
  waterLevelMax: number | null;

  @Figure(378, 'Lowest water level (mm).')
  waterLevelMin: number | null;

  @Figure(42, 'People counted per day.')
  people: number | null;

  @Figure(42, 'Bicycles counted per day.')
  bicycles: number | null;

  @Figure(42, 'Motorcycles counted per day.')
  motorcycles: number | null;

  @Figure(42, 'Cars counted per day.')
  cars: number | null;

  @Figure(42, 'Trucks counted per day.')
  trucks: number | null;

  @Figure(42, 'Buses counted per day.')
  buses: number | null;

  @Figure(42, 'Trains counted per day.')
  trains: number | null;
}

export class SensorAnalyticsDayDto {
  @ApiProperty({ example: '2026-11-21', description: 'Local date.' })
  date: string;

  @ApiProperty({
    example: true,
    description:
      'False for a day with less than 20 hours of data. Such a day has no values and does not count in the summary.',
  })
  complete: boolean;

  @Figure(16.4, 'Average air temperature (°C).')
  temperature: number | null;

  @Figure(22.1, 'Average air temperature while the sun is up (°C).')
  dayTemperature: number | null;

  @Figure(12.4, 'Average air temperature while the sun is down (°C).')
  nightTemperature: number | null;

  @Figure(84, 'Average relative humidity (%).')
  humidity: number | null;

  @Figure(9, 'Hours with a relative humidity of 90 % or more.')
  humidHours: number | null;

  @Figure(655, 'Average CO₂ while the sun is up (ppm).')
  co2: number | null;

  @Figure(790, 'Average CO₂ while the sun is down (ppm).')
  co2Night: number | null;

  @Figure(12.1, 'Light over the day (mol/m²).')
  light: number | null;

  @Figure(18200, 'Average light while the sun is up (lux).')
  illuminance: number | null;

  @Figure(4.1, 'Highest UV index.')
  uvMax: number | null;

  @Figure(4, 'Hours with rain.')
  rainHours: number | null;

  @Figure(1.8, 'Average wind speed (m/s).')
  windSpeed: number | null;

  @Figure(1013.4, 'Average air pressure (hPa).')
  pressure: number | null;

  @Figure(18.3, 'Average soil temperature (°C).')
  soilTemperature: number | null;

  @Figure(58.3, 'Average soil moisture (%).')
  soilMoisture: number | null;

  @Figure(0.04, 'Average soil EC (mS/cm).')
  soilEc: number | null;

  @Figure(6.4, 'Average soil pH.')
  soilPh: number | null;

  @Figure(388, 'Average water level (mm).')
  waterLevel: number | null;

  @Figure(42, 'People counted.')
  people: number | null;

  @Figure(42, 'Bicycles counted.')
  bicycles: number | null;

  @Figure(42, 'Motorcycles counted.')
  motorcycles: number | null;

  @Figure(42, 'Cars counted.')
  cars: number | null;

  @Figure(42, 'Trucks counted.')
  trucks: number | null;

  @Figure(42, 'Buses counted.')
  buses: number | null;

  @Figure(42, 'Trains counted.')
  trains: number | null;
}

/** The average of one clock hour over the period's complete days. */
export class SensorAnalyticsHourDto {
  @ApiProperty({ example: 14, description: 'Local hour, 0 to 23.' })
  hour: number;

  @Figure(24.9, 'Air temperature (°C).')
  airTemperature: number | null;

  @Figure(18.2, 'Soil temperature (°C).')
  soilTemperature: number | null;

  @Figure(640, 'CO₂ (ppm).')
  co2: number | null;

  @Figure(388, 'Water level (mm).')
  waterLevel: number | null;

  @Figure(12.5, 'People counted in the hour.')
  people: number | null;

  @Figure(33.4, 'Cars counted in the hour.')
  cars: number | null;
}

/** The crop the sensor is set to. */
export class SensorAnalyticsCropDto {
  @ApiProperty({ example: 2 })
  id: number;

  @ApiProperty({ example: 'Cherry tomato' })
  nameEn: string;

  @ApiProperty({ example: 'ミニトマト' })
  nameJa: string;
}

export class SensorAnalyticsDto {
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

  @ApiProperty({ type: SensorAnalyticsCropDto, nullable: true })
  crop: SensorAnalyticsCropDto | null;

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

  @ApiProperty({ type: SensorAnalyticsTargetsDto })
  targets: SensorAnalyticsTargetsDto;

  @ApiProperty({ type: SensorAnalyticsSummaryDto })
  summary: SensorAnalyticsSummaryDto;

  @ApiProperty({ type: SensorAnalyticsDayDto, isArray: true })
  daily: SensorAnalyticsDayDto[];

  @ApiProperty({ type: SensorAnalyticsHourDto, isArray: true })
  hourly: SensorAnalyticsHourDto[];
}
