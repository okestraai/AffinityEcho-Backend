// Geofencing: continents, trusted request location, admin rules and whose content members see.
import { BadRequestException } from '@nestjs/common';
import { isISO31661Alpha2 } from 'class-validator';
import { MAPPED_COUNTRIES, REGION_CODES, regionOfCountry } from '../../common/geo/regions';
import { geoFromRequest } from '../../common/geo/request-geo';
import {
  GeofenceRule,
  GeofenceSettings,
  checkGeofenceSettings,
} from '../../modules/geo/geofence-settings';
import { ViewerGeo, locationOf } from '../../modules/geo/geo-match';
import {
  MEMBER_ORIGIN,
  bubblesFor,
  contentFence,
  fenceAllows,
  fenceExpr,
  fenceFilters,
} from '../../modules/geo/geo-content';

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


const post = (profile: string | null, ip: string | null = null) => ({
  origin_profile_country: profile,
  origin_ip_country: ip,
});

describe('contentFence: who sees whose content', () => {
  // Region-level Africa on Nooks, IP location off: the profile country decides.
  const nooksAfrica = settings([rule()], false);

  it('limits nothing when no enabled rule covers the section, and never limits staff', () => {
    expect(contentFence(viewer('NG', null), nooksAfrica, 'events')).toBeNull();
    expect(contentFence(viewer('NG', null), settings([rule({ enabled: false })]), 'nooks')).toBeNull();
    expect(contentFence(viewer('NG', null, true), nooksAfrica, 'nooks')).toBeNull();
  });

  it('keeps a member inside a bubble to content from that bubble', () => {
    const fence = contentFence(viewer('NG', null), nooksAfrica, 'nooks');
    expect(fenceAllows(post('GH'), fence)).toBe(true); // Ghana is in Africa
    expect(fenceAllows(post('GB'), fence)).toBe(false);
    expect(fenceAllows(post('US'), fence)).toBe(false);
  });

  it("shows members outside every listed place everything except those places' content", () => {
    const fence = contentFence(viewer('US', null), nooksAfrica, 'nooks');
    expect(fenceAllows(post('NG'), fence)).toBe(false);
    expect(fenceAllows(post('GB'), fence)).toBe(true);
    expect(fenceAllows(post('US'), fence)).toBe(true);
  });

  it('makes each listed place its own bubble', () => {
    const s = settings([rule({ regions: ['AF', 'EU'] })], false);
    const nigeria = contentFence(viewer('NG', null), s, 'nooks');
    expect(fenceAllows(post('KE'), nigeria)).toBe(true);
    expect(fenceAllows(post('FR'), nigeria)).toBe(false);
    const france = contentFence(viewer('FR', null), s, 'nooks');
    expect(fenceAllows(post('DE'), france)).toBe(true);
    expect(fenceAllows(post('NG'), france)).toBe(false);
  });

  it('works country by country for a country-level rule', () => {
    const s = settings([rule({ level: 'country', regions: [], countries: ['NG', 'GB'] })], false);
    const nigeria = contentFence(viewer('NG', null), s, 'nooks');
    expect(fenceAllows(post('NG'), nigeria)).toBe(true);
    expect(fenceAllows(post('GH'), nigeria)).toBe(false);
    const ghana = contentFence(viewer('GH', null), s, 'nooks');
    expect(fenceAllows(post('GH'), ghana)).toBe(true);
    expect(fenceAllows(post('NG'), ghana)).toBe(false);
  });

  it('shows content of unknown origin to everyone and treats an unknown viewer as outside', () => {
    expect(fenceAllows(post(null), contentFence(viewer('NG', null), nooksAfrica, 'nooks'))).toBe(true);
    const unknown = contentFence(viewer(null, null), nooksAfrica, 'nooks');
    expect(fenceAllows(post('NG'), unknown)).toBe(false);
    expect(fenceAllows(post('GB'), unknown)).toBe(true);
  });

  it('uses the IP location when the rule says so and IP location is on', () => {
    const s = settings([rule({ source: 'ip' })], true);
    const travellerInLondon = contentFence(viewer('NG', 'GB'), s, 'nooks');
    expect(fenceAllows(post('GB', 'GB'), travellerInLondon)).toBe(true);
    expect(fenceAllows(post('NG', 'NG'), travellerInLondon)).toBe(false);
    // With IP location off, the same rule falls back to the profile country.
    const off = contentFence(viewer('NG', 'GB'), settings([rule({ source: 'ip' })], false), 'nooks');
    expect(fenceAllows(post('NG', 'NG'), off)).toBe(true);
  });

  it('ANDs several rules covering the same section', () => {
    const s = settings(
      [rule(), rule({ id: 'r2', level: 'country', regions: [], countries: ['NG'] })],
      false,
    );
    const ghana = contentFence(viewer('GH', null), s, 'nooks'); // inside Africa, outside the NG rule
    expect(fenceAllows(post('GH'), ghana)).toBe(true);
    expect(fenceAllows(post('NG'), ghana)).toBe(false);
  });

  it('fences mentors by their own profile and last IP country', () => {
    const s = settings([rule({ sections: ['mentorship'] })], false);
    const fence = contentFence(viewer('NG', null), s, 'mentorship');
    expect(fenceAllows({ country_code: 'KE' }, fence, MEMBER_ORIGIN)).toBe(true);
    expect(fenceAllows({ country_code: 'US' }, fence, MEMBER_ORIGIN)).toBe(false);
  });
});

describe('fence filters for queries', () => {
  const nigeriaOnly = (v: ViewerGeo, source: GeofenceRule['source'] = 'profile', ipOn = false) =>
    contentFence(
      v,
      settings([rule({ level: 'country', regions: [], countries: ['NG'], source })], ipOn),
      'nooks',
    );

  it('builds one OR per rule, allowing the exemption and unknown origins', () => {
    expect(fenceFilters(nigeriaOnly(viewer('NG', null)), undefined, 'scope.eq.company')).toEqual([
      'scope.eq.company,origin_profile_country.is.null,origin_profile_country.in.(NG)',
    ]);
  });

  it('excludes the listed places for members outside them', () => {
    const [expr] = fenceFilters(nigeriaOnly(viewer('US', null)));
    expect(expr.startsWith('origin_profile_country.is.null,origin_profile_country.in.(')).toBe(true);
    expect(expr).toContain('US');
    expect(expr.includes(',NG,') || expr.includes('(NG,') || expr.includes(',NG)')).toBe(false);
  });

  it('checks both columns for an either-source rule', () => {
    expect(fenceFilters(nigeriaOnly(viewer('NG', 'NG'), 'either', true))).toEqual([
      'and(origin_profile_country.is.null,origin_ip_country.is.null),origin_profile_country.in.(NG),origin_ip_country.in.(NG)',
    ]);
  });

  it('combines several rules into one expression for inline chains, or nothing at all', () => {
    expect(fenceExpr(null)).toBeUndefined();
    const two = contentFence(viewer('NG', null), settings([rule(), rule({ id: 'r2' })], false), 'nooks');
    expect(fenceExpr(two)!.startsWith('and(or(')).toBe(true);
  });
});

describe('bubblesFor ("Test as me")', () => {
  it('names the bubble a member is in, or none when outside', () => {
    const s = settings([rule()], false);
    expect(bubblesFor(viewer('NG', null), s, 'nooks')).toEqual({ fenced: true, inside: ['AF'] });
    expect(bubblesFor(viewer('US', null), s, 'nooks')).toEqual({ fenced: true, inside: [] });
    expect(bubblesFor(viewer('US', null), s, 'events')).toEqual({ fenced: false, inside: [] });
  });
});
