import { GeoLocation, NO_LOCATION, currentRequestGeo } from '../../common/geo/request-geo';
import { regionOfCountry } from '../../common/geo/regions';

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
// for this member when there is no request).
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
