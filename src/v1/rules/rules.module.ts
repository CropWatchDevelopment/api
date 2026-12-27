import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { DevicesModule } from '../devices/devices.module';
import { LocationsModule } from '../locations/locations.module';
import { RulesController } from './rules.controller';
import { RulesService } from './rules.service';
import { AuthzModule } from '../common/authz';

@Module({
  imports: [SupabaseModule, DevicesModule, LocationsModule, AuthzModule],
  controllers: [RulesController],
  providers: [RulesService],
  exports: [RulesService],
})
export class RulesModule {}
