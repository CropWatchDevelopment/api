import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PostgrestError } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import type { TableRow } from '../types/supabase';
import { hasStaffRole, type AuthenticatedUser } from './authenticated-user';
import { UpdateUserProfileDto } from './dto/update-user-profile.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { AcceptLegalDto } from './dto/accept-legal.dto';
import { annotateAudit } from '../audit/request-context';

// Accounts on these domains are locked to their corporate identity and may not
// change their email address (checked against the caller's current email).
const RESTRICTED_EMAIL_CHANGE_DOMAINS = ['@cropwatch.io', '@cropwatch.co.jp'];

/** The Supabase session id inside an access token we just received from Supabase. */
function sessionIdOf(accessToken: string | undefined): string | null {
  try {
    const payload = JSON.parse(
      Buffer.from(accessToken?.split('.')[1] ?? '', 'base64url').toString(
        'utf8',
      ),
    ) as { session_id?: unknown };
    return typeof payload.session_id === 'string' ? payload.session_id : null;
  } catch {
    return null;
  }
}

type ProfileRow = TableRow<'profiles'>;
type PreferencesRow = TableRow<'profile_preferences'>;
type LegalVersionRow = TableRow<'legal_document_versions'>;
type LegalAcceptanceRow = TableRow<'profile_legal_acceptances'>;
type WhatsNewRow = TableRow<'whats_new'>;
type WhatsNewSeenRow = TableRow<'profile_whats_new_seen'>;

export interface WhatsNewStatus {
  current_release: number;
  seen_release: number | null;
  show: boolean;
}

export interface LegalDocumentStatus {
  kind: string;
  current_version: number;
  url: string;
  effective_at: string;
  accepted_version: number | null;
  accepted_at: string | null;
  needs_acceptance: boolean;
}

export interface LegalStatus {
  needs_acceptance: boolean;
  documents: LegalDocumentStatus[];
}

/** Shape of a PostgREST single/maybeSingle response from the untyped client. */
type QueryResult<T> = { data: T | null; error: PostgrestError | null };

const PREFERENCE_KEYS = [
  'theme',
  'temperature_unit',
  'weight_unit',
  'ec_unit',
  'water_level_unit',
  'timezone',
  'distance_unit',
  'area_unit',
  'soil_moisture_unit',
  'pressure_unit',
  'rainfall_unit',
  'wind_speed_unit',
  'co2_unit',
  'date_format',
  'time_format',
  'language',
] as const;

@Injectable()
export class AuthService {
  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly configService: ConfigService,
  ) {}

  async loginWithPassword(email: string, password: string) {
    if (!email || !email.includes('@')) {
      throw new BadRequestException('Valid email is required');
    }
    if (!password) {
      throw new BadRequestException('Password is required');
    }

    const { data, error } = await this.supabaseService
      .getAuthClient()
      .auth.signInWithPassword({
        email,
        password,
      });

    if (error) {
      // The audit log names the email that failed (the password is never kept).
      annotateAudit({
        actorEmail: email.trim().toLowerCase(),
        outcome: 'denied',
        details: { reason: error.message },
      });
      throw new BadRequestException(error.message);
    }

    const session = data.session;
    annotateAudit({
      actorUserId: data.user?.id ?? null,
      actorEmail: data.user?.email?.toLowerCase() ?? email.trim().toLowerCase(),
      actorIsStaff: hasStaffRole(data.user?.app_metadata),
      sessionId: session ? sessionIdOf(session.access_token) : null,
    });

    if (!session || !session.access_token) {
      throw new BadRequestException('Failed to obtain access token');
    }

    if (!session.expires_at) {
      throw new BadRequestException('Failed to obtain token expiration');
    }

    const result = {
      accessToken: session.access_token,
      // Lets the web app keep the session going past the access token's
      // lifetime (it stores it in an httpOnly cookie and refreshes with
      // Supabase Auth). Single-use: Supabase rotates it on every refresh.
      refreshToken: session.refresh_token,
      token_type: session.token_type,
      expires_in_seconds: session.expires_in,
      expires_at: session.expires_at,
      expires_at_datetime: new Date(session.expires_at * 1000),
    };

    return {
      message: 'Login successful.',
      result,
    };
  }
  async getUserProfile(user: AuthenticatedUser) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;
    const { data, error } = (await client
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single()) as QueryResult<ProfileRow>;

    if (error) {
      throw new BadRequestException('Failed to fetch user profile');
    }

    return data;
  }

  async updateUserProfile(
    updateDto: UpdateUserProfileDto,
    user: AuthenticatedUser,
  ) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const normalized: UpdateUserProfileDto = {};
    if (updateDto.full_name !== undefined) {
      normalized.full_name = updateDto.full_name?.trim() || null;
    }
    if (updateDto.username !== undefined) {
      normalized.username = updateDto.username?.trim() || null;
    }
    if (updateDto.website !== undefined) {
      normalized.website = updateDto.website?.trim() || null;
    }
    if (updateDto.employer !== undefined) {
      normalized.employer = updateDto.employer?.trim() || null;
    }
    if (updateDto.phone_number !== undefined) {
      normalized.phone_number = updateDto.phone_number?.trim() || null;
    }

    if (Object.keys(normalized).length === 0) {
      throw new BadRequestException('No profile fields provided to update');
    }

    // Defensive pre-check: username must be unique across all profiles.
    if (
      typeof normalized.username === 'string' &&
      normalized.username.length > 0
    ) {
      const { data: existing, error: lookupError } = (await client
        .from('profiles')
        .select('id')
        .eq('username', normalized.username)
        .neq('id', userId)
        .limit(1)
        .maybeSingle()) as QueryResult<Pick<ProfileRow, 'id'>>;

      if (lookupError) {
        throw new InternalServerErrorException(
          'Failed to verify username availability',
        );
      }

      if (existing) {
        throw new ConflictException('Username is already taken');
      }
    }

    const { data, error } = (await client
      .from('profiles')
      .update(normalized)
      .eq('id', userId)
      .select('*')
      .single()) as QueryResult<ProfileRow>;

    if (error) {
      // Postgres unique-violation, in case the DB has a constraint we bypassed above.
      if (error.code === '23505') {
        throw new ConflictException('Username is already taken');
      }
      throw new InternalServerErrorException('Failed to update user profile');
    }

    return data;
  }

  /**
   * Start a verified email change. Uses the USER's own access token against the
   * GoTrue REST endpoint so Supabase runs its secure email-change flow and emails
   * a confirmation link; the change only lands once the user confirms (verified by
   * the CropWatch /auth/confirm route). profiles.email is synced by the
   * on_auth_user_email_updated DB trigger after confirmation.
   */
  async updateEmail(
    authHeader: string | undefined,
    newEmail: string,
    user: AuthenticatedUser,
  ) {
    // GoTrue needs the caller's own bearer token (see fetch below), so this
    // is the one place the raw Authorization header is still parsed.
    const accessToken = this.readBearerToken(authHeader);

    // Corporate CropWatch accounts are locked to their email of record.
    const currentEmail = user.email ?? '';
    if (
      RESTRICTED_EMAIL_CHANGE_DOMAINS.some((domain) =>
        currentEmail.endsWith(domain),
      )
    ) {
      throw new ForbiddenException(
        'CropWatch email addresses (cropwatch.io / cropwatch.co.jp) cannot change their email.',
      );
    }

    const email = newEmail?.trim() ?? '';
    if (!email || !email.includes('@')) {
      throw new BadRequestException('A valid email address is required');
    }

    const url = this.configService.get<string>('PRIVATE_SUPABASE_URL');
    const anonKey = this.configService.get<string>('PRIVATE_SUPABASE_ANON_KEY');
    if (!url || !anonKey) {
      throw new InternalServerErrorException('Supabase is not configured');
    }

    // supabase-js updateUser() needs a persisted session; we only hold the
    // access token, so call GoTrue's PUT /user directly with the user's bearer.
    const response = await fetch(`${url}/auth/v1/user`, {
      method: 'PUT',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email }),
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        msg?: string;
        error_description?: string;
        message?: string;
      };
      const message =
        payload.msg ||
        payload.error_description ||
        payload.message ||
        'Failed to start email change';
      if (response.status === 401) {
        throw new UnauthorizedException(message);
      }
      if (response.status === 400 || response.status === 422) {
        throw new BadRequestException(message);
      }
      throw new InternalServerErrorException(message);
    }

    return {
      pending: true,
      message:
        'Confirmation email sent. Check your inbox to complete the change.',
    };
  }

  /** Read the caller's preferences, creating an empty row on first access. */
  async getPreferences(user: AuthenticatedUser) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const { data, error } = (await client
      .from('profile_preferences')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle()) as QueryResult<PreferencesRow>;
    if (error) {
      throw new InternalServerErrorException('Failed to read preferences');
    }
    if (data) {
      return data;
    }

    const { data: inserted, error: insertError } = (await client
      .from('profile_preferences')
      .upsert(
        { user_id: userId },
        { onConflict: 'user_id', ignoreDuplicates: false },
      )
      .select('*')
      .single()) as QueryResult<PreferencesRow>;
    if (insertError || !inserted) {
      throw new InternalServerErrorException('Failed to create preferences');
    }
    return inserted;
  }

  /** Patch the caller's preferences (get-or-create + merge in a single upsert). */
  async updatePreferences(
    updateDto: UpdatePreferencesDto,
    user: AuthenticatedUser,
  ) {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const patch: UpdatePreferencesDto = {};
    for (const key of PREFERENCE_KEYS) {
      if (updateDto[key] !== undefined) {
        const value = updateDto[key];
        patch[key] =
          typeof value === 'string' && value.trim() === '' ? null : value;
      }
    }

    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('No preference fields provided to update');
    }

    const { data, error } = (await client
      .from('profile_preferences')
      .upsert(
        { user_id: userId, ...patch, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      )
      .select('*')
      .single()) as QueryResult<PreferencesRow>;

    if (error) {
      throw new InternalServerErrorException('Failed to update preferences');
    }

    return data;
  }

  /**
   * The currently effective version row per document kind: the highest
   * version in legal_document_versions whose effective_at has passed. Rows
   * with a future effective_at are scheduled updates — invisible here until
   * their moment arrives, at which point the re-accept gate activates on its
   * own (several kinds sharing one effective_at gate together).
   */
  private async getEffectiveLegalDocuments(): Promise<LegalVersionRow[]> {
    const client = this.supabaseService.getClient();

    const { data: versions, error } = (await client
      .from('legal_document_versions')
      .select('*')
      .lte('effective_at', new Date().toISOString())
      .order('kind')
      .order('version', { ascending: false })) as {
      data: LegalVersionRow[] | null;
      error: PostgrestError | null;
    };
    if (error || !versions) {
      throw new InternalServerErrorException('Failed to read legal documents');
    }

    // Sorted kind ASC, version DESC — the first row of each kind is current.
    const current: LegalVersionRow[] = [];
    for (const row of versions) {
      if (
        current.length === 0 ||
        current[current.length - 1].kind !== row.kind
      ) {
        current.push(row);
      }
    }
    return current;
  }

  /**
   * Which legal documents (ToS / EULA / privacy) the caller still has to
   * accept: their latest recorded acceptance per document vs. the currently
   * effective version in legal_document_versions.
   */
  async getLegalStatus(user: AuthenticatedUser): Promise<LegalStatus> {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const documents = await this.getEffectiveLegalDocuments();

    const { data: acceptances, error: acceptancesError } = (await client
      .from('profile_legal_acceptances')
      .select('kind, version, accepted_at')
      .eq('user_id', userId)) as {
      data:
        | Pick<LegalAcceptanceRow, 'kind' | 'version' | 'accepted_at'>[]
        | null;
      error: PostgrestError | null;
    };
    if (acceptancesError) {
      throw new InternalServerErrorException(
        'Failed to read legal acceptances',
      );
    }

    const documentStatuses: LegalDocumentStatus[] = documents.map((doc) => {
      let acceptedVersion: number | null = null;
      let acceptedAt: string | null = null;
      for (const acceptance of acceptances ?? []) {
        if (
          acceptance.kind === doc.kind &&
          (acceptedVersion === null || acceptance.version > acceptedVersion)
        ) {
          acceptedVersion = acceptance.version;
          acceptedAt = acceptance.accepted_at;
        }
      }
      return {
        kind: doc.kind,
        current_version: doc.version,
        url: doc.url,
        effective_at: doc.effective_at,
        accepted_version: acceptedVersion,
        accepted_at: acceptedAt,
        needs_acceptance:
          acceptedVersion === null || acceptedVersion < doc.version,
      };
    });

    return {
      needs_acceptance: documentStatuses.some((doc) => doc.needs_acceptance),
      documents: documentStatuses,
    };
  }

  /**
   * Record the caller's acceptance of the CURRENT version of each requested
   * document. Versions are stamped server-side; re-accepting an already
   * accepted version is a no-op that preserves the original accepted_at.
   */
  async acceptLegal(
    dto: AcceptLegalDto,
    user: AuthenticatedUser,
  ): Promise<LegalStatus> {
    const client = this.supabaseService.getClient();
    const userId = user.sub;
    const kinds: string[] = [...new Set(dto.kinds)];

    const documents = (await this.getEffectiveLegalDocuments()).filter((doc) =>
      kinds.includes(doc.kind),
    );
    if (documents.length !== kinds.length) {
      throw new BadRequestException('Unknown legal document kind');
    }

    const { error: upsertError } = await client
      .from('profile_legal_acceptances')
      .upsert(
        documents.map((doc) => ({
          user_id: userId,
          kind: doc.kind,
          version: doc.version,
        })),
        { onConflict: 'user_id,kind,version', ignoreDuplicates: true },
      );
    if (upsertError) {
      throw new InternalServerErrorException(
        'Failed to record legal acceptance',
      );
    }

    return this.getLegalStatus(user);
  }

  /**
   * Whether the caller should see the "What's New" dialog: the currently
   * published announcement release (whats_new flag row) vs. the release the
   * user last dismissed. The release-note content ships inside the app; this
   * only decides activation.
   */
  async getWhatsNewStatus(user: AuthenticatedUser): Promise<WhatsNewStatus> {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const { data: flag, error: flagError } = (await client
      .from('whats_new')
      .select('current_release')
      .eq('key', 'app')
      .maybeSingle()) as QueryResult<Pick<WhatsNewRow, 'current_release'>>;
    if (flagError) {
      throw new InternalServerErrorException(
        'Failed to read whats-new release',
      );
    }

    const { data: seen, error: seenError } = (await client
      .from('profile_whats_new_seen')
      .select('release')
      .eq('user_id', userId)
      .maybeSingle()) as QueryResult<Pick<WhatsNewSeenRow, 'release'>>;
    if (seenError) {
      throw new InternalServerErrorException(
        'Failed to read whats-new seen state',
      );
    }

    const currentRelease = flag?.current_release ?? 0;
    const seenRelease = seen?.release ?? null;
    return {
      current_release: currentRelease,
      seen_release: seenRelease,
      show: currentRelease > (seenRelease ?? 0),
    };
  }

  /**
   * Record that the caller has seen the CURRENT announcement release. The
   * release is stamped server-side; the client sends nothing.
   */
  async markWhatsNewSeen(user: AuthenticatedUser): Promise<WhatsNewStatus> {
    const client = this.supabaseService.getClient();
    const userId = user.sub;

    const { data: flag, error: flagError } = (await client
      .from('whats_new')
      .select('current_release')
      .eq('key', 'app')
      .maybeSingle()) as QueryResult<Pick<WhatsNewRow, 'current_release'>>;
    if (flagError) {
      throw new InternalServerErrorException(
        'Failed to read whats-new release',
      );
    }

    const { error: upsertError } = await client
      .from('profile_whats_new_seen')
      .upsert(
        {
          user_id: userId,
          release: flag?.current_release ?? 0,
          seen_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      );
    if (upsertError) {
      throw new InternalServerErrorException(
        'Failed to record whats-new seen state',
      );
    }

    return this.getWhatsNewStatus(user);
  }

  /**
   * Ends the caller's session (this device only: other devices stay signed in).
   * A token that is already invalid counts as signed out.
   */
  async logout(authHeader: string | undefined): Promise<void> {
    const accessToken = this.readBearerToken(authHeader);
    const { error } = await this.supabaseService
      .getAdminClient()
      .auth.admin.signOut(accessToken, 'local');
    if (error && error.status !== 401 && error.status !== 404) {
      throw new InternalServerErrorException('Failed to sign out');
    }
  }

  private readBearerToken(authHeader: string | undefined): string {
    const rawHeader = authHeader?.trim() ?? '';
    const [scheme, token] = rawHeader.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new UnauthorizedException('Missing bearer token');
    }
    return token;
  }
}
