import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { AuthzModule } from '../../v1/common/authz';
import { CommonModule } from '../../v1/common/common.module';
import { CropsModule } from '../../v1/crops/crops.module';
import { SoilAnalyticsController } from './soil-analytics.controller';
import { SoilAnalyticsService } from './soil-analytics.service';

@Module({
  imports: [SupabaseModule, CommonModule, AuthzModule, CropsModule],
  controllers: [SoilAnalyticsController],
  providers: [SoilAnalyticsService],
})
export class SoilAnalyticsModule {}
