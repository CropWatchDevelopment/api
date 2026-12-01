import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../database.types';
import {
  SUPABASE_ADMIN_CLIENT,
  SUPABASE_ADMIN_CLIENT_FACTORY,
  SUPABASE_CLIENT,
} from './supabase.constants';
import type { AdminClientFactory } from './supabase.service';
import { SupabaseService } from './supabase.service';

@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: SUPABASE_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): SupabaseClient<Database> => {
        const url = configService.get<string>('PRIVATE_SUPABASE_URL');
        const anonKey = configService.get<string>('PRIVATE_SUPABASE_ANON_KEY');
        if (!url || !anonKey) {
          throw new Error(
            'PRIVATE_SUPABASE_URL and PRIVATE_SUPABASE_ANON_KEY are required',
          );
        }
        return createClient<Database>(url, anonKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
      },
    },
    {
      provide: SUPABASE_ADMIN_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): SupabaseClient<Database> => {
        const url = configService.get<string>('PRIVATE_SUPABASE_URL');
        const serviceRoleKey = configService.get<string>(
          'PRIVATE_SUPABASE_SERVICE_ROLE_KEY',
        );
        if (!url || !serviceRoleKey) {
          throw new Error(
            'PRIVATE_SUPABASE_URL and PRIVATE_SUPABASE_SERVICE_ROLE_KEY are required',
          );
        }
        return createClient<Database>(url, serviceRoleKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
      },
    },
    {
      provide: SUPABASE_ADMIN_CLIENT_FACTORY,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): AdminClientFactory => {
        const url = configService.get<string>('PRIVATE_SUPABASE_URL');
        const serviceRoleKey = configService.get<string>(
          'PRIVATE_SUPABASE_SERVICE_ROLE_KEY',
        );
        if (!url || !serviceRoleKey) {
          throw new Error(
            'PRIVATE_SUPABASE_URL and PRIVATE_SUPABASE_SERVICE_ROLE_KEY are required',
          );
        }
        return (headers) =>
          createClient<Database>(url, serviceRoleKey, {
            auth: { autoRefreshToken: false, persistSession: false },
            global: { headers },
          });
      },
    },
    SupabaseService,
  ],
  exports: [SUPABASE_CLIENT, SUPABASE_ADMIN_CLIENT, SupabaseService],
})
export class SupabaseModule {}
