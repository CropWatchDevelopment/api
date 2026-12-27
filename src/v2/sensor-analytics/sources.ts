/** What a sensor can measure, in the units of the API. */
export const FIELDS = [
  'airTemperature',
  'airHumidity',
  'co2',
  'ppfd',
  'illuminance',
  'uvIndex',
  'pressure',
  'rain',
  'windSpeed',
  'soilTemperature',
  'soilMoisture',
  'soilEc',
  'soilPh',
  'waterLevel',
  'people',
  'bicycles',
  'motorcycles',
  'cars',
  'trucks',
  'buses',
  'trains',
] as const;
export type Field = (typeof FIELDS)[number];

/** Where the readings of a kind of sensor are, and what each column measures. */
export interface Source {
  /** The column with the moment of the reading. */
  time: string;
  /** Orders readings of the same moment, so pages never overlap. */
  thenBy?: string;
  /** Rows are counts to add up per hour, not measurements to average. */
  counts?: boolean;
  columns: Partial<Record<Field, string>>;
}

/** By `cw_device_type.data_table_v2`. Relays are switches: nothing to average. */
export const SOURCES: Partial<Record<string, Source>> = {
  cw_air_data: {
    time: 'created_at',
    columns: {
      airTemperature: 'temperature_c',
      airHumidity: 'humidity',
      co2: 'co2',
      illuminance: 'lux',
      uvIndex: 'uv_index',
      pressure: 'pressure',
      rain: 'rainfall',
      windSpeed: 'wind_speed',
    },
  },
  cw_soil_data: {
    time: 'created_at',
    columns: {
      soilTemperature: 'temperature_c',
      soilMoisture: 'moisture',
      soilEc: 'ec',
      soilPh: 'ph',
      airTemperature: 'air_temperature_c',
      airHumidity: 'air_humidity',
      ppfd: 'ppfd',
      co2: 'co2',
    },
  },
  cw_water_data: {
    time: 'created_at',
    // The column says cm, the values are millimetres.
    columns: { waterLevel: 'deapth_cm' },
  },
  cw_traffic2: {
    time: 'traffic_hour',
    thenBy: 'line_number',
    counts: true,
    columns: {
      people: 'people_count',
      bicycles: 'bicycle_count',
      motorcycles: 'motorcycle_count',
      cars: 'car_count',
      trucks: 'truck_count',
      buses: 'bus_count',
      trains: 'train_count',
    },
  },
};
