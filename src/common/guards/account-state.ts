import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { MSG } from '../constants/messages';

// Refuses a token whose account is suspended, deleted or gone. A lookup failure is a 503, never a pass.
export async function assertActiveAccount(admin: any, userId: string) {
  const { data, error } = await admin
    .from('user_profiles')
    .select('id, is_suspended, is_deleted')
    .eq('id', userId)
    .maybeSingle();
  if (error) {
    throw new ServiceUnavailableException(
      'Sign-in check is unavailable, please try again',
    );
  }
  if (!data || data.is_deleted) {
    throw new UnauthorizedException(MSG.AUTH.ACCOUNT_NOT_EXISTS);
  }
  if (data.is_suspended) {
    throw new UnauthorizedException(MSG.AUTH.ACCOUNT_SUSPENDED);
  }
}
