// Content geofencing: every feature is open everywhere; what a member sees is limited by where
// content was posted from. Each place a rule lists is its own bubble: members inside a bubble see
// only that bubble's content, and members outside every listed place don't see their content.
// Content of unknown origin is visible to everyone. Staff see everything.
import { currentRequestGeo } from '../../common/geo/request-geo';
import { MAPPED_COUNTRIES, Region, regionOfCountry } from '../../common/geo/regions';
import { GeoSectionName, GeoSource, GeofenceRule, GeofenceSettings } from './geofence-settings';
import { ViewerGeo } from './geo-match';

// Where a row keeps its origin, by source. Content rows use the stamped origin columns;
// mentors (user_profiles) use the member's own profile and last IP country.
export interface OriginColumns {
  profile: string;
  ip: string;
}

export const CONTENT_ORIGIN: OriginColumns = {
  profile: 'origin_profile_country',
  ip: 'origin_ip_country',
};

export const MEMBER_ORIGIN: OriginColumns = {
  profile: 'country_code',
  ip: 'last_ip_country',
};

// One rule, turned into a constraint on a row's origin columns.
export type FenceClause =
  // The viewer is inside these bubbles: origin must be one of these countries (or unknown).
  | { kind: 'inside'; sources: ('profile' | 'ip')[]; allowed: string[] }
  // The viewer is outside every listed place: origin must not be one of these countries.
  | { kind: 'outside'; sources: ('profile' | 'ip')[]; excluded: string[] };

// Null when nothing limits this viewer in this section.
export type Fence = FenceClause[] | null;

const ALL_COUNTRIES = MAPPED_COUNTRIES;

function sourcesFor(source: GeoSource, ipEnabled: boolean): ('profile' | 'ip')[] {
  const effective = ipEnabled ? source : 'profile';
  return effective === 'either' ? ['profile', 'ip'] : [effective];
}

// A rule's places as country codes (a region-level rule expands its continents).
function countriesOf(rule: GeofenceRule, places: string[]): string[] {
  if (rule.level === 'country') return places;
  const regions = new Set(places);
  return ALL_COUNTRIES.filter((c) => regions.has(regionOfCountry(c) as Region));
}

function viewerPlaces(viewer: ViewerGeo, rule: GeofenceRule, sources: ('profile' | 'ip')[]): string[] {
  return sources
    .map((s) => viewer[s])
    .map((loc) => (rule.level === 'region' ? loc.region : loc.country))
    .filter((p): p is string => !!p);
}

// The constraints every enabled rule covering this section puts on what this viewer sees.
export function contentFence(
  viewer: ViewerGeo,
  settings: GeofenceSettings,
  section: GeoSectionName,
): Fence {
  if (viewer.isStaff) return null;
  const rules = settings.rules.filter((r) => r.enabled && r.sections.includes(section));
  if (!rules.length) return null;
  return rules.map((rule) => {
    const sources = sourcesFor(rule.source, settings.ip_enabled);
    const listed = rule.level === 'region' ? rule.regions : rule.countries;
    const inside = viewerPlaces(viewer, rule, sources).filter((p) => listed.includes(p as Region));
    return inside.length
      ? { kind: 'inside' as const, sources, allowed: countriesOf(rule, [...new Set(inside)]) }
      : { kind: 'outside' as const, sources, excluded: countriesOf(rule, listed) };
  });
}

// The bubbles a viewer is in, per section, for the admin "Test as me" check.
export function bubblesFor(
  viewer: ViewerGeo,
  settings: GeofenceSettings,
  section: GeoSectionName,
): { fenced: boolean; inside: string[] } {
  const rules = settings.rules.filter((r) => r.enabled && r.sections.includes(section));
  if (!rules.length || viewer.isStaff) return { fenced: false, inside: [] };
  const inside = rules.flatMap((rule) => {
    const listed = rule.level === 'region' ? rule.regions : rule.countries;
    return viewerPlaces(viewer, rule, sourcesFor(rule.source, settings.ip_enabled)).filter((p) =>
      listed.includes(p as Region),
    );
  });
  return { fenced: true, inside: [...new Set(inside)] };
}

function originOf(row: Record<string, any>, cols: OriginColumns, s: 'profile' | 'ip'): string | null {
  const v = row?.[cols[s]];
  return typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : null;
}

// Whether a row passes the fence (for detail checks and raw-SQL results).
export function fenceAllows(
  row: Record<string, any>,
  fence: Fence,
  cols: OriginColumns = CONTENT_ORIGIN,
): boolean {
  if (!fence) return true;
  return fence.every((clause) => {
    const origins = clause.sources.map((s) => originOf(row, cols, s));
    if (origins.every((o) => o === null)) return true; // unknown origin: visible
    if (clause.kind === 'inside')
      return origins.some((o) => o !== null && clause.allowed.includes(o));
    return origins.every((o) => o === null || !clause.excluded.includes(o));
  });
}

const list = (codes: string[]) => `(${codes.join(',')})`;

// One .or() expression per clause; a query ANDs them. `exempt` lets rows outside the section's
// public content pass untouched (e.g. "scope.neq.global" for topics in private spaces).
export function fenceFilters(
  fence: Fence,
  cols: OriginColumns = CONTENT_ORIGIN,
  exempt?: string,
): string[] {
  if (!fence) return [];
  return fence.map((clause) => {
    const columns = clause.sources.map((s) => cols[s]);
    const unknown =
      columns.length === 1
        ? `${columns[0]}.is.null`
        : `and(${columns.map((c) => `${c}.is.null`).join(',')})`;
    const parts: string[] = exempt ? [exempt, unknown] : [unknown];
    if (clause.kind === 'inside') {
      if (clause.allowed.length)
        parts.push(...columns.map((c) => `${c}.in.${list(clause.allowed)}`));
    } else {
      const keep = ALL_COUNTRIES.filter((c) => !clause.excluded.includes(c));
      // Every known origin must be outside the listed places.
      const each = columns.map((c) => `or(${c}.is.null,${c}.in.${list(keep)})`);
      parts.push(columns.length === 1 ? `${columns[0]}.in.${list(keep)}` : `and(${each.join(',')})`);
    }
    return parts.join(',');
  });
}

// The whole fence as one .or() expression (clauses ANDed inside), for inline query chains.
// Undefined when nothing limits the viewer.
export function fenceExpr(
  fence: Fence,
  cols: OriginColumns = CONTENT_ORIGIN,
  exempt?: string,
): string | undefined {
  const clauses = fenceFilters(fence, cols, exempt);
  if (!clauses.length) return undefined;
  if (clauses.length === 1) return clauses[0];
  return `and(${clauses.map((c) => `or(${c})`).join(',')})`;
}

// Adds a fence to a query-builder query.
export function applyFence<Q extends { or: (expr: string) => Q }>(
  query: Q,
  fence: Fence,
  cols: OriginColumns = CONTENT_ORIGIN,
  exempt?: string,
): Q {
  for (const expr of fenceFilters(fence, cols, exempt)) query = query.or(expr);
  return query;
}

// The request's IP country, stored on new content. The author's profile country is filled in by
// the database (trigger set_content_origin), falling back to this IP country.
export function requestOrigin(): { origin_ip_country?: string } {
  const ip = currentRequestGeo()?.country;
  return ip ? { origin_ip_country: ip } : {};
}
