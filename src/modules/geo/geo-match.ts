import { GeoLocation, NO_LOCATION, currentRequestGeo } from '../../common/geo/request-geo';
import { Region, regionOfCountry } from '../../common/geo/regions';
import {
  GEO_SECTIONS,
  GeoSectionName,
  GeoSource,
  GeofenceSettings,
} from './geofence-settings';

// Where a viewer is, by profile country and by IP. Staff are never geofenced.
export interface ViewerGeo {
  profile: GeoLocation;
  ip: GeoLocation;
  isStaff: boolean;
}

export function locationOf(country?: string | null): GeoLocation {
  const code = country?.trim().toUpperCase() || null;
  return code ? { country: code, region: regionOfCountry(code) } : NO_LOCATION;
}

// Builds a viewer from the profile and the current request's IP (or the last IP country seen
// for this member when there is no request, e.g. a socket).
export function viewerGeo(user: {
  country?: string | null;
  lastIpCountry?: string | null;
  isStaff?: boolean;
} | null): ViewerGeo {
  const request = currentRequestGeo();
  const ip = request?.country ? request : locationOf(user?.lastIpCountry);
  return {
    // A signed-out visitor has no profile, so the IP location stands in for it.
    profile: user ? locationOf(user.country) : ip,
    ip,
    isStaff: !!user?.isStaff,
  };
}

// The locations a source looks at. With IP location switched off, every source means profile.
function locationsFor(viewer: ViewerGeo, source: GeoSource, ipEnabled: boolean): GeoLocation[] {
  const effective = ipEnabled ? source : 'profile';
  if (effective === 'profile') return [viewer.profile];
  if (effective === 'ip') return [viewer.ip];
  return [viewer.profile, viewer.ip];
}

export interface Fence {
  regions?: string[] | null;
  countries?: string[] | null;
  source?: GeoSource | string | null;
}

// Region-level when regions are set, country-level when countries are set, open when neither.
export function insideFence(viewer: ViewerGeo, fence: Fence, ipEnabled: boolean): boolean {
  const regions = fence.regions ?? [];
  const countries = fence.countries ?? [];
  if (!regions.length && !countries.length) return true;
  if (viewer.isStaff) return true;
  const source = (['profile', 'ip', 'either'].includes(fence.source as string)
    ? fence.source
    : 'profile') as GeoSource;
  const places = locationsFor(viewer, source, ipEnabled);
  return regions.length
    ? places.some((p) => !!p.region && regions.includes(p.region as Region))
    : places.some((p) => !!p.country && countries.includes(p.country));
}

// A section is open unless an enabled rule covers it and the viewer is outside every such rule.
export function sectionOpen(
  viewer: ViewerGeo,
  settings: GeofenceSettings,
  section: GeoSectionName,
): boolean {
  if (viewer.isStaff) return true;
  const rules = settings.rules.filter((r) => r.enabled && r.sections.includes(section));
  if (!rules.length) return true;
  return rules.some((r) =>
    insideFence(viewer, { regions: r.regions, countries: r.countries, source: r.source }, settings.ip_enabled),
  );
}

export function sectionsFor(
  viewer: ViewerGeo,
  settings: GeofenceSettings,
): Record<GeoSectionName, boolean> {
  return Object.fromEntries(
    GEO_SECTIONS.map((s) => [s, sectionOpen(viewer, settings, s)]),
  ) as Record<GeoSectionName, boolean>;
}
