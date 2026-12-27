import { InternalServerErrorException, Logger } from '@nestjs/common';
import type { SupabaseService } from '../../supabase/supabase.service';
import { AdminUsersService } from './admin-users.service';

type Result = { data?: unknown; error?: { message: string } | null };
type Account = Record<string, unknown> & { id: string };

/** 11:00 on 27 December in Japan. */
const NOW = new Date('2026-12-27T02:00:00Z');

function account(id: string, overrides: Record<string, unknown> = {}): Account {
  return {
    id,
    email: `${id}@example.com`,
    created_at: '2026-01-05T00:00:00Z',
    last_sign_in_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function calls(day: string, countedFor: string, made: number, refused = 0) {
  return {
    day,
    counted_for: countedFor,
    calls_made: made,
    calls_refused: refused,
  };
}

/** Supabase with these accounts (one entry per page) and tables. */
function setup(pages: Account[][], tables: Record<string, Result> = {}) {
  const listUsers = jest.fn(({ page }: { page: number; perPage: number }) =>
    Promise.resolve({
      data: {
        users: pages[page - 1],
        nextPage: page < pages.length ? page + 1 : null,
      },
      error: null as { message: string } | null,
    }),
  );
  const filters: unknown[][] = [];
  const from = jest.fn((table: string) => {
    const query = {
      select: () => query,
      order: () => query,
      gte: (...args: unknown[]) => {
        filters.push([table, ...args]);
        return query;
      },
      range: () => Promise.resolve({ data: [], error: null, ...tables[table] }),
    };
    return query;
  });
  // A function's rows are given under its name, like a table's.
  const rpc = from;
  const service = new AdminUsersService({
    getAdminClient: () => ({ auth: { admin: { listUsers } }, from, rpc }),
  } as unknown as SupabaseService);
  return { service, listUsers, filters };
}

describe('AdminUsersService', () => {
  let warn: jest.SpyInstance;
  let logError: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('lists every account with its name, dates and ban', async () => {
    const { service } = setup(
      [
        [
          account('ada', {
            email: 'ada@example.com',
            created_at: '2025-03-01T00:00:00Z',
            last_sign_in_at: '2026-12-26T09:00:00Z',
          }),
          account('bob', {
            email: undefined,
            last_sign_in_at: undefined,
            banned_until: '2126-01-01T00:00:00Z',
          }),
        ],
      ],
      {
        profiles: { data: [{ id: 'ada', full_name: 'Ada Lovelace' }] },
        account_last_active: {
          data: [
            { user_id: 'ada', last_active_at: '2026-12-27T01:00:00+00:00' },
            { user_id: 'bob', last_active_at: null },
          ],
        },
      },
    );

    await expect(service.listUsers()).resolves.toEqual([
      {
        userId: 'ada',
        email: 'ada@example.com',
        fullName: 'Ada Lovelace',
        createdAt: '2025-03-01T00:00:00Z',
        lastLoginAt: '2026-12-26T09:00:00Z',
        lastActiveAt: '2026-12-27T01:00:00+00:00',
        banned: false,
        requestsToday: 0,
        refusedToday: 0,
        requestsPerDay: null,
      },
      {
        userId: 'bob',
        email: null,
        fullName: null,
        createdAt: '2026-01-05T00:00:00Z',
        lastLoginAt: null,
        lastActiveAt: null,
        banned: true,
        requestsToday: 0,
        refusedToday: 0,
        requestsPerDay: null,
      },
    ]);
  });

  it('puts the last active first, however old their login is', async () => {
    const active = (id: string, at: string | null) => ({
      user_id: id,
      last_active_at: at,
    });
    const { service } = setup(
      [
        [
          account('never', { last_sign_in_at: undefined }),
          account('login', { last_sign_in_at: '2026-12-26T21:00:00Z' }),
          account('stays', { last_sign_in_at: '2026-11-01T00:00:00Z' }),
          account('gone', { last_sign_in_at: '2026-12-01T00:00:00Z' }),
        ],
      ],
      {
        account_last_active: {
          data: [
            active('gone', '2026-12-02T00:00:00+00:00'),
            active('login', '2026-12-26T21:00:00+00:00'),
            active('never', null),
            active('stays', '2026-12-26T21:00:00.5+00:00'),
          ],
        },
      },
    );

    const users = await service.listUsers();

    expect(users.map((user) => user.userId)).toEqual([
      'stays',
      'login',
      'gone',
      'never',
    ]);
  });

  it('goes by the latest login while the last activity cannot be read', async () => {
    const accounts = [
      [
        account('never', { last_sign_in_at: undefined }),
        account('old', { last_sign_in_at: '2024-02-01T00:00:00.5Z' }),
        account('new', { last_sign_in_at: '2026-12-26T21:00:00Z' }),
        account('recent', { last_sign_in_at: '2026-12-26T09:00:00.123456Z' }),
      ],
    ];
    const { service } = setup(accounts, {
      account_last_active: {
        data: null,
        error: { message: 'Could not find the function' },
      },
    });

    const users = await service.listUsers();

    expect(users.map((user) => user.userId)).toEqual([
      'new',
      'recent',
      'old',
      'never',
    ]);
    expect(users.map((user) => user.lastActiveAt)).toEqual(Array(4).fill(null));
    expect(warn).toHaveBeenCalledWith(
      'Failed to read the last activity: Could not find the function',
    );
  });

  it('does not call a ban that has ended a ban', async () => {
    const { service } = setup([
      [
        account('ended', { banned_until: '2026-12-27T01:59:59Z' }),
        account('lasting', { banned_until: '2026-12-27T02:00:01Z' }),
      ],
    ]);

    const users = await service.listUsers();

    expect(users.map((user) => [user.userId, user.banned])).toEqual([
      ['ended', false],
      ['lasting', true],
    ]);
  });

  it('reads all pages of accounts', async () => {
    const { service, listUsers } = setup([
      [account('a')],
      [account('b')],
      [account('c')],
    ]);

    await expect(service.listUsers()).resolves.toHaveLength(3);
    expect(listUsers.mock.calls.map(([options]) => options.page)).toEqual([
      1, 2, 3,
    ]);
  });

  it("counts today's requests in Japan, the refused ones included", async () => {
    const { service, filters } = setup([[account('ada'), account('bob')]], {
      api_calls_per_day: {
        data: [
          calls('2026-12-26', 'ada', 500),
          calls('2026-12-27', 'ada', 120, 30),
        ],
      },
    });

    const users = await service.listUsers();

    expect(
      users.map(({ userId, requestsToday, refusedToday }) => [
        userId,
        requestsToday,
        refusedToday,
      ]),
    ).toEqual([
      ['ada', 150, 30],
      ['bob', 0, 0],
    ]);
    // Seven full days, and the one before them.
    expect(filters).toEqual([['api_calls_per_day', 'day', '2026-12-19']]);
  });

  it('takes the day from the time in Japan', async () => {
    // 00:30 on the 28th in Japan, still the 27th in UTC.
    jest.setSystemTime(new Date('2026-12-27T15:30:00Z'));
    const { service, filters } = setup([[account('ada')]], {
      api_calls_per_day: {
        data: [calls('2026-12-27', 'ada', 900), calls('2026-12-28', 'ada', 4)],
      },
    });

    await expect(service.listUsers()).resolves.toMatchObject([
      { requestsToday: 4 },
    ]);
    expect(filters).toEqual([['api_calls_per_day', 'day', '2026-12-20']]);
  });

  it('averages the last 7 full days, without today and without the oldest day', async () => {
    const { service } = setup([[account('ada'), account('bob')]], {
      api_calls_per_day: {
        data: [
          calls('2026-12-19', 'ada', 9_000),
          ...[20, 21, 22, 23, 24, 25].map((day) =>
            calls(`2026-12-${day}`, 'ada', 100),
          ),
          calls('2026-12-26', 'ada', 80, 23),
          calls('2026-12-26', 'bob', 700),
          calls('2026-12-27', 'ada', 5_000),
        ],
      },
    });

    // ada: 703 in 7 days. bob: 700 on one day, nothing on the other six.
    await expect(service.listUsers()).resolves.toMatchObject([
      { userId: 'ada', requestsPerDay: 100 },
      { userId: 'bob', requestsPerDay: 100 },
    ]);
  });

  it('has no average before the first full day is over', async () => {
    const first = calls('2026-12-26', 'ada', 60);
    const { service } = setup([[account('ada')]], {
      api_calls_per_day: { data: [first, calls('2026-12-27', 'ada', 200)] },
    });
    await expect(service.listUsers()).resolves.toMatchObject([
      { requestsToday: 200, requestsPerDay: null },
    ]);

    // One day later the 27th is a full day, and the first one still doesn't count.
    jest.setSystemTime(new Date('2026-12-28T02:00:00Z'));
    const later = setup([[account('ada')]], {
      api_calls_per_day: { data: [first, calls('2026-12-27', 'ada', 200)] },
    });
    await expect(later.service.listUsers()).resolves.toMatchObject([
      { requestsToday: 0, requestsPerDay: 200 },
    ]);
  });

  it('still lists the accounts when the requests cannot be read', async () => {
    const { service } = setup([[account('ada')]], {
      api_calls_per_day: {
        data: null,
        error: { message: 'Could not find the table' },
      },
    });

    await expect(service.listUsers()).resolves.toMatchObject([
      {
        userId: 'ada',
        requestsToday: null,
        refusedToday: null,
        requestsPerDay: null,
      },
    ]);
    expect(warn).toHaveBeenCalledWith(
      'Failed to read the requests per day: Could not find the table',
    );
  });

  it('fails when the accounts or their names cannot be read', async () => {
    const { service, listUsers } = setup([[account('ada')]]);
    listUsers.mockResolvedValueOnce({
      data: { users: [], nextPage: null },
      error: { message: 'User not allowed' },
    });
    await expect(service.listUsers()).rejects.toThrow(
      new InternalServerErrorException('Failed to read the accounts'),
    );
    expect(logError).toHaveBeenCalledWith(
      'Failed to read the accounts: User not allowed',
    );

    const noNames = setup([[account('ada')]], {
      profiles: { data: null, error: { message: 'timeout' } },
    });
    await expect(noNames.service.listUsers()).rejects.toThrow(
      new InternalServerErrorException('Failed to read the names'),
    );
  });
});
