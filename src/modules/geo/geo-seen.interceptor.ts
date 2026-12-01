import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';
import { supabaseAdmin } from '../../database/supabase.client';
import { RedisService } from '../../common/services/redis.service';
import logger from '../../common/utils/logger.util';

const SEEN_TTL_MS = 6 * 60 * 60 * 1000;

// Remembers the country (never the IP) of each member's latest request, at most every six hours
// or when it changes, so places without a request (sockets) and admins know where they were.
@Injectable()
export class GeoSeenInterceptor implements NestInterceptor {
  private admin;

  constructor(
    config: ConfigService,
    @Optional() private readonly redis?: RedisService,
  ) {
    this.admin = supabaseAdmin(config);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const req = context.switchToHttp().getRequest();
      const userId: string | undefined = req.user?.userId ?? req.user?.sub;
      const country: string | null | undefined = req.geo?.country;
      if (userId && country) void this.remember(userId, country);
    }
    return next.handle();
  }

  private async remember(userId: string, country: string) {
    try {
      const key = `geo:seen:${userId}`;
      if ((await this.redis?.get<string>(key)) === country) return;
      await this.admin
        .from('user_profiles')
        .update({
          last_ip_country: country,
          last_ip_country_at: new Date().toISOString(),
        })
        .eq('id', userId);
      await this.redis?.set(key, country, SEEN_TTL_MS);
    } catch (error: any) {
      logger.warn('Could not record IP country', { error: error?.message });
    }
  }
}
