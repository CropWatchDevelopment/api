import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * Global exception filter. Preserves Nest's response shapes for
 * HttpExceptions, but ensures every 5xx (and every non-HttpException,
 * which previously surfaced as an opaque 500) is logged server-side
 * with its underlying cause.
 */
/**
 * Records a failed request in the audit log when nothing else did (a guard
 * refused it before the audit interceptor ran). Resolves when written.
 */
export type RecordRejected = (
  request: Request,
  status: number,
  exception: unknown,
) => Promise<void>;

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  constructor(private readonly recordRejected?: RecordRejected) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status: number;
    let payload: unknown;
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      if (status >= 500) {
        this.logger.error(
          `${request.method} ${request.originalUrl} -> ${status}: ${exception.message}`,
          exception.stack,
        );
      }
      const body = exception.getResponse();
      payload =
        typeof body === 'string' ? { statusCode: status, message: body } : body;
    } else {
      this.logger.error(
        `${request.method} ${request.originalUrl} -> unhandled exception`,
        exception instanceof Error ? exception.stack : String(exception),
      );
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      payload = {
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        error: 'Internal Server Error',
        message: 'Internal server error',
      };
    }

    const send = () => response.status(status).json(payload);
    if (!this.recordRejected) {
      send();
      return;
    }
    // Write the audit event before answering: Vercel may freeze the function
    // once the response is out. recordRejected never rejects.
    void this.recordRejected(request, status, exception).finally(send);
  }
}
