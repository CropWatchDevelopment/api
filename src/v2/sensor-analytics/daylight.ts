/**
 * Whether the sun is up at a place and moment, from NOAA's general solar
 * position equations. The web app's `agronomy/solar.ts` uses the same ones, so
 * the day and night here match those on the sensor's page.
 */

const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;

/** Daylight used when the location has no latitude/longitude (local hours). */
export const FALLBACK_LIGHT_START_HOUR = 6;
export const FALLBACK_LIGHT_END_HOUR = 16;

export interface Coordinates {
  lat: number;
  long: number;
}

/** Valid coordinates, or null (missing or impossible ones). */
export function toCoordinates(lat: unknown, long: unknown): Coordinates | null {
  if (typeof lat !== 'number' || typeof long !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(long)) return null;
  if (Math.abs(lat) > 90 || Math.abs(long) > 180) return null;
  return { lat, long };
}

/** The sun's elevation above the horizon in degrees (negative below it). */
export function solarElevation(date: Date, { lat, long }: Coordinates): number {
  const year = date.getUTCFullYear();
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const dayOfYear =
    Math.floor((date.getTime() - Date.UTC(year, 0, 1)) / DAY_MS) + 1;
  const utcHours =
    date.getUTCHours() +
    date.getUTCMinutes() / 60 +
    date.getUTCSeconds() / 3600;

  // Fractional year (radians), then the equation of time (minutes) and the
  // sun's declination (radians).
  const g =
    ((2 * Math.PI) / (isLeapYear ? 366 : 365)) *
    (dayOfYear - 1 + (utcHours - 12) / 24);
  const equationOfTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const declination =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);

  const trueSolarMinutes = utcHours * 60 + equationOfTime + 4 * long;
  const hourAngle = (trueSolarMinutes / 4 - 180) * RAD;
  const latitude = lat * RAD;
  const cosZenith =
    Math.sin(latitude) * Math.sin(declination) +
    Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle);
  return 90 - Math.acos(Math.max(-1, Math.min(1, cosZenith))) / RAD;
}

/** Whether the local hour starting at `start` counts as day. */
export function isDayHour(
  start: number,
  localHour: number,
  coordinates: Coordinates | null,
): boolean {
  if (!coordinates) {
    return (
      localHour >= FALLBACK_LIGHT_START_HOUR &&
      localHour < FALLBACK_LIGHT_END_HOUR
    );
  }
  return solarElevation(new Date(start + 1_800_000), coordinates) > 0;
}
