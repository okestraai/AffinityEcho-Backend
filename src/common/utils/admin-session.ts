// The admin area locks after the admin session timeout with no admin activity, while the member
// sign-in carries on. A fresh sign-in or an emailed code opens it again.
import { ForbiddenException } from '@nestjs/common';
import { getPool } from '../../database/pg-client';
import logger from './logger.util';

export const ADMIN_ROLES = ['admin', 'super_admin'];
export const ADMIN_LOCKED_CODE = 'ADMIN_LOCKED';
export const DEFAULT_ADMIN_TIMEOUT_MINUTES = 60;
const SETTING_CACHE_MS = 60_000;
const TOUCH_EVERY_MS = 60_000;

export const isAdminRole = (role: unknown): boolean =>
  ADMIN_ROLES.includes(String(role));

// Same bounds as the admin settings page: 5 minutes to a day.
export function timeoutMinutesFrom(value: unknown): number {
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0)
    return DEFAULT_ADMIN_TIMEOUT_MINUTES;
  return Math.min(Math.max(Math.round(minutes), 5), 24 * 60);
}

let cached: { minutes: number; at: number } | null = null;

export function clearAdminTimeoutCache(): void {
  cached = null;
}

export async function adminTimeoutMinutes(): Promise<number> {
  if (cached && Date.now() - cached.at < SETTING_CACHE_MS) return cached.minutes;
  let minutes = cached?.minutes ?? DEFAULT_ADMIN_TIMEOUT_MINUTES;
  try {
    const { rows } = await getPool().query(
      `SELECT value FROM system_settings WHERE key = 'security'`,
    );
    minutes = timeoutMinutesFrom(rows[0]?.value?.session_timeout_minutes);
  } catch (error) {
    logger.warn('Could not read the admin session timeout', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  cached = { minutes, at: Date.now() };
  return minutes;
}

// Open while the last admin use or the last real sign-in (not a token refresh) is within the timeout.
export function isAdminLocked(
  lastActiveAt: string | Date | null | undefined,
  signedInAtSec: number | undefined,
  timeoutMinutes: number,
  now = Date.now(),
): boolean {
  const active = lastActiveAt ? new Date(lastActiveAt).getTime() : 0;
  const signedIn =
    Number.isFinite(signedInAtSec) && signedInAtSec ? signedInAtSec * 1000 : 0;
  const last = Math.max(Number.isFinite(active) ? active : 0, signedIn);
  return !last || now - last > timeoutMinutes * 60_000;
}

const lastTouch = new Map<string, number>();

// Admin use keeps the area open; written at most once a minute per admin.
export function touchAdminSession(userId: string): void {
  const now = Date.now();
  if (now - (lastTouch.get(userId) ?? 0) < TOUCH_EVERY_MS) return;
  lastTouch.set(userId, now);
  try {
    getPool()
      .query(`UPDATE user_profiles SET admin_active_at = now() WHERE id = $1`, [
        userId,
      ])
      .catch((error: unknown) =>
        logger.warn('Could not record admin activity', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
  } catch {
    // No database in this context.
  }
}

export async function setAdminSession(
  userId: string,
  open: boolean,
): Promise<void> {
  lastTouch.delete(userId);
  await getPool().query(
    `UPDATE user_profiles SET admin_active_at = ${open ? 'now()' : 'NULL'} WHERE id = $1`,
    [userId],
  );
}

// Called by the admin guards once the role check has passed. The JWT strategy sets adminLocked
// for admins only; requests that didn't come through it (and tests) are left to the role check.
export function assertAdminUnlocked(user: {
  userId?: string;
  adminLocked?: boolean;
}): void {
  if (user?.adminLocked === true) {
    throw new ForbiddenException({
      statusCode: 403,
      code: ADMIN_LOCKED_CODE,
      message: 'The admin area is locked. Confirm it’s you to open it again.',
    });
  }
  if (user?.adminLocked === false && user.userId)
    touchAdminSession(user.userId);
}
