import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { AUDIT_METADATA, type AuditMetadata } from './audit.decorator';
import {
  AuditService,
  MUTATING_METHODS,
  outcomeForStatus,
} from './audit.service';
import { getRequestContext } from './request-context';

/**
 * Library controllers that cannot carry @NoAudit. MCP (@rekog/mcp-nest) serves
 * read-only device tools over POST; reads are not recorded.
 */
const UNAUDITED_LIBRARY_PATHS = /^\/(v\d+\/)?mcp(\/|$)/;

/**
 * Writes one audit event per recorded request, after the handler finished and
 * before the response is sent (Vercel may freeze the function right after the
 * response, so a write started later could be lost).
 *
 * Recorded: every POST / PUT / PATCH / DELETE (named by @Audit; @NoAudit opts
 * out) and every GET marked @Audit (exports, downloads). Requests a guard
 * rejects never reach an interceptor; AllExceptionsFilter records those.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  intercept(
    execution: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    const context = getRequestContext();
    if (execution.getType() !== 'http' || !context) return next.handle();

    const req = execution.switchToHttp().getRequest<Request>();
    const meta = this.reflector.getAllAndOverride<AuditMetadata | undefined>(
      AUDIT_METADATA,
      [execution.getHandler(), execution.getClass()],
    );
    if (!meta && UNAUDITED_LIBRARY_PATHS.test(req.path)) return next.handle();
    const recorded = meta?.skipReason
      ? false
      : MUTATING_METHODS.has(req.method) || Boolean(meta?.action);
    if (!recorded) return next.handle();

    const successStatus =
      this.reflector.get<number | undefined>(
        HTTP_CODE_METADATA,
        execution.getHandler(),
      ) ?? (req.method === 'POST' ? 201 : 200);

    return next.handle().pipe(
      mergeMap((result: unknown) => {
        context.auditRecorded = true;
        return from(
          this.auditService
            .recordHttp({
              context,
              req,
              meta,
              outcome: 'success',
              statusCode: successStatus,
              result,
            })
            .then(() => result),
        );
      }),
      catchError((error: unknown) => {
        context.auditRecorded = true;
        const status = error instanceof HttpException ? error.getStatus() : 500;
        return from(
          this.auditService.recordHttp({
            context,
            req,
            meta,
            outcome: outcomeForStatus(status),
            statusCode: status,
            error,
          }),
        ).pipe(mergeMap(() => throwError(() => error)));
      }),
    );
  }
}
