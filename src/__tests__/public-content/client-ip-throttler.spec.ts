// Public routes are limited per visitor (Cloudflare's IP); every other route keeps req.ip.
import { ClientIpThrottlerGuard } from '../../common/guards/client-ip-throttler.guard';

describe('ClientIpThrottlerGuard', () => {
  const guard = Object.create(ClientIpThrottlerGuard.prototype) as any;
  const req = (url: string) => ({ originalUrl: url, ip: '172.18.0.5', headers: { 'cf-connecting-ip': '203.0.113.9' }, socket: {} });

  it('tracks shared-link visitors by the IP Cloudflare reports', async () => {
    expect(await guard.getTracker(req('/api/v1/public/content/post/abc'))).toBe('203.0.113.9');
    expect(await guard.getTracker(req('/api/v1/public/content/nook/abc/preview'))).toBe('203.0.113.9');
  });

  it('leaves every other route as it was', async () => {
    expect(await guard.getTracker(req('/api/v1/auth/login'))).toBe('172.18.0.5');
    expect(await guard.getTracker(req('/api/v1/feeds?q=/public/content/x'))).toBe('172.18.0.5');
  });

  it('falls back to req.ip without the Cloudflare header', async () => {
    expect(await guard.getTracker({ originalUrl: '/api/v1/public/content/post/a', ip: '10.0.0.1', headers: {}, socket: {} })).toBe('10.0.0.1');
  });
});
