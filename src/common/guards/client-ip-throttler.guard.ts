import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { clientIp } from '../../modules/analytics/analytics-context.util';

// Every request reaches the API through the Cloudflare Tunnel (or the web server, for link previews),
// so req.ip is the same for everyone. The routes anyone can call without signing in are limited per
// visitor instead, by the IP Cloudflare reports. Every other route keeps its current behaviour.
const PER_VISITOR = /^(?:\/api\/v1)?\/public\/content\//;

@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const path = String(req.originalUrl ?? req.url ?? '').split('?')[0];
    if (PER_VISITOR.test(path)) return clientIp(req) ?? req.ip;
    return req.ip;
  }
}
