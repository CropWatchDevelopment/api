import type { RequestContext } from './request-context';

/** A request context as the middleware would build it, for specs. */
export function fakeRequestContext(
  overrides: Partial<RequestContext> = {},
): RequestContext {
  return {
    requestId: '11111111-1111-4111-8111-111111111111',
    startedAt: Date.now(),
    ip: '203.0.113.7',
    userAgent: 'jest',
    client: 'web',
    vercelId: null,
    req: {},
    annotation: {},
    ...overrides,
  };
}
