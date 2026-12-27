import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';

/**
 * Builds the complete application, as main.ts does. Specs of single services
 * use stand-ins, so only this one notices a module that does not export what
 * another one needs: that stops the whole API from starting.
 */
describe('AppModule', () => {
  const env = process.env;

  beforeAll(() => {
    // Placeholders: they win over a local .env, and nothing connects anyway.
    process.env = {
      ...env,
      PRIVATE_SUPABASE_URL: 'http://127.0.0.1:1',
      PRIVATE_SUPABASE_ANON_KEY: 'placeholder',
      PRIVATE_SUPABASE_SERVICE_ROLE_KEY: 'placeholder',
      PRIVATE_SUPABASE_JWT_SECRET: 'placeholder',
      STRIPE_SECRET_KEY: 'placeholder',
      PRIVATE_TTI_BASE_URL: 'http://127.0.0.1:1',
      PRIVATE_TTI_API_KEY: 'placeholder',
      SMTP_HOST: '127.0.0.1',
    };
  });

  afterAll(() => {
    process.env = env;
  });

  it('starts with every dependency in place', async () => {
    const app = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    expect(app).toBeDefined();
    await app.close();
  }, 30_000);
});
