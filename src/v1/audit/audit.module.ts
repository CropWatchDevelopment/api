import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SupabaseModule } from '../../supabase/supabase.module';
import { AuthzModule } from '../common/authz/authz.module';
import { AuditController } from './audit.controller';
import { AuditInterceptor } from './audit.interceptor';
import { AuditService } from './audit.service';

/**
 * The audit log: the global interceptor that records every action, and the
 * staff endpoints that read it. See docs/audit-log.md.
 */
@Module({
  imports: [SupabaseModule, AuthzModule],
  providers: [
    AuditService,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
  controllers: [AuditController],
  exports: [AuditService],
})
export class AuditModule {}
