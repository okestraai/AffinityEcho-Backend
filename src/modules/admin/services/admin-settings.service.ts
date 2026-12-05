import { Injectable, BadRequestException, Optional } from '@nestjs/common';
import { RedisService } from '../../../common/services/redis.service';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../../database/supabase.client';
import { getPool } from '../../../database/pg-client';
import logger from '../../../common/utils/logger.util';
import { AdminUsersService } from './admin-users.service';
import {
  EVENT_DEFAULTS,
  STORAGE_DEFAULTS,
  checkEventSettings,
  checkStorageSettings,
  clearEventSettingsCache,
} from '../../events/event-settings';
import { coverBucketStatus } from '../../events/cover-bucket';
import {
  GEOFENCE_DEFAULTS,
  checkGeofenceSettings,
  clearGeofenceSettingsCache,
} from '../../geo/geofence-settings';
import {
  AGENTS_DEFAULTS,
  checkAgentsSettings,
  clearAgentsSettingsCache,
} from '../../agents/agents-settings';
import { clearAdminTimeoutCache } from '../../../common/utils/admin-session';

const VALID_KEYS = [
  'general',
  'security',
  'notifications',
  'moderation',
  'events',
  'storage',
  'geofence',
  'agents',
] as const;
type SettingKey = (typeof VALID_KEYS)[number];

@Injectable()
export class AdminSettingsService {
  private admin;

  constructor(
    private config: ConfigService,
    private adminUsers: AdminUsersService,
    @Optional() private redis?: RedisService,
  ) {
    this.admin = supabaseAdmin(config);
  }

  async getSettings() {
    const { data, error } = await this.admin
      .from('system_settings')
      .select('key, value, updated_by, updated_at')
      .in('key', [...VALID_KEYS]);

    if (error) throw new BadRequestException(error.message);

    const settings: Record<string, any> = {
      events: { ...EVENT_DEFAULTS },
      storage: { ...STORAGE_DEFAULTS },
      geofence: { ...GEOFENCE_DEFAULTS, rules: [] },
      agents: structuredClone(AGENTS_DEFAULTS),
    };
    for (const row of data ?? []) {
      settings[row.key] =
        row.key === 'events' ||
        row.key === 'storage' ||
        row.key === 'geofence' ||
        row.key === 'agents'
          ? { ...settings[row.key], ...row.value }
          : row.value;
    }
    // Read only: set on the server, shown so admins know whether the bucket can be chosen.
    settings.storage_status = coverBucketStatus(this.config);

    return { success: true, data: settings };
  }

  async updateSettings(
    adminId: string,
    adminUsername: string,
    key: SettingKey,
    value: Record<string, any>,
    ip?: string,
  ) {
    if (!VALID_KEYS.includes(key)) {
      throw new BadRequestException(
        `Invalid settings key. Must be one of: ${VALID_KEYS.join(', ')}`,
      );
    }

    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new BadRequestException('Settings must be sent as an object');

    // Event and storage values are checked strictly; the older sections keep their free-form shape.
    if (key === 'events') value = checkEventSettings(value);
    if (key === 'storage')
      value = checkStorageSettings(
        value,
        coverBucketStatus(this.config).bucketReady,
      );
    // Geofence rules decide who sees whole sections, so they are checked strictly too.
    if (key === 'geofence') value = checkGeofenceSettings(value);
    // Agents act as test accounts across the app, so their settings are checked strictly too.
    if (key === 'agents') value = checkAgentsSettings(value);

    // Merged inside the database in one step, so two admins saving at once both keep their change.
    let data: {
      key: string;
      value: Record<string, unknown>;
      updated_at: string;
    };
    try {
      const { rows } = await getPool().query(
        `INSERT INTO system_settings (key, value, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, now())
         ON CONFLICT (key) DO UPDATE
           SET value = system_settings.value || EXCLUDED.value,
               updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING key, value, updated_at`,
        [key, JSON.stringify(value ?? {}), adminId],
      );
      data = rows[0];
    } catch (err: any) {
      logger.error('Settings save failed', { key, error: err?.message });
      throw new BadRequestException('Could not save the settings');
    }
    if (key === 'events' || key === 'storage') clearEventSettingsCache();
    if (key === 'agents') clearAgentsSettingsCache();
    if (key === 'security') clearAdminTimeoutCache();
    if (key === 'geofence') {
      clearGeofenceSettingsCache();
      // Cached topic lists and feeds were built under the old rules.
      try {
        await this.redis?.delPattern('topics:*');
        await this.redis?.delPattern('feeds:*');
      } catch {
        // They expire on their own within minutes.
      }
    }

    await this.adminUsers.logAction(
      adminId,
      adminUsername,
      'update_settings',
      'settings',
      key,
      undefined,
      { key, changes: value },
      ip,
    );

    return { success: true, data };
  }
}
