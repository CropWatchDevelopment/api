import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { groupBy } from '../common/collection.helpers';
import {
  selectAllPages,
  type PostgrestPage,
} from '../common/postgrest-pages.helper';
import type { TableRow } from '../types/supabase';

const ACCOUNTS_PER_PAGE = 1_000;
/** `requestsPerDay` is the average of this many full days. */
const AVERAGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Japan is 9 hours ahead of UTC all year. */
const JAPAN_OFFSET_MS = 9 * 60 * 60 * 1000;

/** The requests of one account. Null: not known (yet). */
interface AccountRequests {
  /** Since midnight in Japan, the refused ones included. */
  requestsToday: number | null;
  /** How many of today's were refused by the call limit. */
  refusedToday: number | null;
  /** The average of the last full days, the refused ones included. */
  requestsPerDay: number | null;
}

/** One account in the staff's list (`GET /admin/users`). */
export interface AdminUser extends AccountRequests {
  userId: string;
  email: string | null;
  fullName: string | null;
  createdAt: string;
  /** Null: never. People who stay logged in for weeks keep an old date. */
  lastLoginAt: string | null;
  /** The last use of CropWatch, logged in anew or not. Null: never, or not known. */
  lastActiveAt: string | null;
  banned: boolean;
}

type ProfileName = Pick<TableRow<'profiles'>, 'id' | 'full_name'>;
type CallsOfDay = Omit<TableRow<'api_calls_per_day'>, 'last_call_at'>;
/** A row of account_last_active() in 053_account_last_active.sql. */
interface LastActive {
  user_id: string;
  last_active_at: string | null;
}

/** For sorting: the latest first, null last. */
function latestFirst(a: string | null, b: string | null): number {
  return (Date.parse(b ?? '') || 0) - (Date.parse(a ?? '') || 0);
}

/** The date in Japan, as the database writes it in `api_calls_per_day.day`. */
function dayInJapan(at: number): string {
  return new Date(at + JAPAN_OFFSET_MS).toISOString().slice(0, 10);
}

/** Works out the requests of each account from the rows per day. */
function requestsByAccount(
  rows: CallsOfDay[],
  today: string,
): (userId: string) => AccountRequests {
  // Without the oldest day. That is either the day counting began, which was not
  // a full one, or a day more than the average needs.
  const fullDays = [...new Set(rows.map((row) => row.day))]
    .filter((day) => day < today)
    .sort()
    .slice(1);
  const rowsOf = groupBy(rows, (row) => row.counted_for);
  const requests = (row: CallsOfDay) => row.calls_made + row.calls_refused;

  return (userId) => {
    const days = rowsOf.get(userId) ?? [];
    const current = days.find((row) => row.day === today);
    const total = days
      .filter((row) => fullDays.includes(row.day))
      .reduce((sum, row) => sum + requests(row), 0);
    return {
      requestsToday: current ? requests(current) : 0,
      refusedToday: current?.calls_refused ?? 0,
      requestsPerDay:
        fullDays.length > 0 ? Math.round(total / fullDays.length) : null,
    };
  };
}

/** The accounts of all users, for CropWatch staff. */
@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(private readonly supabaseService: SupabaseService) {}

  /** Every account, the last active first and those that never logged in last. */
  async listUsers(): Promise<AdminUser[]> {
    const client = this.supabaseService.getAdminClient();
    const now = Date.now();
    const [accounts, names, requestsOf, lastActive] = await Promise.all([
      this.readAccounts(client),
      this.readNames(client),
      this.readRequests(client, now),
      this.readLastActive(client),
    ]);

    return accounts
      .map((account) => ({
        userId: account.id,
        email: account.email ?? null,
        fullName: names.get(account.id) ?? null,
        createdAt: account.created_at,
        lastLoginAt: account.last_sign_in_at ?? null,
        lastActiveAt: lastActive.get(account.id) ?? null,
        banned: Date.parse(account.banned_until ?? '') > now,
        ...requestsOf(account.id),
      }))
      .sort(
        (a, b) =>
          latestFirst(a.lastActiveAt, b.lastActiveAt) ||
          latestFirst(a.lastLoginAt, b.lastLoginAt),
      );
  }

  /** Logins and bans are only known to Supabase Auth, not to our own tables. */
  private async readAccounts(client: SupabaseClient): Promise<User[]> {
    const accounts: User[] = [];
    for (let page = 1; ; page += 1) {
      const { data, error } = await client.auth.admin.listUsers({
        page,
        perPage: ACCOUNTS_PER_PAGE,
      });
      if (error) {
        this.logger.error(`Failed to read the accounts: ${error.message}`);
        throw new InternalServerErrorException('Failed to read the accounts');
      }
      accounts.push(...data.users);
      if (!data.nextPage) return accounts;
    }
  }

  private async readNames(
    client: SupabaseClient,
  ): Promise<Map<string, string | null>> {
    const profiles = await selectAllPages<ProfileName>(
      (from, to) =>
        client
          .from('profiles')
          .select('id, full_name')
          .order('id', { ascending: true })
          .range(from, to) as PromiseLike<PostgrestPage<ProfileName>>,
      'Failed to read the names',
    );
    return new Map(profiles.map(({ id, full_name }) => [id, full_name]));
  }

  /**
   * Like the requests, this doesn't fail: without 053_account_last_active.sql
   * nobody's last activity is known.
   */
  private async readLastActive(
    client: SupabaseClient,
  ): Promise<Map<string, string | null>> {
    try {
      const rows = await selectAllPages<LastActive>(
        (from, to) =>
          client
            .rpc('account_last_active')
            .order('user_id', { ascending: true })
            .range(from, to) as PromiseLike<PostgrestPage<LastActive>>,
        'Failed to read the last activity',
        ({ message }) =>
          this.logger.warn(`Failed to read the last activity: ${message}`),
      );
      return new Map(rows.map((row) => [row.user_id, row.last_active_at]));
    } catch {
      return new Map();
    }
  }

  /**
   * The accounts are worth showing without their requests too, so this doesn't
   * fail: without 052_api_calls_per_day.sql every number is null.
   */
  private async readRequests(
    client: SupabaseClient,
    now: number,
  ): Promise<(userId: string) => AccountRequests> {
    try {
      const rows = await selectAllPages<CallsOfDay>(
        (from, to) =>
          client
            .from('api_calls_per_day')
            .select('day, counted_for, calls_made, calls_refused')
            .gte('day', dayInJapan(now - (AVERAGE_DAYS + 1) * DAY_MS))
            .order('day', { ascending: true })
            .order('counted_for', { ascending: true })
            .range(from, to) as PromiseLike<PostgrestPage<CallsOfDay>>,
        'Failed to read the requests per day',
        ({ message }) =>
          this.logger.warn(`Failed to read the requests per day: ${message}`),
      );
      return requestsByAccount(rows, dayInJapan(now));
    } catch {
      return () => ({
        requestsToday: null,
        refusedToday: null,
        requestsPerDay: null,
      });
    }
  }
}
