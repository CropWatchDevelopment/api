import { Module } from '@nestjs/common';
import { SoilAnalyticsModule } from './soil-analytics/soil-analytics.module';

/** Every v2 endpoint. New API addresses go here; v1 stays as it is. */
@Module({ imports: [SoilAnalyticsModule] })
export class V2Module {}
