import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { validate } from 'class-validator';
import { AuthService } from './auth.service';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { SupabaseService } from '../../supabase/supabase.service';
import { runWithRequestContext } from '../audit/request-context';
import { fakeRequestContext } from '../audit/audit.testing';

describe('AuthService', () => {
  let service: AuthService;

  const mockSignIn = jest.fn();
  const mockSignOut = jest.fn();

  const mockClient = {
    auth: {
      signInWithPassword: mockSignIn,
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: SupabaseService,
          useValue: {
            getAuthClient: jest.fn().mockReturnValue(mockClient),
            getClient: jest.fn(),
            getAdminClient: jest
              .fn()
              .mockReturnValue({ auth: { admin: { signOut: mockSignOut } } }),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('updatePreferences', () => {
    it('saves the language and leaves the other preferences out', async () => {
      const single = jest
        .fn()
        .mockResolvedValue({ data: { language: 'vi' }, error: null });
      const upsert = jest.fn(() => ({ select: () => ({ single }) }));
      const from = jest.fn(() => ({ upsert }));
      jest
        .spyOn(service['supabaseService'], 'getClient')
        .mockReturnValue({ from } as never);

      await expect(
        service.updatePreferences({ language: 'vi' }, { sub: 'u1' } as never),
      ).resolves.toEqual({ language: 'vi' });
      expect(from).toHaveBeenCalledWith('profile_preferences');
      expect(upsert).toHaveBeenCalledWith(
        {
          user_id: 'u1',
          language: 'vi',
          updated_at: expect.any(String) as string,
        },
        { onConflict: 'user_id' },
      );
    });

    it.each(['ja', 'en', 'es', 'vi', null])('accepts %s', async (language) => {
      const dto = Object.assign(new UpdatePreferencesDto(), { language });
      expect(await validate(dto)).toEqual([]);
    });

    it('refuses a language the app does not have', async () => {
      const dto = Object.assign(new UpdatePreferencesDto(), { language: 'fr' });
      expect(await validate(dto)).toHaveLength(1);
    });
  });

  describe('loginWithPassword', () => {
    it('should throw BadRequestException if the email is invalid', async () => {
      await expect(
        service.loginWithPassword('not-an-email', 'StrongPassword123!'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException if the password is missing', async () => {
      await expect(
        service.loginWithPassword('john@example.com', ''),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException if supabase signInWithPassword returns error', async () => {
      mockSignIn.mockResolvedValue({
        data: { session: null },
        error: { message: 'Invalid login credentials' },
      });

      await expect(
        service.loginWithPassword('john@example.com', 'StrongPassword123!'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should return login metadata when sign in succeeds', async () => {
      mockSignIn.mockResolvedValue({
        data: {
          session: {
            access_token: 'token-abc',
            refresh_token: 'refresh-abc',
            token_type: 'bearer',
            expires_in: 3600,
            expires_at: 1700000000,
          },
        },
        error: null,
      });

      const result = await service.loginWithPassword(
        'john@example.com',
        'StrongPassword123!',
      );

      expect(mockSignIn).toHaveBeenCalledWith({
        email: 'john@example.com',
        password: 'StrongPassword123!',
      });
      expect(result.message).toBe('Login successful.');
      expect(result.result.accessToken).toBe('token-abc');
      expect(result.result.refreshToken).toBe('refresh-abc');
    });

    it('names the person and session in the audit event', async () => {
      const payload = Buffer.from(
        JSON.stringify({ session_id: 'c0ffee00-0000-4000-8000-000000000001' }),
      ).toString('base64url');
      mockSignIn.mockResolvedValue({
        data: {
          user: { id: 'user-1', email: 'Op@Farm.jp' },
          session: {
            access_token: `h.${payload}.s`,
            refresh_token: 'r',
            token_type: 'bearer',
            expires_in: 3600,
            expires_at: 1700000000,
          },
        },
        error: null,
      });
      const context = fakeRequestContext();
      await runWithRequestContext(context, () =>
        service.loginWithPassword('op@farm.jp', 'StrongPassword123!'),
      );
      expect(context.annotation).toMatchObject({
        actorUserId: 'user-1',
        actorEmail: 'op@farm.jp',
        actorIsStaff: false,
        sessionId: 'c0ffee00-0000-4000-8000-000000000001',
      });
    });

    it('records a login as staff only for the staff role', async () => {
      const loginAs = async (app_metadata: Record<string, unknown>) => {
        mockSignIn.mockResolvedValue({
          data: {
            user: { id: 'user-1', email: 'ops@cropwatch.io', app_metadata },
            session: { access_token: 't', expires_in: 3600, expires_at: 1 },
          },
          error: null,
        });
        const context = fakeRequestContext();
        await runWithRequestContext(context, () =>
          service.loginWithPassword('ops@cropwatch.io', 'StrongPassword123!'),
        );
        return context.annotation.actorIsStaff;
      };
      await expect(loginAs({ role: 'staff' })).resolves.toBe(true);
      await expect(loginAs({ provider: 'email' })).resolves.toBe(false);
    });

    it('records a failed login as denied with the email tried', async () => {
      mockSignIn.mockResolvedValue({
        data: { session: null },
        error: { message: 'Invalid login credentials' },
      });
      const context = fakeRequestContext();
      await expect(
        runWithRequestContext(context, () =>
          service.loginWithPassword(' Who@Example.com ', 'wrong'),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(context.annotation).toMatchObject({
        actorEmail: 'who@example.com',
        outcome: 'denied',
        details: { reason: 'Invalid login credentials' },
      });
    });
  });

  describe('logout', () => {
    it('signs out this session only', async () => {
      mockSignOut.mockResolvedValue({ error: null });
      await service.logout('Bearer token-abc');
      expect(mockSignOut).toHaveBeenCalledWith('token-abc', 'local');
    });

    it('treats an already invalid token as signed out', async () => {
      mockSignOut.mockResolvedValue({ error: { status: 401, message: 'x' } });
      await expect(service.logout('Bearer token-abc')).resolves.toBeUndefined();
    });

    it('rejects a missing token and reports other failures', async () => {
      await expect(service.logout(undefined)).rejects.toThrow(
        'Missing bearer token',
      );
      mockSignOut.mockResolvedValue({
        error: { status: 500, message: 'down' },
      });
      await expect(service.logout('Bearer t')).rejects.toThrow(
        'Failed to sign out',
      );
    });
  });
});
