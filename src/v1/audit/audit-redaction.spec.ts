import { MAX_DETAILS_BYTES, redactForAudit } from './audit-redaction';

describe('redactForAudit', () => {
  it('replaces secret-looking keys at any depth', () => {
    expect(
      redactForAudit({
        email: 'a@example.com',
        password: 'hunter2',
        nested: {
          refreshToken: 'r',
          api_key: 'k',
          appKey: 'x',
          code: '123456',
        },
        recaptchaToken: 't',
        name: 'Tank 1',
      }),
    ).toEqual({
      email: 'a@example.com',
      password: '[redacted]',
      nested: {
        refreshToken: '[redacted]',
        api_key: '[redacted]',
        appKey: '[redacted]',
        code: '[redacted]',
      },
      recaptchaToken: '[redacted]',
      name: 'Tank 1',
    });
  });

  it('keeps alert points intact', () => {
    const body = {
      alertPoints: [
        {
          name: '警戒温度',
          operator: 'range',
          min: 90,
          max: 93,
          hexColor: '#F7DE3B',
        },
      ],
    };
    expect(redactForAudit(body)).toEqual(body);
  });

  it('caps the size', () => {
    const big = {
      rows: Array.from({ length: 150 }, (_, i) => ({
        i,
        text: 'x'.repeat(500),
      })),
    };
    const result = redactForAudit(big) as {
      truncated: boolean;
      preview: string;
    };
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.preview)).toBeLessThanOrEqual(
      MAX_DETAILS_BYTES,
    );
  });
});
