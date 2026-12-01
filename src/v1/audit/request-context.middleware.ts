import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestContext, type RequestContext } from './request-context';

const CLIENT_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_USER_AGENT = 512;

function header(req: Request, name: string): string | null {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : null;
}

function sameSecret(
  given: string | null,
  expected: string | undefined,
): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Opens the per-request context (see request-context.ts) and returns its id to
 * the caller as `x-request-id`.
 *
 * Client address: the web app calls the API from its own server, so `req.ip`
 * is a Vercel address there. The web server therefore forwards the browser's
 * address and user agent in `x-cw-client-ip` / `x-cw-client-ua`, and proves it
 * is the web server with `x-cw-forward-key` (PRIVATE_CW_FORWARD_KEY, held only
 * by the API and the web server). Without a matching key those two headers are
 * ignored, so nobody else can put a fake address in the audit log.
 */
export function createRequestContextMiddleware(forwardKey: string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const trusted = sameSecret(header(req, 'x-cw-forward-key'), forwardKey);
    const clientHeader = header(req, 'x-cw-client')?.toLowerCase() ?? null;
    const userAgent =
      (trusted ? header(req, 'x-cw-client-ua') : null) ??
      header(req, 'user-agent');

    const context: RequestContext = {
      requestId: randomUUID(),
      startedAt: Date.now(),
      ip:
        (trusted ? header(req, 'x-cw-client-ip') : null) ??
        req.ip ??
        req.socket?.remoteAddress ??
        null,
      userAgent: userAgent ? userAgent.slice(0, MAX_USER_AGENT) : null,
      client:
        clientHeader && CLIENT_SHAPE.test(clientHeader) ? clientHeader : 'api',
      vercelId: header(req, 'x-vercel-id'),
      req: req as RequestContext['req'],
      annotation: {},
    };

    res.setHeader('x-request-id', context.requestId);
    runWithRequestContext(context, next);
  };
}
