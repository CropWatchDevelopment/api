import { ArgumentsHost, ForbiddenException } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';

function host() {
  const json = jest.fn();
  const response = { status: jest.fn().mockReturnValue({ json }) };
  const request = { method: 'DELETE', originalUrl: '/v1/rules/1' };
  const argumentsHost = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;
  return { argumentsHost, response, json, request };
}

describe('AllExceptionsFilter', () => {
  it('answers right away without an audit hook', () => {
    const { argumentsHost, response, json } = host();
    new AllExceptionsFilter().catch(
      new ForbiddenException('no'),
      argumentsHost,
    );
    expect(response.status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 }),
    );
  });

  it('writes the audit event first, then answers', async () => {
    const { argumentsHost, response, request } = host();
    let release!: () => void;
    const recordRejected = jest.fn(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    new AllExceptionsFilter(recordRejected).catch(
      new Error('boom'),
      argumentsHost,
    );

    expect(recordRejected).toHaveBeenCalledWith(
      request,
      500,
      expect.any(Error),
    );
    expect(response.status).not.toHaveBeenCalled();
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(response.status).toHaveBeenCalledWith(500);
  });
});
