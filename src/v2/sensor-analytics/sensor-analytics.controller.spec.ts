import {
  type ExecutionContext,
  type INestApplication,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { JwtAuthGuard } from '../../v1/auth/guards/jwt.auth.guard';
import { SensorAnalyticsController } from './sensor-analytics.controller';
import { SensorAnalyticsService } from './sensor-analytics.service';

const USER = { sub: 'user-1' };
const PATH = '/v2/devices/0011223344556677/analytics';
const QUERY = { from: '2026-11-21', to: '2026-12-04', timezone: 'Asia/Tokyo' };

describe('GET /v2/devices/:dev_eui/analytics', () => {
  let app: INestApplication<App>;
  const service = { getAnalytics: jest.fn() };
  const guard = {
    canActivate: jest.fn((context: ExecutionContext) => {
      context.switchToHttp().getRequest<{ user: unknown }>().user = USER;
      return true;
    }),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [SensorAnalyticsController],
      providers: [{ provide: SensorAnalyticsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(guard)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => service.getAnalytics.mockReset().mockResolvedValue({}));

  it('passes the sensor, the caller and the period on', async () => {
    const response = await request(app.getHttpServer()).get(PATH).query(QUERY);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, max-age=300');
    expect(guard.canActivate).toHaveBeenCalled();
    expect(service.getAnalytics).toHaveBeenCalledWith(
      USER,
      '0011223344556677',
      QUERY,
    );
  });

  it.each([
    ['no dates', { timezone: 'Asia/Tokyo' }],
    ['a date with a time', { ...QUERY, from: '2026-11-21T00:00:00Z' }],
    ['no time zone', { from: QUERY.from, to: QUERY.to }],
    ['an unknown parameter', { ...QUERY, extra: '1' }],
  ])('refuses %s', async (_name, query) => {
    const response = await request(app.getHttpServer()).get(PATH).query(query);
    expect(response.status).toBe(400);
    expect(service.getAnalytics).not.toHaveBeenCalled();
  });
});
