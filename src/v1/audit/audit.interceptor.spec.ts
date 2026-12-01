import {
  ForbiddenException,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditInterceptor } from './audit.interceptor';
import { AUDIT_METADATA, type AuditMetadata } from './audit.decorator';
import type { AuditService } from './audit.service';
import { fakeRequestContext } from './audit.testing';
import { runWithRequestContext } from './request-context';

function execution(
  method: string,
  path: string,
  meta?: AuditMetadata,
): ExecutionContext {
  const handler = () => undefined;
  if (meta) Reflect.defineMetadata(AUDIT_METADATA, meta, handler);
  class Controller {}
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => Controller,
    switchToHttp: () => ({ getRequest: () => ({ method, path }) }),
  } as unknown as ExecutionContext;
}

function setup() {
  const recordHttp = jest.fn().mockResolvedValue(undefined);
  const interceptor = new AuditInterceptor(new Reflector(), {
    recordHttp,
  } as unknown as AuditService);
  return { interceptor, recordHttp };
}

const handle = (value: unknown): CallHandler => ({ handle: () => of(value) });

describe('AuditInterceptor', () => {
  it('records a successful write with the default status, before answering', async () => {
    const { interceptor, recordHttp } = setup();
    const context = fakeRequestContext();
    const result = await runWithRequestContext(context, () =>
      lastValueFrom(
        interceptor.intercept(
          execution('POST', '/v1/rules', { action: 'rule.create' }),
          handle({ id: 3 }),
        ),
      ),
    );
    expect(result).toEqual({ id: 3 });
    expect(recordHttp).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'success',
        statusCode: 201,
        result: { id: 3 },
      }),
    );
    expect(context.auditRecorded).toBe(true);
  });

  it('records a refused write as denied and rethrows', async () => {
    const { interceptor, recordHttp } = setup();
    const error = new ForbiddenException('no');
    await expect(
      runWithRequestContext(fakeRequestContext(), () =>
        lastValueFrom(
          interceptor.intercept(
            execution('DELETE', '/v1/rules/1', { action: 'rule.delete' }),
            {
              handle: () => throwError(() => error),
            },
          ),
        ),
      ),
    ).rejects.toBe(error);
    expect(recordHttp).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'denied', statusCode: 403 }),
    );
  });

  it('records a crash as failed', async () => {
    const { interceptor, recordHttp } = setup();
    await expect(
      runWithRequestContext(fakeRequestContext(), () =>
        lastValueFrom(
          interceptor.intercept(
            execution('PATCH', '/v1/rules/1', { action: 'rule.update' }),
            {
              handle: () => throwError(() => new Error('db down')),
            },
          ),
        ),
      ),
    ).rejects.toThrow('db down');
    expect(recordHttp).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed', statusCode: 500 }),
    );
  });

  it('skips reads, @NoAudit routes, MCP and requests without a context', async () => {
    const { interceptor, recordHttp } = setup();
    await runWithRequestContext(fakeRequestContext(), async () => {
      await lastValueFrom(
        interceptor.intercept(execution('GET', '/v1/devices'), handle([])),
      );
      await lastValueFrom(
        interceptor.intercept(
          execution('POST', '/v1/push/tokens/refresh', {
            skipReason: 'heartbeat only',
          }),
          handle({}),
        ),
      );
      await lastValueFrom(
        interceptor.intercept(execution('POST', '/mcp'), handle({})),
      );
    });
    await lastValueFrom(
      interceptor.intercept(
        execution('POST', '/v1/rules', { action: 'rule.create' }),
        handle({}),
      ),
    );
    expect(recordHttp).not.toHaveBeenCalled();
  });

  it('records a GET marked @Audit (downloads, exports)', async () => {
    const { interceptor, recordHttp } = setup();
    await runWithRequestContext(fakeRequestContext(), () =>
      lastValueFrom(
        interceptor.intercept(
          execution('GET', '/v1/reports/download/x/y', {
            action: 'report.download',
          }),
          handle({}),
        ),
      ),
    );
    expect(recordHttp).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200 }),
    );
  });
});
