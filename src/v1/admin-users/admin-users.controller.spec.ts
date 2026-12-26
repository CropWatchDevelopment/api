import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { JwtAuthGuard } from '../auth/guards/jwt.auth.guard';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

describe('AdminUsersController', () => {
  const listUsers = jest.fn();
  let isStaff: boolean;
  let app: INestApplication<App>;

  beforeEach(async () => {
    listUsers.mockReset().mockResolvedValue([{ userId: 'ada' }]);
    const module = await Test.createTestingModule({
      controllers: [AdminUsersController],
      providers: [{ provide: AdminUsersService, useValue: { listUsers } }],
    })
      // Signs the caller in. StaffGuard, which decides, is the real one.
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<{ user: unknown }>().user = {
            sub: 'user-1',
            isStaff,
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(() => app.close());

  it('lists the accounts for staff', async () => {
    isStaff = true;

    await request(app.getHttpServer())
      .get('/admin/users')
      .expect(200, [{ userId: 'ada' }]);
  });

  it('refuses other users, without reading anything', async () => {
    isStaff = false;

    await request(app.getHttpServer()).get('/admin/users').expect(403);

    expect(listUsers).not.toHaveBeenCalled();
  });
});
