import { ApiProperty } from '@nestjs/swagger';

export class LoginResponseDto {
  @ApiProperty({ example: 'Login successful.' })
  message: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'Send accessToken as `Authorization: Bearer <accessToken>` until expires_at (Unix time in seconds).',
    example: {
      accessToken: 'eyJhbGciOiJIUzI1NiIs...',
      refreshToken: 'v1.MRjF...',
      token_type: 'bearer',
      expires_in_seconds: 3600,
      expires_at: 1767225600,
      expires_at_datetime: '2026-01-01T00:00:00.000Z',
    },
  })
  result: Record<string, unknown>;
}
