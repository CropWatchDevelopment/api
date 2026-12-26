import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  normalizeIp,
  Throttle,
  ThrottlerGuard,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { Request } from 'express';
import { getRequestContext } from '../../audit/request-context';
import { hasStaffRole } from '../../auth/authenticated-user';
import { supabaseJwtOptions } from '../../auth/strategies/supabase.strategy';

/**
 * Counts a request against its client address. That is the browser's for calls
 * the web app makes from its server (proven by PRIVATE_CW_FORWARD_KEY), otherwise
 * `req.ip`, which is authentic because main.ts trusts a single proxy hop.
 * normalizeIp counts an IPv6 client's whole /64 as one, since the client can
 * use any address in it.
 */
function trackByClient(req: { ip?: string }): string {
  const ip = getRequestContext()?.ip ?? req.ip;
  return ip ? `ip:${normalizeIp(ip)}` : 'ip:unknown';
}

/**
 * A limit of its own for a public route: `perMinute` requests a minute for each
 * client address. A token makes no difference, because nobody is signed in there.
 * The block lasts as long as the window; a shorter one would start the count over
 * before the minute is up.
 */
export const LimitPerClient = (perMinute: number) =>
  Throttle({
    default: {
      limit: perMinute,
      ttl: 60_000,
      blockDuration: 60_000,
      getTracker: trackByClient,
    },
  });

/**
 * Applies the rate limits per signed-in user, or per client address when nobody
 * is signed in.
 *
 * Why not per address for everyone: the web app renders server-side on Vercel,
 * so many users' requests share a small pool of addresses, and a limit tight
 * enough to catch abuse would throttle all of them at once.
 *
 * This guard runs before JwtAuthGuard, so it verifies the token itself, with the
 * same settings. A request without a valid token counts against its client
 * address. All sessions of one user count together.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  private readonly jwt = new JwtService();
  private readonly verifyOptions: ReturnType<typeof supabaseJwtOptions>;

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    configService: ConfigService,
  ) {
    super(options, storageService, reflector);
    this.verifyOptions = supabaseJwtOptions(configService);
  }

  protected getTracker(req: Request): Promise<string> {
    return Promise.resolve(
      this.trackByUser(req.headers.authorization) ?? trackByClient(req),
    );
  }

  /**
   * The user a bearer token was issued to, or null unless it verifies. Staff are
   * marked, because the call allowance counts them apart.
   */
  private trackByUser(authHeader: string | undefined): string | null {
    // The token is the first run of non-space characters after the scheme, the
    // same one passport-jwt authenticates. `\s` and `\S` never overlap, so this
    // is linear; the old `\s+(.+)$` was quadratic on long runs of spaces.
    const token = /^Bearer\s+(\S+)/i.exec(authHeader?.trim() ?? '')?.[1];
    if (!token) return null;
    try {
      const claims = this.jwt.verify<{ sub?: unknown; app_metadata?: unknown }>(
        token,
        this.verifyOptions,
      );
      if (typeof claims.sub !== 'string' || !claims.sub) return null;
      return `${hasStaffRole(claims.app_metadata) ? 'staff' : 'user'}:${claims.sub}`;
    } catch {
      return null;
    }
  }
}
