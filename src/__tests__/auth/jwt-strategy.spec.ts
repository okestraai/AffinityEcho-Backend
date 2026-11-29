import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtStrategy } from '../../modules/auth/strategies/jwt.strategy';
import { supabaseAdmin } from '../../database/supabase.client';
import { createMockQueryChain } from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({
  supabaseAdmin: jest.fn(),
}));
jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('JwtStrategy.validate', () => {
  const from = jest.fn();
  const config: any = { get: () => 'test-secret' };
  let strategy: JwtStrategy;

  beforeEach(() => {
    from.mockReset();
    (supabaseAdmin as jest.Mock).mockReturnValue({ from });
    strategy = new JwtStrategy(config);
  });

  const userRow = (extra: Record<string, unknown> = {}) =>
    createMockQueryChain({
      data: {
        id: 'u1',
        email: 'a@example.test',
        username: 'qa',
        privacy_level: 'anonymous',
        has_completed_onboarding: true,
        role: 'user',
        is_suspended: false,
        is_deleted: false,
        ...extra,
      },
      error: null,
    });

  it('accepts an active member', async () => {
    from.mockReturnValue(userRow());
    const user = await strategy.validate({ sub: 'u1' });
    expect(user.userId).toBe('u1');
    expect(user.role).toBe('user');
  });

  it('refuses a suspended member', async () => {
    from.mockReturnValue(userRow({ is_suspended: true }));
    await expect(strategy.validate({ sub: 'u1' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('refuses a deleted member', async () => {
    from.mockReturnValue(userRow({ is_deleted: true }));
    await expect(strategy.validate({ sub: 'u1' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('refuses a token for an unknown member and never creates a profile', async () => {
    from.mockReturnValue(createMockQueryChain({ data: null, error: null }));
    await expect(strategy.validate({ sub: 'ghost' })).rejects.toThrow(
      UnauthorizedException,
    );
    expect(from).toHaveBeenCalledTimes(1);
  });

  it('answers 503 instead of trusting the token when the lookup fails', async () => {
    from.mockReturnValue(
      createMockQueryChain({ data: null, error: { message: 'db down' } }),
    );
    await expect(
      strategy.validate({ sub: 'u1', role: 'super_admin' }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('takes the role from the database, not the token', async () => {
    from.mockReturnValue(userRow());
    const user = await strategy.validate({ sub: 'u1', role: 'super_admin' });
    expect(user.role).toBe('user');
  });
});
