import type { SupabaseClient } from '@supabase/supabase-js';
import { runWithRequestContext } from '../v1/audit/request-context';
import { fakeRequestContext } from '../v1/audit/audit.testing';
import { SupabaseService } from './supabase.service';

const shared = { name: 'shared' } as unknown as SupabaseClient;
const auth = { name: 'auth' } as unknown as SupabaseClient;

function serviceWithFactory() {
  const factory = jest.fn(
    (headers: Record<string, string>) =>
      ({ headers }) as unknown as SupabaseClient,
  );
  return { service: new SupabaseService(auth, shared, factory), factory };
}

const headersOf = (client: SupabaseClient) =>
  (client as unknown as { headers: Record<string, string> }).headers;

describe('SupabaseService', () => {
  it('without a factory returns the shared client (unit-test wiring)', () => {
    const service = new SupabaseService(auth, shared);
    expect(service.getClient()).toBe(shared);
    expect(service.getAdminClient()).toBe(shared);
    expect(service.getAuthClient()).toBe(auth);
  });

  it('outside a request uses one system client', () => {
    const { service, factory } = serviceWithFactory();
    const first = service.getClient();
    expect(service.getClient()).toBe(first);
    expect(headersOf(first)).toEqual({ 'x-cw-source': 'api-system' });
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('gives each request its own client with its own actor, even interleaved', async () => {
    const { service } = serviceWithFactory();
    const a = fakeRequestContext({
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      req: { user: { sub: 'user-a', email: 'a@example.com', isStaff: false } },
    });
    const b = fakeRequestContext({
      requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      req: { user: { sub: 'user-b', email: 'b@example.com', isStaff: false } },
    });

    const seen: Record<string, string>[] = [];
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    await Promise.all([
      runWithRequestContext(a, async () => {
        await tick();
        seen.push(headersOf(service.getClient()));
        await tick();
        seen.push(headersOf(service.getAdminClient()));
      }),
      runWithRequestContext(b, async () => {
        seen.push(headersOf(service.getClient()));
        await tick();
        await tick();
        seen.push(headersOf(service.getClient()));
      }),
    ]);

    const byActor = (id: string) =>
      seen.filter((h) => h['x-cw-actor-id'] === id);
    expect(byActor('user-a')).toHaveLength(2);
    expect(byActor('user-b')).toHaveLength(2);
    expect(
      byActor('user-a').every((h) => h['x-cw-request-id'] === a.requestId),
    ).toBe(true);
    expect(
      byActor('user-b').every((h) => h['x-cw-request-id'] === b.requestId),
    ).toBe(true);
  });

  it('reuses the request client until the actor changes (login)', () => {
    const { service, factory } = serviceWithFactory();
    const context = fakeRequestContext();
    runWithRequestContext(context, () => {
      const anonymous = service.getClient();
      expect(service.getClient()).toBe(anonymous);
      context.annotation.actorUserId = 'user-1';
      const named = service.getClient();
      expect(named).not.toBe(anonymous);
      expect(headersOf(named)['x-cw-actor-id']).toBe('user-1');
    });
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
