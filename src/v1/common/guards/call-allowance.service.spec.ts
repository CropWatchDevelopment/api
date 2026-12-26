import { randomUUID } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import {
  Controller,
  Get,
  Logger,
  Post,
  type INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { SupabaseClient } from '@supabase/supabase-js';
import request from 'supertest';
import { withCallAllowance } from './call-allowance.service';
import { UserThrottlerGuard } from './user-throttler.guard';

const SECRET = 'test-secret';
const SUPABASE_URL = 'https://proj.supabase.co';
const USER = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const LIMITS = [
  { name: 'default', ttl: 10_000, limit: 120, blockDuration: 30_000 },
];

const signIn = (sub: string = USER, claims: object = {}) =>
  new JwtService().sign(
    { sub, session_id: randomUUID(), ...claims },
    {
      secret: SECRET,
      algorithm: 'HS256',
      issuer: `${SUPABASE_URL}/auth/v1`,
      audience: 'authenticated',
      expiresIn: '1h',
    },
  );

type Answer = { data: unknown; error: { message: string } | null };

/** Stands in for the database: one count, and take_api_calls() to take from it. */
class FakeDb {
  left = 3_000;
  asked: ({ fn: string; p_calls: number } & Record<string, unknown>)[] = [];
  /** How long one count takes. */
  delayMs = 0;
  /** How often the API must get back to the network to have the answer. */
  networkTurns = 0;
  /** Set by a test in which the database fails. */
  failure?: (signal: AbortSignal) => Answer | Promise<Answer>;

  rpc(fn: string, args: { p_calls: number }) {
    this.asked.push({ fn, ...args });
    return {
      abortSignal: (signal: AbortSignal) => ({
        single: async (): Promise<Answer> => {
          if (this.failure) return this.failure(signal);
          if (this.delayMs) await sleep(this.delayMs);
          for (let i = 0; i < this.networkTurns; i++) await sleep(1);
          if (signal.aborted) {
            return { data: null, error: { message: 'AbortError' } };
          }
          const taken = Math.min(args.p_calls, this.left);
          this.left -= taken;
          return {
            data: { taken, remaining: this.left, refill_in_seconds: 540 },
            error: null,
          };
        },
      }),
    };
  }
}

@Controller()
class ThreeEndpoints {
  @Get('devices')
  devices() {
    return [];
  }

  @Get('rules')
  rules() {
    return [];
  }

  @Post('mcp')
  mcp() {
    return [];
  }
}

describe('withCallAllowance', () => {
  it.each([undefined, '', 'off', 'ON', 'true'])(
    'changes nothing when the setting is %p',
    (mode) => {
      const db = new FakeDb() as unknown as SupabaseClient;
      expect(withCallAllowance(LIMITS, mode, db)).toBe(LIMITS);
    },
  );
});

describe('call allowance over HTTP', () => {
  let app: INestApplication;
  let db: FakeDb;
  let skipped: number;

  const start = async (mode: 'on' | 'count') => {
    db = new FakeDb();
    const module = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot(
          withCallAllowance(LIMITS, mode, db as unknown as SupabaseClient),
        ),
      ],
      controllers: [ThreeEndpoints],
      providers: [
        {
          provide: ConfigService,
          useValue: new ConfigService({
            PRIVATE_SUPABASE_JWT_SECRET: SECRET,
            PRIVATE_SUPABASE_URL: SUPABASE_URL,
          }),
        },
        { provide: APP_GUARD, useClass: UserThrottlerGuard },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    // Listening, so that parallel requests share one server.
    await app.listen(0, '127.0.0.1');
  };
  const server = () =>
    request(app.getHttpServer() as Parameters<typeof request>[0]);
  const call = (path = '/devices', token: string | null = signIn()) =>
    token
      ? server().get(path).set('Authorization', `Bearer ${token}`)
      : server().get(path);
  const send = (body: object) =>
    server().post('/mcp').set('Authorization', `Bearer ${signIn()}`).send(body);
  const wait = (seconds: number) => {
    skipped += seconds * 1000;
  };

  beforeEach(() => {
    const realNow = Date.now.bind(Date);
    skipped = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skipped);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it('takes one call per request, from one count for all endpoints', async () => {
    await start('on');
    const first = await call('/devices');
    await call('/rules');

    expect(first.status).toBe(200);
    expect(first.headers['x-ratelimit-remaining-allowance']).toBe('2999');
    const take = {
      fn: 'take_api_calls',
      p_user_id: USER,
      p_staff: false,
      p_calls: 1,
      p_refused: 0,
      p_max: 3_000,
      p_refill: 50,
      p_shared_max: 3_000,
      p_shared_refill: 50,
      p_every_seconds: 900,
    };
    expect(db.asked).toEqual([take, take]);
  });

  it('tells the database who is CropWatch staff', async () => {
    await start('on');
    await call('/devices', signIn(USER, { app_metadata: { role: 'staff' } }));
    await call('/devices', signIn(USER, { user_metadata: { role: 'staff' } }));
    expect(db.asked.map((take) => take.p_staff)).toEqual([true, false]);
  });

  it('refuses an account with no calls left, and says when more come', async () => {
    await start('on');
    db.left = 0;

    const refused = await call();
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      statusCode: 429,
      message:
        'Too many requests. No API calls left; 50 more are added in 9 min. Accounts with access to the same sensors share their calls.',
    });
    expect(refused.headers['retry-after-allowance']).toBe('540');
  });

  it('refuses from memory until more calls come, then reports how many', async () => {
    await start('on');
    db.left = 0;
    await call('/devices');
    await call('/rules');
    wait(530);
    expect((await call()).status).toBe(429);
    expect(db.asked).toHaveLength(1);

    wait(11);
    db.left = 50;
    expect((await call()).status).toBe(200);
    expect(db.asked).toHaveLength(2);
    expect(db.asked[1]).toMatchObject({ p_calls: 1, p_refused: 2 });
  });

  it('does not refuse one account for another', async () => {
    await start('on');
    db.left = 0;
    expect((await call()).status).toBe(429);

    db.left = 10;
    expect((await call('/devices', signIn(randomUUID()))).status).toBe(200);
  });

  it('only counts in count mode', async () => {
    await start('count');
    db.left = 0;
    for (let i = 0; i < 4; i++) expect((await call()).status).toBe(200);
    expect(db.asked).toHaveLength(1);

    wait(541);
    expect((await call()).status).toBe(200);
    expect(db.asked[1]).toMatchObject({ p_refused: 3 });
  });

  it('counts every call in a request that carries a list of them', async () => {
    await start('on');
    const calls = Array.from({ length: 100 }, (_, id) => ({ id }));
    expect((await send(calls)).status).toBe(201);
    expect((await send({ id: 1 })).status).toBe(201);
    expect((await send([])).status).toBe(201);
    expect(db.asked.map((take) => take.p_calls)).toEqual([100, 1, 1]);

    db.left = 60;
    expect((await send(calls)).status).toBe(429);
  });

  it('counts calls that arrive together in one go', async () => {
    await start('on');
    db.delayMs = 40;
    const token = signIn();
    const all = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        call(i % 2 ? '/devices' : '/rules', token),
      ),
    );
    expect(all.every(({ status }) => status === 200)).toBe(true);
    expect(db.left).toBe(2_800);
    // One count at a time, each for all the calls that came in meanwhile.
    expect(db.asked.length).toBeLessThan(20);
  });

  it('gives out exactly the calls that are left', async () => {
    await start('on');
    db.delayMs = 40;
    db.left = 4;
    const token = signIn();
    const all = await Promise.all(
      Array.from({ length: 30 }, () => call('/devices', token)),
    );
    expect(all.filter(({ status }) => status === 200)).toHaveLength(4);
    expect(all.filter(({ status }) => status === 429)).toHaveLength(26);
  });

  it.each<[string, FakeDb['failure']]>([
    ['fails', () => ({ data: null, error: { message: 'no such function' } })],
    ['breaks', () => Promise.reject(new Error('socket hang up'))],
    [
      'does not answer',
      (signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () =>
            resolve({ data: null, error: { message: 'AbortError' } }),
          ),
        ),
    ],
  ])(
    'lets calls through when the database %s, and counts them later',
    async (_name, failure) => {
      await start('on');
      db.failure = failure;
      const started = performance.now();
      expect((await call()).status).toBe(200);
      expect(performance.now() - started).toBeLessThan(2_000);

      // It leaves the database alone for a while instead of slowing every call.
      expect((await call()).status).toBe(200);
      expect(db.asked).toHaveLength(1);

      wait(31);
      db.failure = undefined;
      db.left = 3;
      expect((await call()).status).toBe(200);
      expect(db.asked[1]).toMatchObject({ p_calls: 3 });
      expect((await call()).status).toBe(429);
    },
  );

  it('does not take its own delay for a slow database', async () => {
    await start('on');
    db.left = 0;
    db.networkTurns = 6;
    // Busy for 250 ms every time before it gets to the network: 1.5 s in all.
    const busy = setInterval(() => {
      const until = performance.now() + 250;
      while (performance.now() < until);
    }, 1);
    try {
      expect((await call()).status).toBe(429);
    } finally {
      clearInterval(busy);
    }
  });

  it('does not make anyone pay for a long failure', async () => {
    await start('on');
    db.failure = () => ({ data: null, error: { message: 'down' } });
    for (let i = 0; i < 5; i++) {
      await call();
      wait(31);
    }
    db.failure = undefined;
    expect((await call()).status).toBe(200);
    expect(db.asked.at(-1)).toMatchObject({ p_calls: 2 });
  });

  it('does not count anyone who is not signed in', async () => {
    await start('on');
    db.left = 0;
    expect((await call('/devices', null)).status).toBe(200);
    expect((await call('/devices', 'made-up')).status).toBe(200);
    expect(db.asked).toHaveLength(0);
  });

  it('keeps the burst limits, and does not take a call they refuse', async () => {
    await start('on');
    const token = signIn();
    const all = await Promise.all(
      Array.from({ length: 125 }, () => call('/devices', token)),
    );
    const refused = all.filter(({ status }) => status === 429);
    expect(refused).toHaveLength(5);
    expect(refused[0].body).toMatchObject({
      message: 'ThrottlerException: Too Many Requests',
    });
    expect(db.left).toBe(2_880);
    expect((await call('/rules', token)).status).toBe(200);
  });
});
