// Geofencing: continents, trusted request location, admin rules and who sees which section.
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { isISO31661Alpha2 } from 'class-validator';
import { MAPPED_COUNTRIES, REGION_CODES, regionOfCountry } from '../../common/geo/regions';
import { geoFromRequest } from '../../common/geo/request-geo';
import {
  GeofenceRule,
  GeofenceSettings,
  checkGeofenceSettings,
} from '../../modules/geo/geofence-settings';
import { ViewerGeo, insideFence, locationOf, sectionOpen, sectionsFor } from '../../modules/geo/geo-match';
import { parseForumGeofence } from '../../modules/admin/services/admin-forums.service';

jest.mock('geoip-lite', () => ({ lookup: jest.fn(() => ({ country: 'DE' })) }));

const viewer = (profile: string | null, ip: string | null, isStaff = false): ViewerGeo => ({
  profile: locationOf(profile),
  ip: locationOf(ip),
  isStaff,
});

const rule = (over: Partial<GeofenceRule> = {}): GeofenceRule => ({
  id: 'r1',
  name: 'Africa launch',
  enabled: true,
  level: 'region',
  regions: ['AF'],
  countries: [],
  source: 'ip',
  sections: ['nooks'],
  ...over,
});

const settings = (rules: GeofenceRule[], ip_enabled = true): GeofenceSettings => ({ ip_enabled, rules });

describe('regions', () => {
  it('maps every country to exactly one valid continent', () => {
    expect(MAPPED_COUNTRIES.length).toBe(249);
    expect(MAPPED_COUNTRIES.every((c) => isISO31661Alpha2(c))).toBe(true);
    expect(new Set(MAPPED_COUNTRIES).size).toBe(MAPPED_COUNTRIES.length);
    for (const c of MAPPED_COUNTRIES) expect(REGION_CODES).toContain(regionOfCountry(c));
  });

  it('knows common countries', () => {
    expect(regionOfCountry('ng')).toBe('AF');
    expect(regionOfCountry('GB')).toBe('EU');
    expect(regionOfCountry('US')).toBe('NA');
    expect(regionOfCountry('BR')).toBe('SA');
    expect(regionOfCountry('XX')).toBeNull();
  });
});

describe('geoFromRequest', () => {
  it("uses Cloudflare's country and continent", () => {
    expect(geoFromRequest({ headers: { 'cf-ipcountry': 'ng', 'cf-ipcontinent': 'AF' } })).toEqual({ country: 'NG', region: 'AF' });
  });

  it('works out the continent when Cloudflare sends only the country', () => {
    expect(geoFromRequest({ headers: { 'cf-ipcountry': 'FR' } })).toEqual({ country: 'FR', region: 'EU' });
  });

  it('never trusts X-Forwarded-For, and looks up CF-Connecting-IP instead', () => {
    const geoip = require('geoip-lite');
    geoip.lookup.mockClear();
    geoFromRequest({ headers: { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' } });
    expect(geoip.lookup).toHaveBeenCalledWith('5.6.7.8');
    expect(geoip.lookup).not.toHaveBeenCalledWith('1.2.3.4');
  });

  it('treats unknown (XX) and Tor (T1) as no country from the header', () => {
    const geoip = require('geoip-lite');
    geoip.lookup.mockReturnValueOnce(null);
    expect(geoFromRequest({ headers: { 'cf-ipcountry': 'T1' } })).toEqual({ country: null, region: null });
  });
});

describe('checkGeofenceSettings', () => {
  it('accepts a region-level and a country-level rule', () => {
    const out = checkGeofenceSettings({
      ip_enabled: true,
      rules: [rule(), rule({ id: 'r2', level: 'country', regions: [], countries: ['gb', 'GB'], source: 'either', sections: ['events'] })],
    });
    expect(out.rules?.[1].countries).toEqual(['GB']);
  });

  it('refuses a rule that mixes regions and countries, or picks none for its level', () => {
    expect(() => checkGeofenceSettings({ rules: [rule({ countries: ['NG'] })] })).toThrow(BadRequestException);
    expect(() => checkGeofenceSettings({ rules: [rule({ level: 'country', regions: [] })] })).toThrow(BadRequestException);
  });

  it('refuses unknown codes, sections, sources and keys', () => {
    expect(() => checkGeofenceSettings({ rules: [rule({ regions: ['ZZ' as any] })] })).toThrow(BadRequestException);
    expect(() => checkGeofenceSettings({ rules: [rule({ sections: ['shop' as any] })] })).toThrow(BadRequestException);
    expect(() => checkGeofenceSettings({ rules: [rule({ source: 'gps' as any })] })).toThrow(BadRequestException);
    expect(() => checkGeofenceSettings({ colour: 'red' })).toThrow(BadRequestException);
  });

  it('refuses more than 20 rules and duplicate ids', () => {
    const many = Array.from({ length: 21 }, (_, i) => rule({ id: `r${i}` }));
    expect(() => checkGeofenceSettings({ rules: many })).toThrow(BadRequestException);
    expect(() => checkGeofenceSettings({ rules: [rule(), rule()] })).toThrow(BadRequestException);
  });
});

describe('insideFence', () => {
  it('matches a region-level fence by continent and a country-level fence by country', () => {
    expect(insideFence(viewer(null, 'NG'), { regions: ['AF'], source: 'ip' }, true)).toBe(true);
    expect(insideFence(viewer(null, 'GB'), { regions: ['AF'], source: 'ip' }, true)).toBe(false);
    expect(insideFence(viewer('GB', null), { countries: ['GB'], source: 'profile' }, true)).toBe(true);
  });

  it('uses the chosen source: profile, IP or either', () => {
    const traveller = viewer('NG', 'GB');
    expect(insideFence(traveller, { countries: ['NG'], source: 'profile' }, true)).toBe(true);
    expect(insideFence(traveller, { countries: ['NG'], source: 'ip' }, true)).toBe(false);
    expect(insideFence(traveller, { countries: ['GB'], source: 'either' }, true)).toBe(true);
  });

  it('falls back to the profile country while IP location is switched off', () => {
    expect(insideFence(viewer('NG', 'GB'), { countries: ['GB'], source: 'ip' }, false)).toBe(false);
    expect(insideFence(viewer('NG', 'GB'), { countries: ['NG'], source: 'ip' }, false)).toBe(true);
  });

  it('is open with no fence, closed for an unknown location, and always open to staff', () => {
    expect(insideFence(viewer(null, null), {}, true)).toBe(true);
    expect(insideFence(viewer(null, null), { countries: ['NG'], source: 'either' }, true)).toBe(false);
    expect(insideFence(viewer(null, null, true), { countries: ['NG'], source: 'either' }, true)).toBe(true);
  });
});

describe('sections', () => {
  it('leaves a section open when no enabled rule covers it', () => {
    const s = settings([rule({ enabled: false })]);
    expect(sectionOpen(viewer(null, 'GB'), s, 'nooks')).toBe(true);
    expect(sectionOpen(viewer(null, 'GB'), settings([rule()]), 'events')).toBe(true);
  });

  it('opens a covered section to members inside any of its rules', () => {
    const s = settings([rule(), rule({ id: 'r2', level: 'country', regions: [], countries: ['GB'] })]);
    expect(sectionOpen(viewer(null, 'NG'), s, 'nooks')).toBe(true);
    expect(sectionOpen(viewer(null, 'GB'), s, 'nooks')).toBe(true);
    expect(sectionOpen(viewer(null, 'US'), s, 'nooks')).toBe(false);
  });

  it('gives every section in the map', () => {
    const map = sectionsFor(viewer(null, 'US'), settings([rule()]));
    expect(map).toEqual({
      global_forums: true,
      nooks: false,
      events: true,
      feed_posts: true,
      mentorship: true,
      referrals: true,
    });
  });
});

describe('parseForumGeofence', () => {
  const global = { is_global: true, is_other_topics: false };

  it('accepts regions or countries with a source', () => {
    expect(parseForumGeofence({ allowed_regions: ['eu'], geo_source: 'either' }, global)).toEqual({
      allowed_regions: ['EU'],
      geo_source: 'either',
    });
  });

  it('refuses regions and countries together, also against what is saved', () => {
    expect(() => parseForumGeofence({ allowed_regions: ['EU'], allowed_countries: ['NG'] }, global)).toThrow(BadRequestException);
    expect(() => parseForumGeofence({ allowed_regions: ['EU'] }, { ...global, allowed_countries: ['NG'] })).toThrow(BadRequestException);
    expect(parseForumGeofence({ allowed_regions: ['EU'], allowed_countries: [] }, { ...global, allowed_countries: ['NG'] })).toEqual({
      allowed_regions: ['EU'],
      allowed_countries: [],
    });
  });

  it('refuses limits on space forums and unknown sources', () => {
    expect(() => parseForumGeofence({ allowed_regions: ['EU'] }, { is_global: false })).toThrow(BadRequestException);
    expect(() => parseForumGeofence({ geo_source: 'gps' }, global)).toThrow(BadRequestException);
  });
});

describe('geoRestricted', () => {
  it('is a 403 with the GEO_RESTRICTED code', () => {
    const { geoRestricted } = require('../../modules/spaces/spaces.service');
    const error = geoRestricted();
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.getResponse()).toMatchObject({ code: 'GEO_RESTRICTED' });
  });
});
