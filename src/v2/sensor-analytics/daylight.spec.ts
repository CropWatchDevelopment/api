import { isDayHour, solarElevation, toCoordinates } from './daylight';

describe('toCoordinates', () => {
  it('accepts a real place only', () => {
    expect(toCoordinates(32, 131)).toEqual({ lat: 32, long: 131 });
    expect(toCoordinates(null, 131)).toBeNull();
    expect(toCoordinates(Number.NaN, 131)).toBeNull();
    expect(toCoordinates(91, 131)).toBeNull();
    expect(toCoordinates(32, 181)).toBeNull();
  });
});

describe('solarElevation', () => {
  it('has the sun nearly overhead at the equator on an equinox noon', () => {
    const noon = new Date('2026-03-20T12:07:00Z');
    expect(solarElevation(noon, { lat: 0, long: 0 })).toBeGreaterThan(89);
  });

  it('is below the horizon at midnight', () => {
    const midnight = new Date('2024-06-20T15:00:00Z');
    expect(solarElevation(midnight, { lat: 32, long: 131 })).toBeLessThan(0);
  });
});

describe('isDayHour', () => {
  it('is 06:00 to 16:00 without a location', () => {
    expect(isDayHour(0, 5, null)).toBe(false);
    expect(isDayHour(0, 6, null)).toBe(true);
    expect(isDayHour(0, 15, null)).toBe(true);
    expect(isDayHour(0, 16, null)).toBe(false);
  });
});
