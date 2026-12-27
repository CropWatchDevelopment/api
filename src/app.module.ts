import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './v1/auth/auth.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AirModule } from './v1/air/air.module';
import { SoilModule } from './v1/soil/soil.module';
import { WaterModule } from './v1/water/water.module';
import { TrafficModule } from './v1/traffic/traffic.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_ADMIN_CLIENT } from './supabase/supabase.constants';
import { SupabaseModule } from './supabase/supabase.module';
import { withCallAllowance } from './v1/common/guards/call-allowance.service';
import { UserThrottlerGuard } from './v1/common/guards/user-throttler.guard';
import { DevicesModule } from './v1/devices/devices.module';
import { RulesModule } from './v1/rules/rules.module';
import { ReportsModule } from './v1/reports/reports.module';
import { LocationsModule } from './v1/locations/locations.module';
import { RelayModule } from './v1/relay/relay.module';
import { GatewayModule } from './v1/gateway/gateway.module';
import { DashboardModule } from './v1/dashboard/dashboard.module';
import { OverviewModule } from './v1/overview/overview.module';
import { PaymentsModule } from './v1/payments/payments.module';
import { LineModule } from './v1/line/line.module';
import { PushModule } from './v1/push/push.module';
import { AccountRemovalModule } from './v1/account-removal/account-removal.module';
import { CropwatchMcpModule } from './v1/mcp/mcp.module';
import { OrganizationsModule } from './v1/organizations/organizations.module';
import { CropsModule } from './v1/crops/crops.module';
import { GroupsModule } from './v1/groups/groups.module';
import { AiRecommendationsModule } from './v1/ai-recommendations/ai-recommendations.module';
import { AuditModule } from './v1/audit/audit.module';
import { AdminUsersModule } from './v1/admin-users/admin-users.module';
import { V2Module } from './v2/v2.module';

@Module({
  imports: [
    AuthModule,
    ConfigModule.forRoot({ isGlobal: true }),
    AirModule,
    SoilModule,
    WaterModule,
    TrafficModule,
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'static'),
    }),
    // UserThrottlerGuard counts per signed-in user (all their sessions
    // together), and per client address when nobody is signed in. Not per
    // address for everyone: the web app's SSR fans out many requests from a
    // shared pool of Vercel egress IPs, so that would throttle everyone at once.
    // NOTE: these two limits are counted in memory, per endpoint and per
    // instance; on Vercel the effective limit is (limit x concurrent instances)
    // and blocks don't propagate. withCallAllowance adds one that is counted in
    // the database, across all endpoints and instances.
    ThrottlerModule.forRootAsync({
      imports: [SupabaseModule],
      inject: [ConfigService, SUPABASE_ADMIN_CLIENT],
      useFactory: (config: ConfigService, db: SupabaseClient) =>
        withCallAllowance(
          [
            {
              // Burst window: 300 requests / 10s per user and endpoint. A dashboard
              // refreshes all its devices within 15s, and with Fluid compute those
              // requests share an instance, so they are counted together. Offenders
              // blocked for 30s.
              name: 'default',
              ttl: 10_000,
              limit: 300,
              blockDuration: 30_000,
            },
            {
              // Sustained window: 600 requests / minute per user, with headroom for
              // steady polling (relay 30s, per-device refresh). Blocked for 60s on
              // breach — no longer a 24h ban.
              name: 'long',
              ttl: 60_000,
              limit: 600,
              blockDuration: 60_000,
            },
          ],
          config.get<string>('API_CALL_ALLOWANCE'),
          db,
        ),
    }),
    DevicesModule,
    RulesModule,
    ReportsModule,
    LocationsModule,
    RelayModule,
    GatewayModule,
    DashboardModule,
    OverviewModule,
    PaymentsModule,
    OrganizationsModule,
    LineModule,
    PushModule,
    AccountRemovalModule,
    CropwatchMcpModule,
    CropsModule,
    GroupsModule,
    AiRecommendationsModule,
    AuditModule,
    AdminUsersModule,
    V2Module,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: UserThrottlerGuard }],
})
export class AppModule {}
