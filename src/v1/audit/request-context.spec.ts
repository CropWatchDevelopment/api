import type { NextFunction, Request, Response } from 'express';
import {
  annotateAudit,
  buildDbAuditHeaders,
  getRequestContext,
  runWithRequestContext,
  type RequestContext,
} from './request-context';
import { createRequestContextMiddleware } from './request-context.middleware';
import { fakeRequestContext } from './audit.testing';

function run(
  headers: Record<string, string>,
  forwardKey: string | undefined,
): {
  context: RequestContext | undefined;
  responseHeaders: Record<string, string>;
} {
  const responseHeaders: Record<string, string> = {};
  const req = { headers, ip: '10.0.0.1', socket: {} } as unknown as Request;
  const res = {
    setHeader: (name: string, value: string) => {
      responseHeaders[name] = value;
    },
  } as unknown as Response;
  let context: RequestContext | undefined;
  const next: NextFunction = () => {
    context = getRequestContext();
  };
  createRequestContextMiddleware(forwardKey)(req, res, next);
  return { context, responseHeaders };
}

describe('request context middleware', () => {
  it('uses req.ip and the user agent when the caller is not the web server', () => {
    const { context, responseHeaders } = run(
      { 'user-agent': 'curl/8', 'x-cw-client-ip': '198.51.100.9' },
      'secret-key',
    );
    expect(context?.ip).toBe('10.0.0.1');
    expect(context?.userAgent).toBe('curl/8');
    expect(context?.client).toBe('api');
    expect(responseHeaders['x-request-id']).toBe(context?.requestId);
  });

  it('trusts the forwarded browser address only with the matching key', () => {
    const forwarded = {
      'user-agent': 'node',
      'x-cw-client': 'web',
      'x-cw-client-ip': '198.51.100.9',
      'x-cw-client-ua': 'Mozilla/5.0',
    };
    const good = run(
      { ...forwarded, 'x-cw-forward-key': 'secret-key' },
      'secret-key',
    );
    expect(good.context?.ip).toBe('198.51.100.9');
    expect(good.context?.userAgent).toBe('Mozilla/5.0');
    expect(good.context?.client).toBe('web');

    const wrong = run(
      { ...forwarded, 'x-cw-forward-key': 'guess' },
      'secret-key',
    );
    expect(wrong.context?.ip).toBe('10.0.0.1');
    expect(wrong.context?.userAgent).toBe('node');

    const unset = run(
      { ...forwarded, 'x-cw-forward-key': 'secret-key' },
      undefined,
    );
    expect(unset.context?.ip).toBe('10.0.0.1');
  });

  it('ignores a malformed client name', () => {
    expect(run({ 'x-cw-client': 'Web App!' }, undefined).context?.client).toBe(
      'api',
    );
    expect(run({ 'x-cw-client': 'Android' }, undefined).context?.client).toBe(
      'android',
    );
  });
});

describe('audit annotations and database headers', () => {
  it('annotateAudit merges details and is a no-op outside a request', () => {
    expect(() => annotateAudit({ targetId: 'x' })).not.toThrow();
    const context = fakeRequestContext();
    runWithRequestContext(context, () => {
      annotateAudit({ details: { a: 1 } });
      annotateAudit({ targetId: '7', details: { b: 2 } });
    });
    expect(context.annotation).toEqual({
      targetId: '7',
      details: { a: 1, b: 2 },
    });
  });

  it('names the acting user, else the annotated actor, else nobody', () => {
    expect(buildDbAuditHeaders(undefined)).toEqual({
      'x-cw-source': 'api-system',
    });

    const anonymous = fakeRequestContext();
    expect(buildDbAuditHeaders(anonymous)).toEqual({
      'x-cw-source': 'api',
      'x-cw-request-id': anonymous.requestId,
    });

    const loggingIn = fakeRequestContext({
      annotation: { actorUserId: 'u-1', actorEmail: 'a@example.com' },
    });
    expect(buildDbAuditHeaders(loggingIn)['x-cw-actor-id']).toBe('u-1');

    const signedIn = fakeRequestContext({
      req: { user: { sub: 'u-2', email: 'Ｂ@example.jp', isStaff: false } },
    });
    const headers = buildDbAuditHeaders(signedIn);
    expect(headers['x-cw-actor-id']).toBe('u-2');
    // Non-ASCII is percent-encoded so fetch() accepts the header.
    expect(headers['x-cw-actor-email']).toBe(
      encodeURIComponent('Ｂ@example.jp'),
    );
  });
});
