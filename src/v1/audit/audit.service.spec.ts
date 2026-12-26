import type { Request } from 'express';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { AccessService } from '../common/authz/access.service';
import { AuditService } from './audit.service';
import { fakeRequestContext } from './audit.testing';
import { runWithRequestContext } from './request-context';

function setup(options: { rpcError?: string; orgId?: string | null } = {}) {
  const rpc = jest.fn().mockResolvedValue({
    data: null,
    error: options.rpcError ? { message: options.rpcError } : null,
  });
  const membersQuery = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    then: (resolve: (v: unknown) => void) =>
      resolve({
        data: [
          { org_id: 'guest-org', role: 'guest' },
          { org_id: 'home-org', role: 'member' },
        ],
      }),
  };
  const client = { rpc, from: jest.fn().mockReturnValue(membersQuery) };
  const supabase = { getClient: () => client } as unknown as SupabaseService;
  const access = {
    getOrgContext: jest.fn().mockResolvedValue({
      org: options.orgId === null ? null : { id: options.orgId ?? 'org-1' },
      guestOrgIds: [],
    }),
  } as unknown as AccessService;
  return { service: new AuditService(supabase, access), rpc, client };
}

function request(
  overrides: Partial<Request> & Record<string, unknown> = {},
): Request {
  return {
    method: 'PATCH',
    originalUrl: '/v1/reports/6',
    path: '/v1/reports/6',
    baseUrl: '',
    route: { path: '/v1/reports/:id' },
    params: { id: '6' },
    query: {},
    body: { name: 'Tank 1', alertPoints: [], password: 'nope' },
    ...overrides,
  } as unknown as Request;
}

const eventOf = (rpc: jest.Mock) =>
  ((rpc.mock.calls[0] as unknown[])[1] as { p_event: Record<string, unknown> })
    .p_event;

describe('AuditService.recordHttp', () => {
  it('records who, what, where and the redacted body', async () => {
    const { service, rpc } = setup();
    const context = fakeRequestContext();
    const req = request({
      user: {
        sub: 'u-1',
        email: 'op@farm.jp',
        isStaff: false,
        sessionId: 's-1',
      },
    });
    await service.recordHttp({
      context,
      req,
      meta: { action: 'report_template.update', targetType: 'report_template' },
      outcome: 'success',
      statusCode: 200,
    });

    expect(rpc).toHaveBeenCalledWith('audit_record_event', expect.anything());
    expect(eventOf(rpc)).toMatchObject({
      source: 'api',
      request_id: context.requestId,
      session_id: 's-1',
      actor_type: 'user',
      actor_user_id: 'u-1',
      actor_email: 'op@farm.jp',
      org_id: 'org-1',
      action: 'report_template.update',
      outcome: 'success',
      http_method: 'PATCH',
      route: '/v1/reports/:id',
      status_code: 200,
      target_type: 'report_template',
      target_id: '6',
      client: 'web',
      ip: '203.0.113.7',
      details: {
        params: { id: '6' },
        body: { name: 'Tank 1', alertPoints: [], password: '[redacted]' },
      },
    });
  });

  it('takes the actor and outcome from annotations (login) and the org from membership', async () => {
    const { service, rpc } = setup();
    const context = fakeRequestContext({
      annotation: {
        actorUserId: 'u-9',
        actorEmail: 'kevin@cropwatch.io',
        actorIsStaff: true,
        sessionId: 's-9',
      },
    });
    await service.recordHttp({
      context,
      req: request({
        method: 'POST',
        route: { path: '/v1/auth/login' },
        params: {},
        body: { email: 'kevin@cropwatch.io', password: 'x' },
      }),
      meta: { action: 'auth.login' },
      outcome: 'success',
      statusCode: 201,
    });
    expect(eventOf(rpc)).toMatchObject({
      actor_type: 'staff',
      actor_user_id: 'u-9',
      session_id: 's-9',
      org_id: 'home-org',
      details: {
        body: { email: 'kevin@cropwatch.io', password: '[redacted]' },
      },
    });
  });

  it('does not call someone staff for the email address they typed', async () => {
    const { service, rpc } = setup();
    await service.recordHttp({
      context: fakeRequestContext({
        annotation: { actorEmail: 'made-up@cropwatch.io', outcome: 'denied' },
      }),
      req: request({ method: 'POST', params: {}, body: {} }),
      meta: { action: 'auth.login' },
      outcome: 'failed',
      statusCode: 400,
    });
    expect(eventOf(rpc)).toMatchObject({
      actor_type: 'user',
      actor_email: 'made-up@cropwatch.io',
      outcome: 'denied',
    });
  });

  it('records a failed login as denied, without a user', async () => {
    const { service, rpc } = setup();
    const context = fakeRequestContext({
      annotation: {
        actorEmail: 'who@example.com',
        outcome: 'denied',
        details: { reason: 'Invalid login credentials' },
      },
    });
    await service.recordHttp({
      context,
      req: request({
        method: 'POST',
        route: { path: '/v1/auth/login' },
        params: {},
        body: {},
      }),
      meta: { action: 'auth.login' },
      outcome: 'failed',
      statusCode: 400,
      error: new Error('Invalid login credentials'),
    });
    expect(eventOf(rpc)).toMatchObject({
      actor_type: 'user',
      actor_user_id: null,
      actor_email: 'who@example.com',
      outcome: 'denied',
      status_code: 400,
      details: {
        reason: 'Invalid login credentials',
        error: 'Invalid login credentials',
      },
    });
  });

  it('finds the device, the created id and webhook actors', async () => {
    const { service, rpc } = setup();
    await service.recordHttp({
      context: fakeRequestContext(),
      req: request({
        method: 'POST',
        params: { dev_eui: '2CF7F1C071900081' },
        body: {},
      }),
      meta: {
        action: 'relay.pulse',
        targetType: 'device',
        targetParam: 'dev_eui',
      },
      outcome: 'success',
      statusCode: 201,
    });
    expect(eventOf(rpc)).toMatchObject({
      dev_eui: '2CF7F1C071900081',
      target_id: '2CF7F1C071900081',
    });

    rpc.mockClear();
    await service.recordHttp({
      context: fakeRequestContext(),
      req: request({ method: 'POST', params: {}, body: { location_id: 154 } }),
      meta: { action: 'report_template.create', resultId: 'id' },
      outcome: 'success',
      statusCode: 201,
      result: { id: 21 },
    });
    expect(eventOf(rpc)).toMatchObject({
      target_id: '21',
      location_id: 154,
      actor_type: 'anonymous',
    });

    rpc.mockClear();
    await service.recordHttp({
      context: fakeRequestContext(),
      req: request({ method: 'POST', params: {}, body: {} }),
      meta: { action: 'billing.stripe_webhook', actorType: 'webhook' },
      outcome: 'success',
      statusCode: 201,
    });
    expect(eventOf(rpc)).toMatchObject({ actor_type: 'webhook' });
  });

  it('never throws when the write fails', async () => {
    const { service } = setup({ rpcError: 'boom' });
    await expect(
      service.recordHttp({
        context: fakeRequestContext(),
        req: request(),
        meta: { action: 'x.y' },
        outcome: 'success',
        statusCode: 200,
      }),
    ).resolves.toBeUndefined();
  });
});

describe('AuditService.recordRejected', () => {
  it('records a refused write once, and ignores reads and recorded requests', async () => {
    const { service, rpc } = setup();
    const context = fakeRequestContext();
    await runWithRequestContext(context, async () => {
      await service.recordRejected(
        request({ method: 'GET' }),
        403,
        new Error('x'),
      );
      expect(rpc).not.toHaveBeenCalled();
      await service.recordRejected(
        request({ method: 'DELETE' }),
        403,
        new Error('Staff only'),
      );
      await service.recordRejected(
        request({ method: 'DELETE' }),
        403,
        new Error('again'),
      );
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(eventOf(rpc)).toMatchObject({
      outcome: 'denied',
      status_code: 403,
      action: 'delete /v1/reports/:id',
      details: expect.objectContaining({ error: 'Staff only' }) as unknown,
    });
  });
});

describe('AuditService.search', () => {
  it('drops empty filters and returns a cursor when the page is full', async () => {
    const { service, rpc } = setup();
    rpc.mockResolvedValueOnce({
      data: [
        { id: 9, occurred_at: '2026-12-01T00:00:02Z' },
        { id: 8, occurred_at: '2026-12-01T00:00:01Z' },
      ],
      error: null,
    });
    const page = await service.searchEvents(
      { dev_eui: '', org_id: 'o', exclude_actions: undefined },
      { limit: 2 },
    );
    expect(rpc).toHaveBeenCalledWith('audit_search_events', {
      p_filters: { org_id: 'o' },
      p_before_at: undefined,
      p_before_id: undefined,
      p_limit: 2,
    });
    expect(page.next).toEqual({
      before_at: '2026-12-01T00:00:01Z',
      before_id: 8,
    });
  });
});
