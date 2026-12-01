import { Inject, Injectable, Optional } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  buildDbAuditHeaders,
  getRequestContext,
} from '../v1/audit/request-context';
import {
  SUPABASE_ADMIN_CLIENT,
  SUPABASE_ADMIN_CLIENT_FACTORY,
  SUPABASE_CLIENT,
} from './supabase.constants';

export type AdminClientFactory = (
  headers: Record<string, string>,
) => SupabaseClient;

@Injectable()
export class SupabaseService {
  /** Service-role client for work outside any request (startup, timers). */
  private systemClient?: SupabaseClient;

  constructor(
    @Inject(SUPABASE_CLIENT) private readonly authClient: SupabaseClient,
    @Inject(SUPABASE_ADMIN_CLIENT)
    private readonly adminClient: SupabaseClient,
    @Optional()
    @Inject(SUPABASE_ADMIN_CLIENT_FACTORY)
    private readonly createAdminClient?: AdminClientFactory,
  ) {}

  /**
   * Data operations run through the service-role client so API authorization
   * is enforced in Nest instead of via Supabase RLS.
   *
   * Inside a request the client carries that request's audit headers (request
   * id, acting user), which the database's audit trigger records with every
   * changed row. Each request gets its own client: Vercel runs several requests
   * in one instance at once, so headers on a shared client would leak between
   * them. The client is rebuilt only when the actor changes (e.g. login).
   */
  getClient(): SupabaseClient {
    if (!this.createAdminClient) return this.adminClient;

    const context = getRequestContext();
    if (!context) {
      this.systemClient ??= this.createAdminClient(
        buildDbAuditHeaders(undefined),
      );
      return this.systemClient;
    }

    const headers = buildDbAuditHeaders(context);
    const actorKey = `${headers['x-cw-actor-id'] ?? ''}|${headers['x-cw-actor-email'] ?? ''}`;
    if (context.dbClient?.actorKey !== actorKey) {
      context.dbClient = { actorKey, client: this.createAdminClient(headers) };
    }
    return context.dbClient.client;
  }

  getAuthClient(): SupabaseClient {
    return this.authClient;
  }

  /** Same client as {@link getClient}: service role, with the audit headers. */
  getAdminClient(): SupabaseClient {
    return this.getClient();
  }
}
