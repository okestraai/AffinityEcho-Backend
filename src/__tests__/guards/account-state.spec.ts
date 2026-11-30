import {
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { assertActiveAccount } from '../../common/guards/account-state';
import { JwtAuthGuard } from '../../modules/auth/guards/jwt-auth.guard';
import { createMockQueryChain } from '../helpers/mock-supabase';

const adminWith = (result: any) => ({ from: () => createMockQueryChain(result) });

describe('assertActiveAccount', () => {
  it('lets an active member through', async () => {
    await expect(
      assertActiveAccount(adminWith({ data: { id: 'u1' }, error: null }), 'u1'),
    ).resolves.toBeUndefined();
  });

  it.each([
    [{ data: { id: 'u1', is_suspended: true }, error: null }, UnauthorizedException],
    [{ data: { id: 'u1', is_deleted: true }, error: null }, UnauthorizedException],
    [{ data: null, error: null }, UnauthorizedException],
    [{ data: null, error: { message: 'down' } }, ServiceUnavailableException],
  ])('refuses %j', async (result, kind) => {
    await expect(assertActiveAccount(adminWith(result), 'u1')).rejects.toThrow(kind);
  });
});

describe('JwtAuthGuard.handleRequest', () => {
  it('keeps the strategy answer instead of a generic 401', () => {
    const guard = new JwtAuthGuard();
    const err = new ServiceUnavailableException('down');
    expect(() => guard.handleRequest(err, null, null)).toThrow(HttpException);
    try {
      guard.handleRequest(err, null, null);
    } catch (e: any) {
      expect(e.getStatus()).toBe(503);
    }
  });
});
