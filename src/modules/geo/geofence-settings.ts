import { BadRequestException } from '@nestjs/common';
import { isISO31661Alpha2 } from 'class-validator';
import { getPool } from '../../database/pg-client';
import logger from '../../common/utils/logger.util';
import { isRegion, Region } from '../../common/geo/regions';

// Parts of the app an admin can geofence as a whole.
export const GEO_SECTIONS = [
  'global_forums',
  'nooks',
  'events',
  'feed_posts',
  'mentorship',
  'referrals',
] as const;
export type GeoSectionName = (typeof GEO_SECTIONS)[number];

// Which location decides: the profile country, the IP location, or either of them.
export const GEO_SOURCES = ['profile', 'ip', 'either'] as const;
export type GeoSource = (typeof GEO_SOURCES)[number];

// A rule is region-level (continents only) or country-level (countries only), never both.
export interface GeofenceRule {
  id: string;
  name: string;
  enabled: boolean;
  level: 'region' | 'country';
  regions: Region[];
  countries: string[];
  source: GeoSource;
  sections: GeoSectionName[];
}

export interface GeofenceSettings {
  // Off: IP sources behave as profile, so nothing depends on IP location.
  ip_enabled: boolean;
  rules: GeofenceRule[];
}

export const GEOFENCE_DEFAULTS: GeofenceSettings = {
  ip_enabled: false,
  rules: [],
};

const MAX_RULES = 20;

const list = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new BadRequestException(`${what} must be a list`);
  return [...new Set((v as string[]).map((x) => x.trim().toUpperCase()))].sort();
};

function checkRule(raw: unknown, index: number): GeofenceRule {
  const at = `Rule ${index + 1}`;
  if (!raw || typeof raw !== 'object')
    throw new BadRequestException(`${at} is not valid`);
  const r = raw as Record<string, unknown>;

  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!id || id.length > 64)
    throw new BadRequestException(`${at} needs an id`);
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name || name.length > 60)
    throw new BadRequestException(`${at} needs a name of 1 to 60 characters`);
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean')
    throw new BadRequestException(`${at}: enabled must be on or off`);
  if (r.level !== 'region' && r.level !== 'country')
    throw new BadRequestException(`${at}: level must be region or country`);
  if (!GEO_SOURCES.includes(r.source as GeoSource))
    throw new BadRequestException(`${at}: location must be profile, ip or either`);

  const regions = list(r.regions, `${at} regions`);
  const countries = list(r.countries, `${at} countries`);
  if (regions.some((c) => !isRegion(c)))
    throw new BadRequestException(`${at} has an unknown region`);
  if (countries.some((c) => !isISO31661Alpha2(c)))
    throw new BadRequestException(`${at} has an unknown country code`);
  if (r.level === 'region' && (!regions.length || countries.length))
    throw new BadRequestException(
      `${at} is region-level: pick at least one region and no countries`,
    );
  if (r.level === 'country' && (!countries.length || regions.length))
    throw new BadRequestException(
      `${at} is country-level: pick at least one country and no regions`,
    );

  if (!Array.isArray(r.sections))
    throw new BadRequestException(`${at} needs at least one section`);
  const sections = [...new Set(r.sections as string[])];
  if (!sections.length || sections.some((s) => !GEO_SECTIONS.includes(s as GeoSectionName)))
    throw new BadRequestException(`${at} needs at least one known section`);

  return {
    id,
    name,
    enabled: r.enabled !== false,
    level: r.level,
    regions: regions as Region[],
    countries,
    source: r.source as GeoSource,
    sections: sections as GeoSectionName[],
  };
}

// Refuses unknown keys and bad rules, so a bad save can't change who sees what.
export function checkGeofenceSettings(
  value: Record<string, unknown>,
): Partial<GeofenceSettings> {
  const out: Partial<GeofenceSettings> = {};
  for (const [key, v] of Object.entries(value ?? {})) {
    if (key === 'ip_enabled') {
      if (typeof v !== 'boolean')
        throw new BadRequestException('IP location must be on or off');
      out.ip_enabled = v;
    } else if (key === 'rules') {
      if (!Array.isArray(v)) throw new BadRequestException('Rules must be a list');
      if (v.length > MAX_RULES)
        throw new BadRequestException(`At most ${MAX_RULES} geofence rules`);
      const rules = v.map(checkRule);
      if (new Set(rules.map((r) => r.id)).size !== rules.length)
        throw new BadRequestException('Each rule needs its own id');
      out.rules = rules;
    } else {
      throw new BadRequestException(`Unknown geofence setting: ${key}`);
    }
  }
  return out;
}

// Saved values checked again on read; anything invalid falls back to the default.
function settle(saved: unknown): GeofenceSettings {
  const result: GeofenceSettings = { ...GEOFENCE_DEFAULTS, rules: [] };
  if (!saved || typeof saved !== 'object') return result;
  for (const [key, v] of Object.entries(saved as Record<string, unknown>)) {
    try {
      Object.assign(result, checkGeofenceSettings({ [key]: v }));
    } catch {
      /* keep the default */
    }
  }
  return result;
}

const CACHE_MS = 30_000;
let cache: { at: number; value: GeofenceSettings } | null = null;
let loading: Promise<void> | null = null;
let generation = 0;

async function refresh(): Promise<void> {
  const started = generation;
  try {
    const { rows } = await getPool().query(
      "SELECT value FROM system_settings WHERE key = 'geofence'",
    );
    if (started !== generation) return;
    cache = { at: Date.now(), value: settle(rows[0]?.value) };
  } catch (error: any) {
    logger.warn('Could not read geofence settings; using the last known', {
      error: error?.message,
    });
    cache = cache
      ? { ...cache, at: Date.now() }
      : { at: Date.now(), value: { ...GEOFENCE_DEFAULTS, rules: [] } };
  } finally {
    if (started === generation) loading = null;
  }
}

// Current settings, read again at most every 30 seconds.
export async function geofenceSettings(): Promise<GeofenceSettings> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cache && Date.now() - cache.at <= CACHE_MS) return cache.value;
    loading = loading ?? refresh();
    await loading;
  }
  return cache?.value ?? { ...GEOFENCE_DEFAULTS, rules: [] };
}

// Called after an admin saves, so the change applies at once on this server.
export function clearGeofenceSettingsCache(): void {
  generation += 1;
  cache = null;
  loading = null;
}
