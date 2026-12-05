import { ForbiddenException } from '@nestjs/common';
import { getPool } from '../../database/pg-client';
import {
  ADMIN_LOCKED_CODE,
  adminTimeoutMinutes,
  assertAdminUnlocked,
  clearAdminTimeoutCache,
  isAdminLocked,
  setAdminSession,
  timeoutMinutesFrom,
} from '../../common/utils/admin-session';
import { AdminGuard } from '../../common/guards/admin.guard';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import { JwtStrategy } from '../../modules/auth/strategies/jwt.strategy';
import { supabaseAdmin } from '../../database/supabase.client';
import { createMockQueryChain } from '../helpers/mock-supabase';

jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));
jest.mock('../../database/supabase.client', () => ({ supabaseAdmin: jest.fn() }));
jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const query = jest.fn();
const MIN = 60_000;

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  (getPool as jest.Mock).mockReturnValue({ query });
  clearAdminTimeoutCache();
});

describe('isAdminLocked', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  it('is open within the timeout of the last admin use', () => {
    expect(isAdminLocked(new Date(now - 30 * MIN), undefined, 60, now)).toBe(false);
    expect(isAdminLocked(new Date(now - 61 * MIN), undefined, 60, now)).toBe(true);
  });
  it('counts a real sign-in as use', () => {
    expect(isAdminLocked(null, (now - 10 * MIN) / 1000, 60, now)).toBe(false);
    expect(isAdminLocked(new Date(now - 2 * 60 * MIN), (now - 10 * MIN) / 1000, 60, now)).toBe(false);
  });
  it('is locked with no use and no sign-in time', () => {
    expect(isAdminLocked(null, undefined, 60, now)).toBe(true);
  });
});

describe('timeout setting', () => {
  it('keeps the setting between 5 minutes and a day', () => {
    expect(timeoutMinutesFrom(undefined)).toBe(60);
    expect(timeoutMinutesFrom(1)).toBe(5);
    expect(timeoutMinutesFrom(99999)).toBe(1440);
    expect(timeoutMinutesFrom('90')).toBe(90);
  });
  it('reads the security setting and caches it', async () => {
    query.mockResolvedValue({ rows: [{ value: { session_timeout_minutes: 15 } }] });
    expect(await adminTimeoutMinutes()).toBe(15);
    expect(await adminTimeoutMinutes()).toBe(15);
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('falls back to an hour when the setting cannot be read', async () => {
    query.mockRejectedValue(new Error('down'));
    expect(await adminTimeoutMinutes()).toBe(60);
  });
});

describe('admin guards', () => {
  const ctx = (user: any) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;

  it('refuse a locked admin with the ADMIN_LOCKED code', () => {
    const user = { userId: 'a1', role: 'admin', adminLocked: true };
    for (const guard of [new AdminGuard(), new SuperAdminGuard()]) {
      if (guard instanceof SuperAdminGuard) user.role = 'super_admin';
      try {
        guard.canActivate(ctx(user));
        throw new Error('expected a refusal');
      } catch (e) {
        expect(e).toBeInstanceOf(ForbiddenException);
        expect((e as ForbiddenException).getResponse()).toMatchObject({ code: ADMIN_LOCKED_CODE });
      }
    }
  });

  it('let an open admin in and record the use at most once a minute', () => {
    const guard = new AdminGuard();
    expect(guard.canActivate(ctx({ userId: 'a2', role: 'admin', adminLocked: false }))).toBe(true);
    expect(guard.canActivate(ctx({ userId: 'a2', role: 'admin', adminLocked: false }))).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/admin_active_at = now\(\)/);
  });

  it('do not touch anything when the strategy gave no lock state', () => {
    assertAdminUnlocked({ userId: 'a3' });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('setAdminSession', () => {
  it('opens and locks', async () => {
    await setAdminSession('a1', true);
    await setAdminSession('a1', false);
    expect(query.mock.calls[0][0]).toMatch(/now\(\)/);
    expect(query.mock.calls[1][0]).toMatch(/NULL/);
  });
});

describe('JwtStrategy admin lock', () => {
  const from = jest.fn();
  const row = (extra: Record<string, unknown>) =>
    createMockQueryChain({
      data: {
        id: 'u1', email: 'a@example.test', username: 'qa', privacy_level: 'anonymous',
        has_completed_onboarding: true, role: 'user', is_suspended: false, is_deleted: false, ...extra,
      },
      error: null,
    });
  let strategy: JwtStrategy;
  beforeEach(() => {
    from.mockReset();
    (supabaseAdmin as jest.Mock).mockReturnValue({ from });
    strategy = new JwtStrategy({ get: () => 'secret' } as any);
  });

  it('leaves members without a lock state', async () => {
    from.mockReturnValue(row({}));
    expect((await strategy.validate({ sub: 'u1' })).adminLocked).toBeUndefined();
  });

  it('locks an admin with no recent admin use or sign-in', async () => {
    from.mockReturnValue(row({ role: 'admin', admin_active_at: new Date(Date.now() - 3 * 60 * MIN).toISOString() }));
    expect((await strategy.validate({ sub: 'u1' })).adminLocked).toBe(true);
  });

  it('keeps it open after a recent sign-in', async () => {
    from.mockReturnValue(row({ role: 'super_admin', admin_active_at: null }));
    const user = await strategy.validate({ sub: 'u1', sat: Math.floor(Date.now() / 1000) - 60 });
    expect(user.adminLocked).toBe(false);
  });
});
