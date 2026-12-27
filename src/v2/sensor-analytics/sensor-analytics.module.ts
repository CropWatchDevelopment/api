import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { AuthzModule } from '../../v1/common/authz';
import { CommonModule } from '../../v1/common/common.module';
import { CropsModule } from '../../v1/crops/crops.module';
import { SensorAnalyticsController } from './sensor-analytics.controller';
import { SensorAnalyticsService } from './sensor-analytics.service';

@Module({
  imports: [SupabaseModule, CommonModule, AuthzModule, CropsModule],
  controllers: [SensorAnalyticsController],
  providers: [SensorAnalyticsService],
})
export class SensorAnalyticsModule {}
