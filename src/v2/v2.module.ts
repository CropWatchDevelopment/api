import { Module } from '@nestjs/common';
import { SensorAnalyticsModule } from './sensor-analytics/sensor-analytics.module';

/** Every v2 endpoint. New API addresses go here; v1 stays as it is. */
@Module({ imports: [SensorAnalyticsModule] })
export class V2Module {}
