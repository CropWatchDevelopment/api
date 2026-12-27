import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class SensorAnalyticsQueryDto {
  @ApiProperty({ example: '2026-11-21', description: 'First local date.' })
  @Matches(LOCAL_DATE, { message: 'from must be a date like 2026-11-21' })
  from: string;

  @ApiProperty({
    example: '2026-12-04',
    description: 'Last local date (included). At most 31 days in all.',
  })
  @Matches(LOCAL_DATE, { message: 'to must be a date like 2026-12-04' })
  to: string;

  @ApiProperty({
    example: 'Asia/Tokyo',
    description: 'IANA time zone the dates and hours are in.',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  timezone: string;
}
