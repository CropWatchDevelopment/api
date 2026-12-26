import { Logger } from '@nestjs/common';
import {
  throttlerMessage,
  ThrottlerStorageService,
  type ThrottlerModuleOptions,
  type ThrottlerOptions,
} from '@nestjs/throttler';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Request } from 'express';

/** What an account can use: up to `max` calls, with `refill` added every round. */
const OWN = { max: 3_000, refill: 50 };
/**
 * What all accounts can use together that were given access to a customer's
 * sensors. While this is no more than OWN, another account brings no more calls,
 * but one account can use up the calls of the others.
 */
const SHARED = { max: 3_000, refill: 50 };
const REFILL_EVERY_SECONDS = 15 * 60;

/** How long the database gets to count a call. See countTimeout(). */
const COUNT_TIMEOUT_MS = 1_000;
const COUNT_TIMEOUT_STEPS = 20;
/** After a failed count, calls go through for this long and are counted later. */
const PAUSE_AFTER_FAILURE_MS = 30_000;

const ALLOWANCE = 'allowance';
/** `user:<id> <calls>`, or `staff:` for CropWatch staff. See generateKey below. */
const ALLOWANCE_KEY = /^(user|staff):(\S+) (\d+)$/;

type LimitResult = Awaited<ReturnType<ThrottlerStorageService['increment']>>;

/** The answer of take_api_calls() in 051_api_call_allowance.sql. */
interface TakenCalls {
  /** How many of the calls were left to take. */
  taken: number;
  remaining: number;
  refill_in_seconds: number;
}

/** Calls of one account that are counted together. */
interface Batch {
  calls: number;
  result: Promise<TakenCalls>;
}

/** What this copy of the API knows about an account between two counts. */
interface AccountMemory {
  /** The account has no calls left until then. */
  emptyUntil: number;
  /** Calls refused since the last count. */
  refused: number;
  /** Calls that went through since the last count failed. */
  uncounted: number;
}

const NOT_COUNTED: LimitResult = {
  totalHits: 0,
  timeToExpire: 0,
  isBlocked: false,
  timeToBlockExpire: 0,
};

/**
 * Stops a count that takes too long. It waits in short steps, because hundreds of
 * calls at once can keep this copy of the API too busy to read the answer. A step
 * then takes longer, so that does not look like a database that is down.
 */
function countTimeout(): AbortSignal {
  const controller = new AbortController();
  let steps = COUNT_TIMEOUT_STEPS;
  const timer = setInterval(() => {
    steps -= 1;
    if (steps > 0) return;
    clearInterval(timer);
    controller.abort();
  }, COUNT_TIMEOUT_MS / COUNT_TIMEOUT_STEPS);
  timer.unref();
  return controller.signal;
}

/** One request to the MCP server can carry a list of calls. */
function callsIn(body: unknown): number {
  return Array.isArray(body) ? Math.max(1, body.length) : 1;
}

/**
 * Adds the call allowance to the in-memory limits. Those stop bursts; this stops
 * an account that keeps calling for hours, at a rate no burst limit can tell from
 * normal use.
 *
 * `mode` is API_CALL_ALLOWANCE: `on` refuses an account with no calls left,
 * `count` only counts, and anything else leaves the limits as they were.
 */
export function withCallAllowance(
  limits: ThrottlerOptions[],
  mode: string | undefined,
  db: SupabaseClient,
): ThrottlerModuleOptions {
  if (mode !== 'on' && mode !== 'count') return limits;
  return {
    throttlers: [
      ...limits,
      {
        name: ALLOWANCE,
        limit: OWN.max,
        ttl: REFILL_EVERY_SECONDS * 1000,
        // One count for the whole API: by default every endpoint has its own. The
        // key is all the storage gets, so it also says how many calls these are.
        generateKey: (context, tracker) =>
          `${tracker} ${callsIn(context.switchToHttp().getRequest<Request>().body)}`,
      },
    ],
    storage: new CallAllowanceStorage(db, mode === 'on'),
    // The other limits use a hash as their key, so this only matches ours.
    errorMessage: (_context, { key, timeToBlockExpire }) =>
      ALLOWANCE_KEY.test(key)
        ? `Too many requests. No API calls left; ${OWN.refill} more are added in ${Math.ceil(timeToBlockExpire / 60)} min. Accounts with access to the same sensors share their calls.`
        : throttlerMessage,
  };
}

/**
 * Keeps the call allowance in the database, where every copy of the API sees the
 * same count, and every other limit in memory as before.
 *
 * It never locks people out because counting broke: if the database fails or is
 * slow, calls go through.
 */
export class CallAllowanceStorage extends ThrottlerStorageService {
  private readonly logger = new Logger(CallAllowanceStorage.name);
  private readonly memory = new Map<string, AccountMemory>();
  /** Per account, the calls that wait to be counted, and the last count begun. */
  private readonly waiting = new Map<string, Batch>();
  private readonly lastCount = new Map<string, Promise<TakenCalls>>();
  private pausedUntil = 0;

  constructor(
    private readonly db: SupabaseClient,
    private readonly refuse: boolean,
  ) {
    super();
  }

  override async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<LimitResult> {
    if (throttlerName !== ALLOWANCE) {
      return super.increment(key, ttl, limit, blockDuration, throttlerName);
    }
    const [, kind, userId, calls] = ALLOWANCE_KEY.exec(key) ?? [];
    // Nobody is signed in.
    if (!userId) return NOT_COUNTED;

    const batch = this.nextBatch(userId, kind === 'staff');
    batch.calls += Number(calls);
    const place = batch.calls;
    const { taken, remaining, refill_in_seconds } = await batch.result;
    const isBlocked = this.refuse && place > taken;
    return {
      totalHits: OWN.max - remaining,
      timeToExpire: refill_in_seconds,
      isBlocked,
      timeToBlockExpire: isBlocked ? refill_in_seconds : 0,
    };
  }

  /**
   * The calls to count next. An account's counts run one after the other, and the
   * calls that arrive during one are counted together in the next. So hundreds of
   * calls at the same moment take two counts, instead of all waiting for one row.
   */
  private nextBatch(userId: string, staff: boolean): Batch {
    const waiting = this.waiting.get(userId);
    if (waiting) return waiting;

    const lastCount = this.lastCount.get(userId) ?? Promise.resolve();
    const batch: Batch = {
      calls: 0,
      result: lastCount.then(() => {
        this.waiting.delete(userId);
        return this.count(userId, staff, batch.calls);
      }),
    };
    this.waiting.set(userId, batch);
    this.lastCount.set(userId, batch.result);
    return batch;
  }

  /** Takes calls from the database, or answers from memory. Never throws. */
  private async count(
    userId: string,
    staff: boolean,
    calls: number,
  ): Promise<TakenCalls> {
    const known = this.memory.get(userId) ?? {
      emptyUntil: 0,
      refused: 0,
      uncounted: 0,
    };
    this.memory.set(userId, known);
    const letThrough = {
      taken: calls,
      remaining: OWN.max,
      refill_in_seconds: 0,
    };

    // Answer from memory, so that a refused call costs no database call.
    const now = Date.now();
    if (now < known.emptyUntil) {
      known.refused += calls;
      const wait = Math.ceil((known.emptyUntil - now) / 1000);
      return { taken: 0, remaining: 0, refill_in_seconds: wait };
    }
    if (now < this.pausedUntil) {
      known.uncounted += calls;
      return letThrough;
    }

    try {
      const wanted = known.uncounted + calls;
      const { data, error } = await this.db
        .rpc('take_api_calls', {
          p_user_id: userId,
          p_staff: staff,
          p_calls: wanted,
          p_refused: known.refused,
          p_max: OWN.max,
          p_refill: OWN.refill,
          p_shared_max: SHARED.max,
          p_shared_refill: SHARED.refill,
          p_every_seconds: REFILL_EVERY_SECONDS,
        })
        .abortSignal(countTimeout())
        .single<TakenCalls>();
      if (error) throw new Error(error.message);

      this.memory.set(userId, {
        emptyUntil:
          data.taken < wanted ? Date.now() + data.refill_in_seconds * 1000 : 0,
        refused: 0,
        uncounted: 0,
      });
      return { ...data, taken: data.taken - known.uncounted };
    } catch (error) {
      // Not added to the earlier ones: after a long failure, nobody has to pay for
      // more than the last pause.
      known.uncounted = calls;
      this.pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
      this.logger.warn(
        `Could not count API calls, so they go through for ${PAUSE_AFTER_FAILURE_MS / 1000} s and are counted later: ${error instanceof Error ? error.message : String(error)}`,
      );
      return letThrough;
    }
  }
}
