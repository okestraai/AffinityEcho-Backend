// jwt.strategy.ts
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import {
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../../database/supabase.client';
import logger from '../../../common/utils/logger.util';
import { MSG } from '../../../common/constants/messages';
import {
  adminTimeoutMinutes,
  isAdminLocked,
  isAdminRole,
} from '../../../common/utils/admin-session';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private admin;

  constructor(private configService: ConfigService) {
    const jwtSecret = configService.get<string>('JWT_SECRET');

    if (!jwtSecret) {
      throw new Error('JWT_SECRET is not defined in environment variables');
    }

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtSecret,
    });

    this.admin = supabaseAdmin(configService);
  }

  async validate(payload: any) {
    const { data: user, error } = await this.admin
      .from('user_profiles')
      .select(
        'id, username, email, privacy_level, has_completed_onboarding, role, is_suspended, is_deleted, admin_active_at',
      )
      .eq('id', payload.sub)
      .maybeSingle();

    // A failed lookup never falls back to the token's own claims.
    if (error) {
      logger.error('JWT validation could not read the user', {
        userId: payload.sub,
        error: error.message,
      });
      throw new ServiceUnavailableException(
        'Sign-in check is unavailable, please try again',
      );
    }
    if (!user || user.is_deleted) {
      throw new UnauthorizedException(MSG.AUTH.ACCOUNT_NOT_EXISTS);
    }
    if (user.is_suspended) {
      throw new UnauthorizedException(MSG.AUTH.ACCOUNT_SUSPENDED);
    }

    // Admins only: whether the admin area has locked for lack of use (the member sign-in is unaffected).
    const adminLocked = isAdminRole(user.role)
      ? isAdminLocked(
          user.admin_active_at,
          payload.sat,
          await adminTimeoutMinutes(),
        )
      : undefined;

    return {
      ...payload,
      adminLocked,
      userId: user.id,
      email: user.email,
      username: user.username,
      privacyLevel: user.privacy_level,
      hasCompletedOnboarding: user.has_completed_onboarding,
      role: user.role ?? 'user',
      isSuspended: false,
    };
  }
}
