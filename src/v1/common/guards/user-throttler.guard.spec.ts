import { randomUUID } from 'crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, type ThrottlerStorage } from '@nestjs/throttler';
import type { Request } from 'express';
import request from 'supertest';
import { AccountRemovalController } from '../../account-removal/account-removal.controller';
import { AccountRemovalService } from '../../account-removal/account-removal.service';
import { fakeRequestContext } from '../../audit/audit.testing';
import { runWithRequestContext } from '../../audit/request-context';
import { createRequestContextMiddleware } from '../../audit/request-context.middleware';
import { AuthController } from '../../auth/auth.controller';
import { AuthService } from '../../auth/auth.service';
import { SupabaseStrategy } from '../../auth/strategies/supabase.strategy';
import { InvitesController } from '../../organizations/invites.controller';
import { OrganizationsService } from '../../organizations/organizations.service';
import { UserThrottlerGuard } from './user-throttler.guard';

const SECRET = 'test-secret';
const ISSUER = 'https://proj.supabase.co/auth/v1';
const USER = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const CLIENT = '203.0.113.7';

const config = {
  get: (key: string) =>
    ({
      PRIVATE_SUPABASE_JWT_SECRET: SECRET,
      PRIVATE_SUPABASE_URL: 'https://proj.supabase.co',
    })[key],
} as unknown as ConfigService;

/** An access token as Supabase signs it, unless a test bends something. */
function accessToken(
  claims: Record<string, unknown> = {},
  options: JwtSignOptions = {},
): string {
  return new JwtService().sign(
    { sub: USER, session_id: randomUUID(), ...claims },
    {
      secret: SECRET,
      algorithm: 'HS256',
      issuer: ISSUER,
      audience: 'authenticated',
      expiresIn: '1h',
      ...options,
    },
  );
}

/** The same claims with no signature at all (`alg: none`). */
function unsignedToken(): string {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    sub: USER,
    iss: ISSUER,
    aud: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.`;
}

describe('UserThrottlerGuard.getTracker', () => {
  const guard = new UserThrottlerGuard(
    [],
    {} as ThrottlerStorage,
    new Reflector(),
    config,
  );
  const track = (authorization?: string, ip: string | undefined = CLIENT) =>
    (
      guard as unknown as { getTracker(req: Request): Promise<string> }
    ).getTracker({ headers: { authorization }, ip } as unknown as Request);

  it('counts every session of a signed-in user together', async () => {
    const phone = accessToken();
    const laptop = accessToken();
    expect(phone).not.toBe(laptop);
    await expect(track(`Bearer ${phone}`)).resolves.toBe(`user:${USER}`);
    await expect(track(`Bearer ${laptop}`)).resolves.toBe(`user:${USER}`);
  });

  it('counts different users apart, also behind one address', async () => {
    const other = randomUUID();
    await expect(track(`Bearer ${accessToken({ sub: other })}`)).resolves.toBe(
      `user:${other}`,
    );
  });

  it('marks CropWatch staff, by the role only the server can set', async () => {
    const staff = accessToken({ app_metadata: { role: 'staff' } });
    const claimed = accessToken({ user_metadata: { role: 'staff' } });
    await expect(track(`Bearer ${staff}`)).resolves.toBe(`staff:${USER}`);
    await expect(track(`Bearer ${claimed}`)).resolves.toBe(`user:${USER}`);
  });

  it.each([
    ['a made-up token', () => 'abc.def.ghi'],
    ['another signing key', () => accessToken({}, { secret: 'not-ours' })],
    ['no signature', () => unsignedToken()],
    ['an expired token', () => accessToken({}, { expiresIn: '-1s' })],
    ['another issuer', () => accessToken({}, { issuer: 'https://evil.test' })],
    ['another audience', () => accessToken({}, { audience: 'anon' })],
    ['a token without a user', () => accessToken({ sub: undefined })],
  ])('counts %s against the client address', async (_name, token) => {
    await expect(track(`Bearer ${token()}`)).resolves.toBe(`ip:${CLIENT}`);
  });

  it('reads the header the way passport-jwt does', async () => {
    const token = accessToken();
    // Any case and spacing; anything after the token is ignored.
    await expect(track(`  bearer   ${token}`)).resolves.toBe(`user:${USER}`);
    await expect(track(`Bearer ${token} x1`)).resolves.toBe(`user:${USER}`);
    await expect(track(`Basic ${token}`)).resolves.toBe(`ip:${CLIENT}`);
  });

  it('parses a long run of spaces in linear time', async () => {
    // CodeQL js/polynomial-redos: the old /^Bearer\s+(.+)$/i took ~7 s on
    // this; the bound leaves a wide margin either way.
    const authorization = `Bearer${' '.repeat(100_000)}a\nb`;
    const started = performance.now();
    await expect(track(authorization)).resolves.toBe(`ip:${CLIENT}`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('uses the client address when nobody is signed in', async () => {
    await expect(track()).resolves.toBe(`ip:${CLIENT}`);
  });

  it('prefers the browser address the web app forwarded', async () => {
    // The request context only holds a forwarded address when it came with the
    // key (request-context.spec.ts).
    const context = fakeRequestContext({ ip: '198.51.100.9' });
    await expect(
      runWithRequestContext(context, () => track(undefined, '10.0.0.1')),
    ).resolves.toBe('ip:198.51.100.9');
  });

  it('counts an IPv6 client by its /64, which it can rotate through', async () => {
    const one = await track(undefined, '2001:db8:1:2:aaaa::1');
    const two = await track(undefined, '2001:db8:1:2:bbbb::2');
    const neighbour = await track(undefined, '2001:db8:1:3::1');
    expect(two).toBe(one);
    expect(neighbour).not.toBe(one);
  });

  it('has a placeholder when there is no address either', async () => {
    const context = fakeRequestContext({ ip: null });
    await expect(
      runWithRequestContext(context, () =>
        (
          guard as unknown as { getTracker(req: Request): Promise<string> }
        ).getTracker({ headers: {} } as Request),
      ),
    ).resolves.toBe('ip:unknown');
  });
});

describe('rate limits over HTTP', () => {
  const FORWARD_KEY = 'forward-key';
  let app: INestApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        PassportModule,
        ThrottlerModule.forRoot([
          { name: 'default', ttl: 10_000, limit: 120, blockDuration: 30_000 },
        ]),
      ],
      controllers: [
        AuthController,
        InvitesController,
        AccountRemovalController,
      ],
      providers: [
        SupabaseStrategy,
        { provide: ConfigService, useValue: config },
        {
          provide: AuthService,
          useValue: { loginWithPassword: () => ({ message: 'ok' }) },
        },
        {
          provide: OrganizationsService,
          useValue: { previewInvite: () => ({}), acceptInvite: () => ({}) },
        },
        {
          provide: AccountRemovalService,
          useValue: {
            createChallenge: () => ({}),
            verifyChallenge: () => undefined,
            sendRemovalRequest: () => undefined,
          },
        },
        { provide: APP_GUARD, useClass: UserThrottlerGuard },
      ],
    }).compile();

    // As main.ts sets it up: one trusted proxy hop, then the request context.
    const nest = module.createNestApplication<NestExpressApplication>();
    nest.set('trust proxy', 1);
    nest.use(createRequestContextMiddleware(FORWARD_KEY));
    app = await nest.init();
  });

  afterEach(() => app.close());

  const respond = (
    method: 'get' | 'post',
    url: string,
    headers: Record<string, string> = {},
  ) =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      [method](url)
      .set({ 'X-Forwarded-For': CLIENT, ...headers })
      .send(method === 'post' ? {} : undefined);
  const send = (...args: Parameters<typeof respond>) =>
    respond(...args).then((response) => response.status);

  const PUBLIC_ROUTES: ['get' | 'post', string, number][] = [
    ['post', '/auth/login', 2],
    ['get', '/invites/some-token', 10],
    ['get', '/account-removal/challenge', 10],
    ['post', '/account-removal/request', 3],
  ];

  it.each(PUBLIC_ROUTES)(
    '%s %s allows %i a minute per client, whatever token each request carries',
    async (method, url, limit) => {
      // Alternate made-up tokens with valid ones of ever different users.
      const authorization = (n: number) =>
        `Bearer ${n % 2 ? `made-up-${n}` : accessToken({ sub: randomUUID() })}`;
      for (let n = 0; n < limit; n++) {
        const status = await send(method, url, {
          Authorization: authorization(n),
        });
        expect(status).toBeLessThan(300);
      }
      for (let n = limit; n < limit + 2; n++) {
        const refused = await respond(method, url, {
          Authorization: authorization(n),
        });
        expect(refused.status).toBe(429);
        // Blocked for the whole window, not the shorter app-wide block.
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(55);
      }
      // Another client is not affected.
      await expect(
        send(method, url, { 'X-Forwarded-For': '198.51.100.20' }),
      ).resolves.toBeLessThan(300);
    },
  );

  it('counts logins through the web app per browser, not per web server', async () => {
    const login = (browser: string, key = FORWARD_KEY) =>
      send('post', '/auth/login', {
        'x-cw-forward-key': key,
        'x-cw-client-ip': browser,
      });
    await expect(login('198.51.100.1')).resolves.toBe(201);
    await expect(login('198.51.100.1')).resolves.toBe(201);
    await expect(login('198.51.100.1')).resolves.toBe(429);
    await expect(login('198.51.100.2')).resolves.toBe(201);

    // Without the key the forwarded address is ignored: these all count against
    // the sender's own address, however many browsers it names.
    await expect(login('198.51.100.3', 'guess')).resolves.toBe(201);
    await expect(login('198.51.100.4', 'guess')).resolves.toBe(201);
    await expect(login('198.51.100.5', 'guess')).resolves.toBe(429);
  });

  it('counts a signed-in user once across sessions, and nobody else with them', async () => {
    const accept = (token: string) =>
      respond('post', '/invites/some-token/accept', {
        Authorization: `Bearer ${token}`,
      });
    const sessions = [accessToken(), accessToken()];
    for (let n = 0; n < 10; n++) {
      expect((await accept(sessions[n % 2])).status).toBe(201);
    }
    for (const session of sessions) {
      const refused = await accept(session);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(55);
    }
    const someoneElse = accessToken({ sub: randomUUID() });
    expect((await accept(someoneElse)).status).toBe(201);
  });
});
