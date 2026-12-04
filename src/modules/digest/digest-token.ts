import { createHmac, timingSafeEqual } from 'crypto';

// Unsubscribe links carry a signed user id, so they work without signing in
// and can't be forged for someone else.
const PURPOSE = 'digest-unsubscribe';

function signature(userId: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${PURPOSE}:${userId}`)
    .digest('base64url');
}

export function digestUnsubscribeToken(userId: string, secret: string): string {
  return `${Buffer.from(userId).toString('base64url')}.${signature(userId, secret)}`;
}

export function readDigestUnsubscribeToken(
  token: string | undefined,
  secret: string,
): string | null {
  if (!token || typeof token !== 'string' || !secret) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const userId = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!/^[0-9a-f-]{36}$/i.test(userId)) return null;
  const expected = Buffer.from(signature(userId, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return null;
  return userId;
}
